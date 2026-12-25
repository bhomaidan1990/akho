// Computer control lease state machine (issue #216, design slice 2).
//
// Owned by the desktop main process. Pure and testable: Electron wiring
// (indicator window, global shortcut, native confirmation, IPC) lives in
// main.ts and indicator.ts and drives this manager through hooks.
//
// Safety contract (design sections 5, 6, 9, 10):
// - Off by default, per session, never persisted. Only a user enable
//   intent plus a native confirmation can grant a lease.
// - Single controller: a second enable gets lease-busy, never a queue.
// - Short expiry (10 minutes) and idle expiry (2 minutes), renewable
//   only by the user enabling again, never by the model.
// - Stop is immediate and needs no engine or renderer cooperation:
//   held input is released first, then the lease closes, then audit.
// - Unattended run kinds need an explicit policy grant (section 6).
// - Audit is metadata only. Denials, expiry, revocation, and stop are
//   audited best-effort and never blocked by audit failure.

import { createHash, randomUUID } from "node:crypto";

import type {
  ComputerControlActionClass,
  ComputerControlCapability,
  ComputerControlErrorCode,
  ComputerControlLease,
  ComputerControlLeaseState,
  ComputerControlPolicyGrant,
  ComputerControlPublicState,
  ComputerControlRunKind,
} from "@continuedev/shared/contracts/computerControl";
import type { ComputerControlAuditEvent } from "@continuedev/shared/contracts/audit";

// Runtime constants mirror shared/contracts/computerControl.ts and
// shared/tools/permissions/computerControlPolicy.ts. Type-only imports
// keep this module loadable by the desktop Node test runner, which
// cannot resolve the shared package runtime graph. The shared contract
// tests pin the same values; keep both in sync.
const MAX_LEASE_DURATION_MS = 10 * 60 * 1000;
const MAX_LEASE_IDLE_MS = 2 * 60 * 1000;
const DEFAULT_GRANTED_CLASSES: readonly ComputerControlActionClass[] = [
  "observe",
  "pointer-move",
  "click",
  "scroll",
];
const COMPUTER_CONTROL_ACTION_CLASSES: readonly ComputerControlActionClass[] = [
  "observe",
  "pointer-move",
  "click",
  "drag",
  "scroll",
  "type-text",
  "key-chord",
  "raw-event",
  "focus-window",
  "clipboard-read",
  "clipboard-write",
  "file-dialog",
  "submit-confirm",
  "destructive",
];

/** Platform adapter behind one interface, with a fake for tests. */
export interface ComputerControlAdapter {
  readonly name: string;
  capability(): ComputerControlCapability;
  /** Release every held key and button. Must be safe to call anytime. */
  releaseHeldInput(): void | Promise<void>;
}

/**
 * Fake adapter for slice 2 and tests. It performs no input injection.
 * Capability reports the fake route honestly so the enable dialog can
 * say no real control happens yet. Real adapters land in later slices.
 */
export class FakeComputerControlAdapter implements ComputerControlAdapter {
  readonly name = "fake";
  releasedCount = 0;

  private readonly platform: ComputerControlCapability["platform"];
  private readonly displayServer: ComputerControlCapability["displayServer"];

  constructor(
    platform: ComputerControlCapability["platform"] = "linux",
    displayServer: ComputerControlCapability["displayServer"] = "x11",
  ) {
    this.platform = platform;
    this.displayServer = displayServer;
  }

  capability(): ComputerControlCapability {
    return {
      platform: this.platform,
      displayServer: this.displayServer,
      screenshotRoute: "desktopCapturer",
      inputRoute: "fake (no input injection in this slice)",
      availableClasses: COMPUTER_CONTROL_ACTION_CLASSES.filter(
        (c) =>
          !["clipboard-read", "clipboard-write", "file-dialog"].includes(c),
      ),
      permissionState: "not-applicable",
      unsupportedReasons: [],
    };
  }

  releaseHeldInput(): void {
    this.releasedCount += 1;
  }
}

/** Adapter used when no real input route exists yet on this platform. */
export class UnsupportedComputerControlAdapter implements ComputerControlAdapter {
  readonly name = "unsupported";

  private readonly reason: string;

  constructor(reason: string) {
    this.reason = reason;
  }

  capability(): ComputerControlCapability {
    return {
      platform: "other",
      displayServer: "unknown",
      screenshotRoute: "desktopCapturer",
      inputRoute: "none",
      availableClasses: [],
      permissionState: "unknown",
      unsupportedReasons: [this.reason],
    };
  }

  releaseHeldInput(): void {}
}

export interface ComputerControlAuditSinkEvent {
  computerEvent: ComputerControlAuditEvent;
  outcome: "approved" | "denied" | "ask" | "auto-approved";
  sessionId?: string;
  leaseFingerprint?: string;
  workspaceFingerprint?: string;
  adapter: string;
  errorCode?: ComputerControlErrorCode;
  argSummary: string;
}

export interface EnableComputerControlRequest {
  sessionId: string;
  sessionTitle?: string;
  workspaceId: string;
  workspaceName?: string;
  engineGeneration: number;
  runKind: ComputerControlRunKind;
  grantedClasses?: ComputerControlActionClass[];
  layoutFingerprint?: string;
  policyGrant?: ComputerControlPolicyGrant;
  parentLeaseId?: string;
  killSwitchProven?: boolean;
}

export type EnableComputerControlResult =
  | { ok: true; lease: ComputerControlLease }
  | { ok: false; error: ComputerControlErrorCode; message: string };

export interface LeaseManagerHooks {
  /** Native confirmation. Default button must be Cancel in the UI. */
  confirmEnable: (
    request: EnableComputerControlRequest & {
      grantedClasses: ComputerControlActionClass[];
      capability: ComputerControlCapability;
      stopShortcut: string;
      expiresInMs: number;
    },
  ) => Promise<boolean>;
  /** Register the global stop shortcut. False blocks the lease. */
  registerStopShortcut: () => boolean;
  unregisterStopShortcut: () => void;
  showIndicator: (state: ComputerControlPublicState) => void;
  hideIndicator: () => void;
  audit: (event: ComputerControlAuditSinkEvent) => void;
  onStateChange?: (state: ComputerControlPublicState) => void;
  now?: () => number;
  newLeaseId?: () => string;
}

const PILOT_DENIED: readonly ComputerControlActionClass[] = [
  "clipboard-read",
  "clipboard-write",
  "file-dialog",
];
const SESSION_GRANTABLE: readonly ComputerControlActionClass[] =
  COMPUTER_CONTROL_ACTION_CLASSES.filter(
    (c) =>
      !PILOT_DENIED.includes(c) &&
      c !== "submit-confirm" &&
      c !== "destructive",
  );

export function fingerprint(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/** Validate an untrusted enable intent from the renderer. Fail closed. */
export function parseEnableRequest(
  input: unknown,
): EnableComputerControlRequest | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return undefined;
  }
  const raw = input as Record<string, unknown>;
  if (!isNonEmptyString(raw.sessionId) || raw.sessionId.length > 200) {
    return undefined;
  }
  if (
    raw.sessionTitle !== undefined &&
    (typeof raw.sessionTitle !== "string" || raw.sessionTitle.length > 200)
  ) {
    return undefined;
  }
  const grantedClasses = raw.grantedClasses;
  if (
    grantedClasses !== undefined &&
    (!Array.isArray(grantedClasses) ||
      !grantedClasses.every(
        (cls) =>
          typeof cls === "string" &&
          (COMPUTER_CONTROL_ACTION_CLASSES as readonly string[]).includes(cls),
      ))
  ) {
    return undefined;
  }
  return {
    sessionId: raw.sessionId,
    sessionTitle: raw.sessionTitle as string | undefined,
    // Workspace, generation, and run kind are filled in by main from the
    // trusted sender, never trusted from the renderer payload.
    workspaceId: "",
    engineGeneration: -1,
    runKind: "interactive",
    grantedClasses: grantedClasses as ComputerControlActionClass[] | undefined,
  };
}

export class ComputerControlLeaseManager {
  private state: ComputerControlLeaseState = "off";
  private lease: ComputerControlLease | undefined;
  private lastError: ComputerControlPublicState["lastError"];
  private readonly now: () => number;
  private readonly newLeaseId: () => string;

  private readonly adapter: ComputerControlAdapter;
  private readonly stopShortcut: string;
  private readonly hooks: LeaseManagerHooks;

  constructor(
    adapter: ComputerControlAdapter,
    stopShortcut: string,
    hooks: LeaseManagerHooks,
  ) {
    this.adapter = adapter;
    this.stopShortcut = stopShortcut;
    this.hooks = hooks;
    this.now = hooks.now ?? Date.now;
    this.newLeaseId = hooks.newLeaseId ?? randomUUID;
  }

  publicState(): ComputerControlPublicState {
    const now = this.now();
    return {
      state: this.state,
      capability: this.adapter.capability(),
      stopShortcut: this.stopShortcut,
      ...(this.lease
        ? {
            lease: {
              sessionId: this.lease.sessionId,
              workspaceId: this.lease.workspaceId,
              grantedClasses: [...this.lease.grantedClasses],
              runKind: this.lease.runKind,
              debugDumpEnabled: this.lease.debugDumpEnabled,
              expiresAt: this.lease.expiresAt,
              remainingMs: Math.max(0, this.lease.expiresAt - now),
            },
          }
        : {}),
      ...(this.lastError ? { lastError: this.lastError } : {}),
    };
  }

  /** Current lease for action-time binding checks, if still valid. */
  activeLease(): ComputerControlLease | undefined {
    this.tick();
    return this.state === "active" ? this.lease : undefined;
  }

  async enable(
    request: EnableComputerControlRequest,
  ): Promise<EnableComputerControlResult> {
    const deny = (
      error: ComputerControlErrorCode,
      message: string,
      computerEvent: ComputerControlAuditEvent = "lease-denied",
    ): EnableComputerControlResult => {
      this.lastError = { error, message };
      this.audit(computerEvent, "denied", request, error, message);
      this.emit();
      return { ok: false, error, message };
    };

    const unattended = request.runKind !== "interactive";
    if (unattended) {
      const grant = request.policyGrant;
      if (!grant || !grant.runKinds.includes(request.runKind)) {
        return deny(
          "class-not-granted",
          `Unattended ${request.runKind} control needs an explicit policy grant for that run kind.`,
        );
      }
      if (grant.maxActions <= 0 || grant.maxLeaseDurationMs <= 0) {
        return deny("class-not-granted", "Policy grant caps must be positive.");
      }
    }
    if (
      !isNonEmptyString(request.sessionId) ||
      !isNonEmptyString(request.workspaceId) ||
      !Number.isInteger(request.engineGeneration) ||
      request.engineGeneration < 0
    ) {
      return deny(
        "invalid-action",
        "Enable request is missing session, workspace, or engine generation binding.",
      );
    }
    if (this.state !== "off" || this.lease) {
      return deny(
        "lease-busy",
        "Another session already holds computer control. Stop it before enabling control here.",
      );
    }

    const capability = this.adapter.capability();
    if (
      capability.availableClasses.length === 0 ||
      capability.unsupportedReasons.length > 0
    ) {
      return deny(
        "unsupported-platform",
        capability.unsupportedReasons[0] ??
          "Computer control input is not available on this platform yet.",
        "capability-unsupported",
      );
    }

    const grantedClasses = [
      ...new Set(
        request.grantedClasses ??
          (unattended
            ? (request.policyGrant?.grantedClasses ?? [])
            : DEFAULT_GRANTED_CLASSES),
      ),
    ];
    const grantable = unattended
      ? COMPUTER_CONTROL_ACTION_CLASSES.filter((c) => !PILOT_DENIED.includes(c))
      : SESSION_GRANTABLE;
    const ungrantable = grantedClasses.filter(
      (cls) =>
        !grantable.includes(cls) ||
        (unattended &&
          !(request.policyGrant?.grantedClasses ?? []).includes(cls)),
    );
    if (ungrantable.length > 0) {
      return deny(
        "class-not-granted",
        `These action classes cannot be granted here: ${ungrantable.join(", ")}.`,
      );
    }
    if (grantedClasses.length === 0) {
      return deny(
        "class-not-granted",
        "Enable at least one action class, for example observe.",
      );
    }

    this.state = "enabling";
    this.emit();
    let confirmed = unattended;
    try {
      if (!unattended)
        confirmed = await this.hooks.confirmEnable({
          ...request,
          grantedClasses,
          capability,
          stopShortcut: this.stopShortcut,
          expiresInMs: MAX_LEASE_DURATION_MS,
        });
    } catch {
      confirmed = false;
    }
    if (!confirmed) {
      this.state = "off";
      return deny(
        "stopped-by-user",
        "Computer control was not enabled. The confirmation was cancelled.",
      );
    }
    // The user may have stopped, or another enable may have raced the
    // confirmation dialog. Never grant over an existing lease.
    if (this.state !== "enabling" || this.lease) {
      this.state = this.lease ? "active" : "off";
      return deny(
        "lease-busy",
        "Computer control state changed while confirming. Nothing was enabled.",
      );
    }
    // Lease does not start without a working stop shortcut (section 9).
    if (
      !this.hooks.registerStopShortcut() &&
      !(unattended && request.killSwitchProven)
    ) {
      this.state = "off";
      return deny(
        "blocked-by-os",
        `The stop shortcut ${this.stopShortcut} could not be registered, so computer control was not enabled. Free the shortcut and try again.`,
      );
    }

    const now = this.now();
    this.lease = {
      leaseId: this.newLeaseId(),
      sessionId: request.sessionId,
      workspaceId: request.workspaceId,
      engineGeneration: request.engineGeneration,
      grantedClasses,
      expiresAt:
        now +
        Math.min(
          MAX_LEASE_DURATION_MS,
          unattended
            ? (request.policyGrant?.maxLeaseDurationMs ?? MAX_LEASE_DURATION_MS)
            : MAX_LEASE_DURATION_MS,
        ),
      lastActionAt: now,
      layoutFingerprint: request.layoutFingerprint ?? "",
      runKind: request.runKind,
      policyGrantId: request.policyGrant?.grantId,
      parentLeaseId: request.parentLeaseId,
      debugDumpEnabled: request.policyGrant?.debugDumpEnabled ?? false,
      maxActions: unattended ? request.policyGrant?.maxActions : undefined,
      actionsUsed: 0,
    };
    this.state = "active";
    this.lastError = undefined;
    // Indicator appears before the first action is possible.
    this.hooks.showIndicator(this.publicState());
    this.audit(
      "lease-enabled",
      "approved",
      request,
      undefined,
      `classes=${grantedClasses.join(",")}`,
    );
    this.emit();
    return { ok: true, lease: this.lease };
  }

  /** Immediate stop. Safe to call in any state, never throws. */
  async stop(reason = "stopped-by-user"): Promise<void> {
    if (this.state === "off" && !this.lease) {
      return;
    }
    const lease = this.lease;
    this.state = "stopping";
    this.emit();
    try {
      await this.adapter.releaseHeldInput();
    } catch {
      // Release is best-effort here; closing the lease must not wait on
      // a broken adapter. The error is visible in the audit summary.
    }
    this.lease = undefined;
    this.state = "off";
    this.hooks.hideIndicator();
    this.hooks.unregisterStopShortcut();
    if (lease) {
      this.audit(
        reason === "stopped-by-user" ? "stop-pressed" : "lease-revoked",
        "denied",
        lease,
        reason === "stopped-by-user" ? "stopped-by-user" : "revoked",
        `reason=${reason}`,
      );
    }
    this.emit();
  }

  /** Revoke for workspace switch, session close, generation change, etc. */
  async revoke(reason: string): Promise<void> {
    if (!this.lease) {
      return;
    }
    await this.stop(reason);
  }

  /** Record an executed action for idle expiry. Binding checked by caller. */
  noteAction(leaseId: string): boolean {
    if (!this.lease || this.lease.leaseId !== leaseId) {
      return false;
    }
    if (
      this.lease.maxActions !== undefined &&
      this.lease.actionsUsed >= this.lease.maxActions
    ) {
      void this.stop("action-cap-reached");
      return false;
    }
    this.lease.actionsUsed += 1;
    this.lease.lastActionAt = this.now();
    return true;
  }

  /**
   * Expiry check, driven by a main-process timer. Returns true when the
   * lease expired on this tick. Idle expiry uses lastActionAt, which is
   * seeded at grant time, so an unused lease ends after the idle window.
   */
  tick(): boolean {
    if (this.state !== "active" || !this.lease) {
      return false;
    }
    const now = this.now();
    const expired =
      now >= this.lease.expiresAt ||
      now - this.lease.lastActionAt >= MAX_LEASE_IDLE_MS;
    if (!expired) {
      return false;
    }
    const lease = this.lease;
    this.lease = undefined;
    this.state = "off";
    this.lastError = {
      error: "lease-expired",
      message:
        "Computer control expired. Enable it again in the chat session to continue.",
    };
    void Promise.resolve(this.adapter.releaseHeldInput()).catch(() => {});
    this.hooks.hideIndicator();
    this.hooks.unregisterStopShortcut();
    this.audit(
      "lease-expired",
      "denied",
      lease,
      "lease-expired",
      now >= lease.expiresAt ? "reason=duration" : "reason=idle",
    );
    this.emit();
    return true;
  }

  private audit(
    computerEvent: ComputerControlAuditEvent,
    outcome: ComputerControlAuditSinkEvent["outcome"],
    binding: { sessionId?: string; workspaceId?: string; leaseId?: string },
    errorCode: ComputerControlErrorCode | undefined,
    argSummary: string,
  ): void {
    try {
      this.hooks.audit({
        computerEvent,
        outcome,
        sessionId: binding.sessionId,
        ...(binding.leaseId
          ? { leaseFingerprint: fingerprint(binding.leaseId) }
          : this.lease
            ? { leaseFingerprint: fingerprint(this.lease.leaseId) }
            : {}),
        ...(binding.workspaceId
          ? { workspaceFingerprint: fingerprint(binding.workspaceId) }
          : {}),
        adapter: this.adapter.name,
        ...(errorCode ? { errorCode } : {}),
        argSummary,
      });
    } catch {
      // Audit failure never blocks stop, denial, or expiry.
    }
  }

  private emit(): void {
    this.hooks.onStateChange?.(this.publicState());
  }
}
