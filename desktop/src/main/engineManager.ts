/**
 * Engine lifecycle manager (Phase 2 PR-2.2).
 *
 * One manager per canonical workspace path owns the engine child process
 * end to end, replacing the old `kill()` + immediate-respawn in main.ts:
 *
 *  - Explicit state machine:
 *    stopped -> starting -> ready <-> busy -> stopping -> stopped,
 *    with `crashed` on unexpected exit and `restarting` while a restart
 *    (awaited stop, then start) is in flight. `busy` is `ready` with at
 *    least one tracked in-flight GUI request.
 *  - No duplicate engines: `start()` while starting/ready/busy is a
 *    no-op returning the in-flight promise, `restart()` calls coalesce
 *    into a single stop+start, and {@link EngineManagerRegistry} dedupes
 *    by canonical (realpath) workspace path.
 *  - Generation: bumped on every spawn and stamped into the spawn env
 *    plus every IPC envelope (PR-1.5 / ADR-04). Engine output stamped
 *    with another generation (or workspace) is dropped, and a late line
 *    from a replaced child is dropped by identity, not just generation.
 *  - Ready handshake: the engine emits `engine/ready` after Core and the
 *    apply handlers are registered. GUI->engine messages sent before
 *    ready are queued (bounded) and flushed in order; no ready within
 *    the timeout is a crash, never a silently hung GUI.
 *  - Pending IPC: GUI-originated requests forwarded to the engine are
 *    tracked by messageId and rejected with {@link EngineStoppedError}
 *    on stop/crash/restart, so GUI thunks terminate with an error frame
 *    instead of spinning forever. There is deliberately no per-request
 *    timeout here: legitimate streams run for minutes, and generation
 *    end is the terminal signal (ADR-04 timeouts stay engine-side).
 *  - Process-tree cleanup (ADR-02): the engine is spawned detached on
 *    POSIX (its own process group) and stopped via stdin close ->
 *    SIGTERM to the whole tree -> grace -> SIGKILL to the whole tree,
 *    awaiting exit before any replacement spawns. MCP stdio servers and
 *    other engine grandchildren die with the group instead of orphaning.
 *
 * The manager is Electron-free and takes injectable spawn/kill hooks so
 * the state machine is unit-testable with a fake child process.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { StringDecoder } from "node:string_decoder";

import {
  checkHandshake,
  LineBuffer,
  stampEnvelope,
  validateEnvelope,
  MAX_MESSAGE_BYTES,
} from "../ipc/envelope.ts";
import { killProcessTree } from "../security/processExecution.ts";
import { canonicalWorkspacePath } from "../ipc/workspaceId.ts";

export { canonicalWorkspacePath };

export type EngineState =
  | "starting"
  | "ready"
  | "busy"
  | "stopping"
  | "stopped"
  | "crashed"
  | "restarting";

export interface EngineMessage {
  messageType: string;
  messageId: string;
  data: any;
  engineGeneration?: number;
  workspaceId?: string;
  schemaVersion?: number;
}

export type EngineStoppedCode =
  | "engine-stopped"
  | "engine-crashed"
  | "engine-restarting"
  | "engine-not-ready";

/** Typed terminal error for pending IPC at generation end. */
export class EngineStoppedError extends Error {
  readonly code: EngineStoppedCode;
  readonly generation: number;
  constructor(code: EngineStoppedCode, generation: number, message: string) {
    super(message);
    this.name = "EngineStoppedError";
    this.code = code;
    this.generation = generation;
  }
}

export interface EngineExitInfo {
  code: number | null;
  signal: NodeJS.Signals | null;
  generation: number;
  /** True when the exit was requested via stop()/restart(). */
  expected: boolean;
  /** True when a bounded auto-restart is already scheduled. */
  willAutoRestart: boolean;
}

export interface EngineManagerOptions {
  workspaceId: string;
  workspacePath: string;
  /** Builds the spawn argv/env for a generation (main owns secrets/env). */
  spawnSpec: (generation: number) => {
    command: string;
    args: string[];
    env: NodeJS.ProcessEnv;
  };
  /** Validated engine->main message (ready handshake already consumed). */
  onMessage: (msg: EngineMessage, generation: number) => void;
  onStateChange?: (state: EngineState, generation: number) => void;
  onCrash?: (info: EngineExitInfo) => void;
  /** Injectable for tests. Defaults to child_process.spawn. */
  spawnFn?: typeof spawn;
  /** Injectable for tests. Defaults to ADR-02 tree-kill. */
  killTreeFn?: (child: ChildProcess, signal: NodeJS.Signals) => void;
  /** Grace between SIGTERM and SIGKILL of the tree. Default 5s. */
  stopGraceMs?: number;
  /** Max wait for `engine/ready` after spawn. Default 30s. */
  readyTimeoutMs?: number;
  /** Bounded pre-ready outbound queue. Default 256 messages. */
  maxQueuedMessages?: number;
  /**
   * Bounded auto-restart after a crash (exponential backoff). Default
   * off (0): a config-error crash loop must surface as `crashed`, not
   * spin. The counter resets on an explicit restart and once an engine
   * has stayed `ready` for `stableMs`.
   */
  autoRestart?: { maxAttempts: number; backoffMs: number; stableMs: number };
}

const ENGINE_READY_TYPE = "engine/ready";
/** Message types that never expect a terminal reply frame. */
const FIRE_AND_FORGET = new Set(["abort", "secrets/setEnv"]);

interface PendingEntry {
  generation: number;
  resolve: (msg: EngineMessage) => void;
  reject: (err: EngineStoppedError) => void;
}

/* canonicalWorkspacePath (re-exported above) is the dedupe key and
 * the input to the stable workspace-id derivation (PR-2.1), so engine
 * dedupe and edit-transaction scoping agree on workspace identity. */

export class EngineManager {
  private readonly opts: Required<
    Pick<
      EngineManagerOptions,
      "stopGraceMs" | "readyTimeoutMs" | "maxQueuedMessages"
    >
  > &
    EngineManagerOptions;
  private child: ChildProcess | undefined;
  private baseState: Exclude<EngineState, "busy"> = "stopped";
  private generation = 0;
  private startPromise: Promise<void> | undefined;
  /** A start requested during stop; a second stop can cancel it. */
  private startAfterStop = false;
  private stopPromise: Promise<void> | undefined;
  private restartPromise: Promise<void> | undefined;
  private readyWaiters: {
    resolve: () => void;
    reject: (err: EngineStoppedError) => void;
  }[] = [];
  private readyTimer: ReturnType<typeof setTimeout> | undefined;
  private queue: EngineMessage[] = [];
  private pending = new Map<string, PendingEntry>();
  /** Ids of engine-originated messages; GUI replies to them are not
   *  tracked as pending (no terminal frame is expected back). Bounded. */
  private engineOriginatedIds: string[] = [];
  private crashAttempts = 0;
  private readyAt: number | undefined;
  private autoRestartTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(options: EngineManagerOptions) {
    this.opts = {
      stopGraceMs: 5_000,
      readyTimeoutMs: 30_000,
      maxQueuedMessages: 256,
      ...options,
    };
  }

  get state(): EngineState {
    if (this.baseState === "ready" && this.pending.size > 0) {
      return "busy";
    }
    return this.baseState;
  }

  get engineGeneration(): number {
    return this.generation;
  }

  get workspaceId(): string {
    return this.opts.workspaceId;
  }

  get workspacePath(): string {
    return this.opts.workspacePath;
  }

  get pendingCount(): number {
    return this.pending.size;
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }

  private setState(state: Exclude<EngineState, "busy">) {
    if (this.baseState === state) {
      return;
    }
    this.baseState = state;
    this.opts.onStateChange?.(this.state, this.generation);
  }

  /**
   * Start the engine. No-op (same promise) when already starting/ready,
   * so concurrent callers can never spawn a duplicate. From `stopping`
   * it waits for the stop to finish, then starts a fresh generation.
   * Resolves once the ready handshake completes.
   */
  start(): Promise<void> {
    if (this.restartPromise) {
      return this.restartPromise;
    }
    if (this.stopPromise) {
      if (this.startPromise) {
        this.startAfterStop = true;
        this.setState("restarting");
        return this.startPromise;
      }
      this.startAfterStop = true;
      // The new view may send IPC before the old process exits. Mark the
      // manager queueable now so those messages flush on the next ready frame.
      this.setState("restarting");
      const waitingForStop = this.stopPromise;
      const chained: Promise<void> = waitingForStop.then(() => {
        if (this.startPromise === chained) {
          this.startPromise = undefined;
        }
        if (!this.startAfterStop) {
          return;
        }
        this.startAfterStop = false;
        return this.start();
      });
      this.startPromise = chained;
      return chained;
    }
    if (this.startPromise) {
      return this.startPromise;
    }
    if (this.baseState === "ready") {
      return Promise.resolve();
    }
    this.clearAutoRestart();
    const promise = this.spawnEngine().finally(() => {
      if (this.startPromise === promise) {
        this.startPromise = undefined;
      }
    });
    this.startPromise = promise;
    return promise;
  }

  /**
   * Awaited, coalesced restart: N concurrent calls produce exactly one
   * stop (tree-kill, pending rejected) followed by one start with a
   * bumped generation. The old engine is fully exited before the new
   * one spawns — no overlap window with two engines per workspace.
   */
  restart(): Promise<void> {
    if (this.restartPromise) {
      return this.restartPromise;
    }
    const promise = (async () => {
      const wasRunning =
        this.baseState !== "stopped" && this.baseState !== "crashed";
      if (wasRunning) {
        this.setState("restarting");
      }
      await this.stopInternal("engine-restarting");
      // A start() issued during the restart joined restartPromise, so
      // spawn directly instead of recursing into start().
      this.clearAutoRestart();
      this.crashAttempts = 0;
      await this.spawnEngine();
    })().finally(() => {
      if (this.restartPromise === promise) {
        this.restartPromise = undefined;
      }
    });
    this.restartPromise = promise;
    return promise;
  }

  /** Idempotent, coalesced stop. Resolves after the tree has exited. */
  stop(): Promise<void> {
    if (this.restartPromise) {
      // Stop wins over an in-flight restart's start phase only if the
      // restart has not spawned yet; simplest correct semantics: wait
      // for the restart to settle, then stop whatever it started.
      return this.restartPromise.catch(() => undefined).then(() => this.stop());
    }
    return this.stopInternal("engine-stopped");
  }

  private stopInternal(code: EngineStoppedCode): Promise<void> {
    if (this.stopPromise) {
      // A second close while a reopen is waiting for this stop cancels
      // that queued start; a later start() can explicitly request it again.
      if (this.startAfterStop) {
        this.startAfterStop = false;
        this.setState("stopping");
      }
      return this.stopPromise;
    }
    // The start waiter belongs to the generation being stopped. It is
    // rejected below; clearing it lets a rapid reopen queue a fresh start
    // behind stopPromise instead of joining the doomed promise.
    this.startPromise = undefined;
    this.startAfterStop = false;
    const child = this.child;
    this.clearAutoRestart();
    this.rejectPending(
      code,
      code === "engine-restarting"
        ? "Engine restarting; request terminated"
        : "Engine stopped; request terminated",
    );
    // A start() still waiting for ready belongs to the ending
    // generation; it must not hang (or be resolved by the next one).
    this.rejectReadyWaiters(
      new EngineStoppedError(
        code,
        this.generation,
        code === "engine-restarting"
          ? "Engine restarting before ready"
          : "Engine stopped before ready",
      ),
    );
    this.queue = [];
    if (!child) {
      if (this.baseState !== "crashed") {
        this.setState("stopped");
      }
      return Promise.resolve();
    }
    if (this.baseState !== "restarting") {
      this.setState("stopping");
    }
    const promise = this.terminateTree(child).finally(() => {
      if (this.stopPromise === promise) {
        this.stopPromise = undefined;
      }
      if (this.child === child) {
        this.child = undefined;
      }
      if (this.baseState === "stopping") {
        this.setState("stopped");
      }
    });
    this.stopPromise = promise;
    return promise;
  }

  /**
   * Send a message to the engine, stamping the 1.5 envelope. Before
   * `ready` the message is queued (bounded) and flushed in order.
   * Throws EngineStoppedError when stopped/crashed/stopping or when
   * the pre-ready queue is full — never silently drops into a dead stdin.
   */
  send(msg: EngineMessage): void {
    if (
      this.baseState === "stopped" ||
      this.baseState === "crashed" ||
      this.baseState === "stopping"
    ) {
      throw new EngineStoppedError(
        this.baseState === "crashed" ? "engine-crashed" : "engine-stopped",
        this.generation,
        `Engine is ${this.baseState}; message ${msg.messageType} not sent`,
      );
    }
    if (this.baseState !== "ready" || !this.child?.stdin?.writable) {
      if (this.queue.length >= this.opts.maxQueuedMessages) {
        throw new EngineStoppedError(
          "engine-not-ready",
          this.generation,
          `Engine not ready and outbound queue is full (${this.queue.length})`,
        );
      }
      this.queue.push(msg);
      return;
    }
    this.write(msg);
  }

  /**
   * Track a GUI-originated request forwarded via send(): resolves with
   * the terminal reply frame, rejects with EngineStoppedError if the
   * generation ends first. Returns undefined for fire-and-forget types
   * and for GUI replies to engine-originated requests (no reply frame
   * is expected for those, so tracking them would leak until stop).
   */
  trackRequest(msg: EngineMessage): Promise<EngineMessage> | undefined {
    if (
      FIRE_AND_FORGET.has(msg.messageType) ||
      this.engineOriginatedIds.includes(msg.messageId)
    ) {
      return undefined;
    }
    const existing = this.pending.get(msg.messageId);
    if (existing) {
      return new Promise<EngineMessage>((resolve, reject) => {
        const prevResolve = existing.resolve;
        const prevReject = existing.reject;
        existing.resolve = (m) => {
          prevResolve(m);
          resolve(m);
        };
        existing.reject = (e) => {
          prevReject(e);
          reject(e);
        };
      });
    }
    const promise = new Promise<EngineMessage>((resolve, reject) => {
      this.pending.set(msg.messageId, {
        // Queued during `restarting` (pre-spawn): the reply will come
        // from the next generation.
        generation:
          this.baseState === "restarting"
            ? this.generation + 1
            : this.generation,
        resolve,
        reject,
      });
    });
    // Busy overlay may have just turned on.
    if (this.baseState === "ready") {
      this.opts.onStateChange?.(this.state, this.generation);
    }
    return promise;
  }

  private write(msg: EngineMessage) {
    const stamped = stampEnvelope(msg, {
      engineGeneration: this.generation,
      workspaceId: this.opts.workspaceId,
    });
    let line = JSON.stringify(stamped);
    const child = this.child;
    if (child && Buffer.byteLength(line) > MAX_MESSAGE_BYTES) {
      const captureReply = msg.messageType === "captureScreenshot";
      line = JSON.stringify({
        ...stamped,
        data: {
          done: true,
          status: "error",
          error: captureReply
            ? `Screenshot exceeds the ${MAX_MESSAGE_BYTES}-byte IPC limit. Lower CONTINUE_SCREENSHOT_MAX_WIDTH and restart the app.`
            : `Request exceeds the ${MAX_MESSAGE_BYTES}-byte IPC limit. Start a new chat with a smaller batch or downscale large images.`,
        },
      });
      if (!captureReply) {
        const generation = this.generation;
        queueMicrotask(() => this.handleLine(child, generation, line));
        return;
      }
    }
    try {
      child?.stdin?.write(line + "\r\n");
    } catch {
      // EPIPE etc.: the exit handler rejects pending and sets crashed.
    }
  }

  private spawnEngine(): Promise<void> {
    this.generation += 1;
    const generation = this.generation;
    this.setState("starting");
    const spec = this.opts.spawnSpec(generation);
    const spawnFn = this.opts.spawnFn ?? spawn;
    let child: ChildProcess;
    try {
      child = spawnFn(spec.command, spec.args, {
        env: {
          ...spec.env,
          CONTINUE_ENGINE_GENERATION: String(generation),
          CONTINUE_WORKSPACE_ID: this.opts.workspaceId,
        },
        stdio: ["pipe", "pipe", "pipe"],
        // Own process group on POSIX so tree-kill reaches MCP servers
        // and other grandchildren (ADR-02). Windows uses taskkill /T.
        detached: process.platform !== "win32",
      });
    } catch (err) {
      this.setState("crashed");
      return Promise.reject(err);
    }
    this.child = child;
    child.stdin?.on("error", () => undefined); // EPIPE on dead engine
    child.stderr?.on("data", (chunk: Buffer) => process.stderr.write(chunk));
    child.on("error", () => {
      // Spawn failure surfaces via exit as well; handled there.
    });

    const buffer = new LineBuffer();
    const decoder = new StringDecoder("utf8");
    child.stdout?.on("data", (chunk: Buffer) => {
      for (const line of buffer.push(decoder.write(chunk))) {
        this.handleLine(child, generation, line);
      }
    });
    child.on("exit", (code, signal) => {
      this.handleExit(child, generation, code, signal);
    });

    return new Promise<void>((resolve, reject) => {
      this.readyWaiters.push({ resolve, reject });
      this.readyTimer = setTimeout(() => {
        if (this.child === child && this.baseState === "starting") {
          console.error(
            `Engine for ${this.opts.workspacePath} did not signal ready ` +
              `within ${this.opts.readyTimeoutMs}ms (generation ${generation}); killing tree`,
          );
          // Treat as crash: reject waiters/pending, kill the tree.
          this.rejectReadyWaiters(
            new EngineStoppedError(
              "engine-not-ready",
              generation,
              "Engine did not signal ready in time",
            ),
          );
          this.rejectPending("engine-crashed", "Engine failed to start");
          this.setState("crashed");
          void this.terminateTree(child).then(() => {
            if (this.child === child) {
              this.child = undefined;
            }
          });
        }
      }, this.opts.readyTimeoutMs);
      this.readyTimer.unref?.();
    });
  }

  private handleLine(child: ChildProcess, generation: number, line: string) {
    // Late output from a replaced engine: drop by identity.
    if (this.child !== child || generation !== this.generation) {
      return;
    }
    const checked = validateEnvelope(line, {
      engineGeneration: generation,
      workspaceId: this.opts.workspaceId,
    });
    if (!checked.ok) {
      // A ready frame that fails envelope validation (stale generation,
      // wrong workspace, bad schema) is a refused handshake, fail-closed
      // immediately rather than via the ready timeout.
      try {
        if (JSON.parse(line)?.messageType === ENGINE_READY_TYPE) {
          this.refuseHandshake(child, generation);
          return;
        }
      } catch {
        // Not JSON; fall through to drop.
      }
      console.error(
        `Dropping engine message (${checked.reason}): ${checked.detail}`,
      );
      return;
    }
    const msg = checked.message as EngineMessage;

    if (msg.messageType === ENGINE_READY_TYPE) {
      const handshake = checkHandshake({
        schemaVersion: msg.data?.schemaVersion ?? msg.schemaVersion,
        engineGeneration: msg.data?.engineGeneration ?? generation,
      });
      if (
        !handshake.ok ||
        (msg.data?.engineGeneration !== undefined &&
          msg.data.engineGeneration !== generation) ||
        (msg.data?.workspaceId !== undefined &&
          msg.data.workspaceId !== this.opts.workspaceId)
      ) {
        this.refuseHandshake(child, generation);
        return;
      }
      if (this.baseState === "starting" || this.baseState === "restarting") {
        this.readyAt = Date.now();
        this.setState("ready");
        if (this.readyTimer) {
          clearTimeout(this.readyTimer);
          this.readyTimer = undefined;
        }
        const waiters = this.readyWaiters;
        this.readyWaiters = [];
        waiters.forEach((w) => w.resolve());
        const queued = this.queue;
        this.queue = [];
        for (const queuedMsg of queued) {
          this.write(queuedMsg);
        }
      }
      return;
    }

    // Settle tracked GUI requests on their terminal frame; streaming
    // chunks (done:false) keep the request pending (busy).
    const entry = this.pending.get(msg.messageId);
    if (entry && entry.generation === generation) {
      if (msg.data?.done !== false) {
        this.pending.delete(msg.messageId);
        entry.resolve(msg);
        if (this.baseState === "ready") {
          this.opts.onStateChange?.(this.state, this.generation);
        }
      }
    } else if (!entry) {
      this.engineOriginatedIds.push(msg.messageId);
      if (this.engineOriginatedIds.length > 1024) {
        this.engineOriginatedIds.splice(
          0,
          this.engineOriginatedIds.length - 1024,
        );
      }
    }
    this.opts.onMessage(msg, generation);
  }

  private refuseHandshake(child: ChildProcess, generation: number) {
    console.error("Engine ready handshake refused; killing tree");
    if (this.readyTimer) {
      clearTimeout(this.readyTimer);
      this.readyTimer = undefined;
    }
    this.rejectReadyWaiters(
      new EngineStoppedError(
        "engine-crashed",
        generation,
        "Engine handshake refused (schema/generation/workspace mismatch)",
      ),
    );
    this.rejectPending("engine-crashed", "Engine handshake refused");
    this.queue = [];
    this.setState("crashed");
    void this.terminateTree(child).then(() => {
      if (this.child === child) {
        this.child = undefined;
      }
    });
  }

  private handleExit(
    child: ChildProcess,
    generation: number,
    code: number | null,
    signal: NodeJS.Signals | null,
  ) {
    if (this.child !== child) {
      return; // replaced engine exiting late; already handled
    }
    const expected =
      this.baseState === "stopping" || this.baseState === "restarting";
    if (this.readyTimer) {
      clearTimeout(this.readyTimer);
      this.readyTimer = undefined;
    }
    if (expected) {
      // stopInternal owns state/child cleanup and pending rejection.
      return;
    }
    this.child = undefined;
    this.queue = [];
    const err = new EngineStoppedError(
      "engine-crashed",
      generation,
      `Engine exited (code ${code ?? "null"}, signal ${signal ?? "none"})`,
    );
    this.rejectReadyWaiters(err);
    this.rejectPending("engine-crashed", err.message);
    if (this.baseState !== "crashed") {
      this.setState("crashed");
    }
    const policy = this.opts.autoRestart;
    if (
      policy &&
      this.readyAt !== undefined &&
      Date.now() - this.readyAt >= policy.stableMs
    ) {
      this.crashAttempts = 0;
    }
    this.readyAt = undefined;
    const willAutoRestart =
      !!policy &&
      policy.maxAttempts > 0 &&
      this.crashAttempts < policy.maxAttempts;
    this.opts.onCrash?.({
      code,
      signal,
      generation,
      expected: false,
      willAutoRestart,
    });
    this.maybeAutoRestart();
  }

  private maybeAutoRestart() {
    const policy = this.opts.autoRestart;
    if (!policy || policy.maxAttempts <= 0) {
      return;
    }
    if (this.crashAttempts >= policy.maxAttempts) {
      console.error(
        `Engine for ${this.opts.workspacePath} crashed ${this.crashAttempts} ` +
          `times; auto-restart cap reached, staying crashed`,
      );
      return;
    }
    this.crashAttempts += 1;
    const delay = policy.backoffMs * 2 ** (this.crashAttempts - 1);
    this.autoRestartTimer = setTimeout(() => {
      this.autoRestartTimer = undefined;
      if (this.baseState === "crashed") {
        void this.start().catch(() => undefined);
      }
    }, delay);
    this.autoRestartTimer.unref?.();
  }

  private clearAutoRestart() {
    if (this.autoRestartTimer) {
      clearTimeout(this.autoRestartTimer);
      this.autoRestartTimer = undefined;
    }
  }

  private rejectReadyWaiters(err: EngineStoppedError) {
    const waiters = this.readyWaiters;
    this.readyWaiters = [];
    waiters.forEach((w) => w.reject(err));
  }

  private rejectPending(code: EngineStoppedCode, message: string) {
    if (this.pending.size === 0) {
      return;
    }
    const entries = [...this.pending.values()];
    this.pending.clear();
    for (const entry of entries) {
      entry.reject(new EngineStoppedError(code, entry.generation, message));
    }
  }

  /**
   * stdin close -> SIGTERM tree -> grace -> SIGKILL tree, awaiting the
   * child's exit. On Windows stdin stays open: an engine that exits first
   * leaves taskkill no tree to follow. Never signals our own process group (killProcessTree
   * guards pid, and the engine is detached into its own group).
   */
  private terminateTree(child: ChildProcess): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) {
      return Promise.resolve();
    }
    const killTree = this.opts.killTreeFn ?? killProcessTree;
    return new Promise<void>((resolvePromise) => {
      let settled = false;
      const done = () => {
        if (!settled) {
          settled = true;
          clearTimeout(graceTimer);
          clearTimeout(hardTimer);
          resolvePromise();
        }
      };
      child.once("exit", done);
      if (process.platform !== "win32") {
        try {
          child.stdin?.end();
        } catch {
          // Already closed.
        }
      }
      killTree(child, "SIGTERM");
      const graceTimer = setTimeout(() => {
        killTree(child, "SIGKILL");
      }, this.opts.stopGraceMs);
      graceTimer.unref?.();
      // SIGKILL cannot be ignored; this only guards a wedged fake/odd
      // platform so stop()/before-quit can never hang forever.
      const hardTimer = setTimeout(done, this.opts.stopGraceMs + 5_000);
      hardTimer.unref?.();
    });
  }
}

/**
 * Registry keyed by canonical workspace path: opening the same folder
 * via a symlink, trailing slash, or `..` variant returns the existing
 * manager instead of spawning a duplicate engine on one workspace.
 */
interface EngineManagerRegistryEntry {
  manager: EngineManager;
  references: number;
}

export class EngineManagerRegistry {
  private managers = new Map<string, EngineManagerRegistryEntry>();

  acquire(
    workspacePath: string,
    create: (canonicalPath: string) => EngineManager,
  ): { manager: EngineManager; created: boolean } {
    const key = canonicalWorkspacePath(workspacePath);
    const existing = this.managers.get(key);
    if (existing) {
      existing.references += 1;
      return { manager: existing.manager, created: false };
    }
    const manager = create(key);
    this.managers.set(key, { manager, references: 1 });
    return { manager, created: true };
  }

  get(workspacePath: string): EngineManager | undefined {
    return this.managers.get(canonicalWorkspacePath(workspacePath))?.manager;
  }

  /**
   * Release one project reference. The entry stays registered while its
   * process tree stops, so a rapid close+reopen re-acquires the same manager.
   * A new reference acquired during shutdown prevents deletion and lets the
   * queued start own the next generation; the last release stops and removes it.
   */
  async release(workspacePath: string): Promise<void> {
    const key = canonicalWorkspacePath(workspacePath);
    const entry = this.managers.get(key);
    if (!entry) {
      return;
    }
    entry.references = Math.max(0, entry.references - 1);
    if (entry.references > 0) {
      return;
    }
    try {
      await entry.manager.stop();
    } finally {
      if (this.managers.get(key) === entry && entry.references === 0) {
        this.managers.delete(key);
      }
    }
  }

  /**
   * Stop every engine tree (app before-quit / window close), awaiting
   * all of them with an overall ceiling so quit cannot hang forever.
   */
  async stopAll(timeoutMs = 10_000): Promise<void> {
    const all = [...this.managers.values()].map(({ manager }) => manager);
    this.managers.clear();
    await Promise.race([
      Promise.allSettled(all.map((manager) => manager.stop())),
      new Promise<void>((resolvePromise) => {
        const timer = setTimeout(resolvePromise, timeoutMs);
        timer.unref?.();
      }),
    ]);
  }

  get size(): number {
    return this.managers.size;
  }
}
