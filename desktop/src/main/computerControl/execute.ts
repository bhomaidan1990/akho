// Computer control execution in desktop main (issue #216).
// Main re-validates every backend request: lease binding, action class
// policy, geometry freshness, rate limit, audit before mutation, then
// adapter execution and a post-action screenshot. Unattended callers
// (scheduler, automation, headless, Docker, MCP, Skill, background,
// subagent) auto-enable a lease only from a persisted user policy
// grant; they cannot create or widen one here.
import type {
  ComputerControlAction,
  ComputerControlActionClass,
  ComputerControlDebugDump,
  ComputerControlErrorCode,
  ComputerControlExecuteRequest,
  ComputerControlExecuteResult,
  ComputerControlPolicyGrant,
  ComputerControlRunKind,
} from "@continuedev/shared/contracts/computerControl";
import {
  isForbiddenInput,
  pressesEnter,
} from "@continuedev/shared/contracts/computerControlKeys";
import type { CapturedScreen } from "../screenCapture";
import type {
  ComputerControlAuditSinkEvent,
  ComputerControlLeaseManager,
} from "./lease";
import { describeAction } from "./describeAction.ts";
import type { InputTarget } from "./x11";

export interface ExecuteAdapter {
  readonly name: string;
  execute(
    action: ComputerControlAction,
    point?: { x: number; y: number },
    toPoint?: { x: number; y: number },
    target?: InputTarget,
  ): Promise<void>;
  resolveTarget?(
    action: ComputerControlAction,
    point?: { x: number; y: number },
  ): Promise<InputTarget | undefined>;
  trackFocus?(): Promise<void>;
  releaseHeldInput(): void | Promise<void>;
}

export interface ExecuteDeps {
  leaseManager: ComputerControlLeaseManager;
  adapter: ExecuteAdapter;
  capture: () => Promise<CapturedScreen[]>;
  currentLayoutFingerprint: () => string;
  confirmAction: (info: {
    action: ComputerControlAction;
    actionClass: ComputerControlActionClass;
    details: string;
  }) => Promise<boolean>;
  audit: (event: ComputerControlAuditSinkEvent) => void | Promise<void>;
  onAuditFailure?: (message: string) => void;
  loadPolicyGrants: () => ComputerControlPolicyGrant[];
  now?: () => number;
  toInputPoint?: (point: { x: number; y: number }) => { x: number; y: number };
  settleMs?: number;
}

const PER_ACTION: readonly ComputerControlActionClass[] = [
  "click",
  "submit-confirm",
  "destructive",
  "drag",
  "type-text",
  "key-chord",
  "raw-event",
  "focus-window",
];
const PILOT_DENIED: readonly ComputerControlActionClass[] = [
  "clipboard-read",
  "clipboard-write",
  "file-dialog",
];

export function actionClassOf(
  action: ComputerControlAction,
): ComputerControlActionClass {
  switch (action.action) {
    case "screenshot":
      return "observe";
    case "move":
      return "pointer-move";
    case "click":
      return action.targetSensitivity === "destructive"
        ? "destructive"
        : action.targetSensitivity === "submit"
          ? "submit-confirm"
          : "click";
    case "drag":
      return "drag";
    case "scroll":
      return "scroll";
    case "type":
      return "type-text";
    case "key":
      return "key-chord";
    case "raw":
      return "raw-event";
    case "sequence":
      return (action.sequence ?? []).some((x) => x.step === "type")
        ? "type-text"
        : (action.sequence ?? []).some((x) => x.step === "key")
          ? "key-chord"
          : "observe";
    case "wait":
      return "observe";
    case "focus":
      return "focus-window";
  }
}

interface Geometry {
  displayId: string;
  primary?: boolean;
  screenshotWidth: number;
  screenshotHeight: number;
  logicalWidth: number;
  logicalHeight: number;
  logicalX: number;
  logicalY: number;
  layoutFingerprint: string;
}

function requiredClasses(
  action: ComputerControlAction,
  base: ComputerControlActionClass,
): ComputerControlActionClass[] {
  const required = new Set<ComputerControlActionClass>([base]);
  const hasClick =
    action.action === "click" ||
    (action.sequence ?? []).some((x) => x.step === "click");
  // Semantic target classification from pixels is not solved, so an
  // unattended click is potentially submit or destructive regardless
  // of model-authored sensitivity. Interactive clicks instead get a
  // fresh confirmation bound to the exact action below.
  if (hasClick) {
    required.add("click");
    required.add("submit-confirm");
    required.add("destructive");
  }
  if (pressesEnter(action)) required.add("submit-confirm");
  // A typed sequence derives type-text/key-chord from its steps and
  // needs no raw-event grant; raw keycode/coordinate sequences keep
  // raw-event as their base class. A raw sequence must not smuggle typing or key chords past the
  // classes those actions need on their own: a type step requires
  // type-text and a key step requires key-chord, on top of raw-event.
  // Missing either denies the whole sequence before the adapter runs.
  if ((action.sequence ?? []).some((x) => x.step === "type")) {
    required.add("type-text");
  }
  if ((action.sequence ?? []).some((x) => x.step === "key")) {
    required.add("key-chord");
  }
  return [...required];
}

export class ComputerControlExecutor {
  private geometries = new Map<string, Geometry>();
  private actionTimes: number[] = [];
  private queue: Promise<unknown> = Promise.resolve();
  private readonly now: () => number;
  private readonly deps: ExecuteDeps;

  constructor(deps: ExecuteDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
  }

  private fail(
    error: ComputerControlErrorCode,
    message: string,
    actionClass: ComputerControlActionClass,
    request: ComputerControlExecuteRequest,
  ): ComputerControlExecuteResult {
    const recordDenial = async () =>
      this.deps.audit({
        computerEvent: "action-denied",
        outcome: "denied",
        sessionId: request.sessionId,
        adapter: this.deps.adapter.name,
        errorCode: error,
        argSummary: `action=${request.action.action} class=${actionClass}`,
      });
    void recordDenial().catch(() => undefined);
    return {
      ok: false,
      error,
      message,
      actionClass,
      adapter: this.deps.adapter.name,
    };
  }

  private lastCaptureDisplayIds: string[] = [];

  remember(screens: CapturedScreen[]): void {
    const seen: string[] = [];
    for (const s of screens) {
      if (!s.displayId || s.logicalWidth === undefined) continue;
      seen.push(s.displayId);
      this.geometries.set(s.displayId, {
        primary: s.isPrimary ?? /\(primary\)\s*$/.test(s.label ?? ""),
        displayId: s.displayId,
        screenshotWidth: s.width,
        screenshotHeight: s.height,
        logicalWidth: s.logicalWidth,
        logicalHeight: s.logicalHeight ?? s.height,
        logicalX: s.logicalX ?? 0,
        logicalY: s.logicalY ?? 0,
        layoutFingerprint: s.layoutFingerprint,
      });
    }
    if (seen.length) {
      this.lastCaptureDisplayIds = seen;
      for (const id of [...this.geometries.keys()]) {
        if (!seen.includes(id)) this.geometries.delete(id);
      }
    }
  }

  private mapPoint(
    displayId: string | undefined,
    x: number | undefined,
    y: number | undefined,
    geometryFingerprint?: string,
  ): { x: number; y: number } | undefined {
    if (!displayId || x === undefined || y === undefined) return undefined;
    if (
      !geometryFingerprint ||
      geometryFingerprint !== this.deps.currentLayoutFingerprint()
    )
      return undefined;
    const g = this.geometries.get(displayId);
    if (!g) return undefined;
    if (g.layoutFingerprint !== geometryFingerprint) {
      return undefined;
    }
    if (x < 0 || y < 0 || x > g.screenshotWidth || y > g.screenshotHeight) {
      return undefined;
    }
    return {
      x: g.logicalX + Math.round((x / g.screenshotWidth) * g.logicalWidth),
      y: g.logicalY + Math.round((y / g.screenshotHeight) * g.logicalHeight),
    };
  }

  /**
   * Normalized 0-1000 coordinates from text computer-use models,
   * resolved on the primary display against the last screenshot
   * geometry remembered in this executor. No remembered screenshot,
   * or a layout change since it, fails closed as stale geometry.
   */
  private mapNormalizedPoint(
    x: number | undefined,
    y: number | undefined,
  ): { x: number; y: number } | undefined {
    if (x === undefined || y === undefined) return undefined;
    if (x < 0 || x > 1000 || y < 0 || y > 1000) return undefined;
    const last = this.lastCaptureDisplayIds
      .map((id) => this.geometries.get(id))
      .filter((g): g is Geometry => Boolean(g));
    const g = last.find((entry) => entry.primary) ?? last[0];
    if (!g) return undefined;
    if (g.layoutFingerprint !== this.deps.currentLayoutFingerprint()) {
      return undefined;
    }
    return {
      x:
        g.logicalX +
        Math.min(
          g.logicalWidth - 1,
          Math.max(0, Math.round((x / 1000) * g.logicalWidth)),
        ),
      y:
        g.logicalY +
        Math.min(
          g.logicalHeight - 1,
          Math.max(0, Math.round((y / 1000) * g.logicalHeight)),
        ),
    };
  }

  private failInput(
    error: unknown,
    leaseId: string,
    actionClass: ComputerControlActionClass,
    request: ComputerControlExecuteRequest,
  ): ComputerControlExecuteResult {
    const message = error instanceof Error ? error.message : "unknown";
    if (this.deps.leaseManager.activeLease()?.leaseId !== leaseId) {
      return this.fail(
        "stopped-by-user",
        "Computer control ended during this action. Part of the input may have been sent.",
        actionClass,
        request,
      );
    }
    if ((error as { code?: unknown })?.code === "target-uncertain") {
      const partial =
        request.action.action === "sequence" || request.action.action === "raw"
          ? " Part of the input may have been sent. Take a screenshot to verify the visible state before retrying."
          : "";
      return this.fail(
        "target-uncertain",
        message.includes("may have been sent") ? message : message + partial,
        actionClass,
        request,
      );
    }
    return this.fail(
      "adapter-crashed",
      request.action.action === "sequence" || request.action.action === "raw"
        ? `Sequence failed partway: ${message}. Part of the input may have been sent. Take a screenshot to verify the visible state before retrying.`
        : `Input adapter failed: ${message}. Screenshot to check state.`,
      actionClass,
      request,
    );
  }

  private toInputPoint(point: { x: number; y: number } | undefined) {
    return point && (this.deps.toInputPoint?.(point) ?? point);
  }

  execute(
    request: ComputerControlExecuteRequest & {
      workspaceId: string;
      engineGeneration: number;
    },
  ): Promise<ComputerControlExecuteResult> {
    const result = this.queue.then(() => this.executeNext(request));
    this.queue = result.catch(() => undefined);
    return result;
  }

  private async executeNext(
    request: ComputerControlExecuteRequest & {
      workspaceId: string;
      engineGeneration: number;
    },
  ): Promise<ComputerControlExecuteResult> {
    const action = request.action;
    const actionClass = actionClassOf(action);
    const runKind: ComputerControlRunKind = request.runKind ?? "interactive";
    const unattended = runKind !== "interactive";
    const required = requiredClasses(action, actionClass);
    if (isForbiddenInput(action)) {
      return this.fail(
        "blocked-by-os",
        "That key chord or raw keycode combination is refused.",
        actionClass,
        request,
      );
    }

    if (PILOT_DENIED.includes(actionClass)) {
      return this.fail(
        "class-not-granted",
        `${actionClass} is denied in the pilot.`,
        actionClass,
        request,
      );
    }

    let lease = this.deps.leaseManager.activeLease();
    let grant: ComputerControlPolicyGrant | undefined;
    if (unattended) {
      grant = this.deps
        .loadPolicyGrants()
        .find(
          (g) =>
            g.runKinds.includes(runKind) &&
            required.every((c) => g.grantedClasses.includes(c)),
        );
      if (!grant) {
        return this.fail(
          "class-not-granted",
          `Unattended ${runKind} control needs an explicit user policy grant for that run kind.`,
          actionClass,
          request,
        );
      }
      if (!required.every((c) => grant?.grantedClasses.includes(c))) {
        return this.fail(
          "class-not-granted",
          `${required.join(", ")} must be pre-granted for ${runKind} runs.`,
          actionClass,
          request,
        );
      }
      const keycodes = [
        ...(action.keycodes ?? []),
        ...(action.sequence ?? [])
          .filter((s) => s.step === "keycode")
          .map((s) => (s as { keycode: number }).keycode),
      ];
      if (
        keycodes.some(
          (k) =>
            (grant?.rawKeycodeDenylist ?? []).includes(k) ||
            !grant?.rawKeycodeAllowlist?.length ||
            !grant.rawKeycodeAllowlist.includes(k),
        )
      ) {
        return this.fail(
          "class-not-granted",
          "Unattended raw keycodes need an explicit policy allowlist and must not be denylisted.",
          actionClass,
          request,
        );
      }
      if (
        lease &&
        (lease.runKind !== runKind ||
          lease.policyGrantId !== grant.grantId ||
          lease.workspaceId !== request.workspaceId ||
          lease.engineGeneration !== request.engineGeneration ||
          lease.maxActions !== grant.maxActions ||
          lease.expiresAt - this.now() > grant.maxLeaseDurationMs ||
          lease.actionsUsed >= grant.maxActions)
      ) {
        return this.fail(
          "lease-busy",
          "Existing lease is incompatible with this unattended run kind, policy grant, or caps. Stop it and start a correctly bounded lease.",
          actionClass,
          request,
        );
      }
      if (!lease) {
        const enabled = await this.deps.leaseManager.enable({
          sessionId: request.sessionId ?? `${runKind}-run`,
          workspaceId: request.workspaceId,
          engineGeneration: request.engineGeneration,
          runKind,
          grantedClasses: grant.grantedClasses,
          policyGrant: grant,
          layoutFingerprint: this.deps.currentLayoutFingerprint(),
          // Kill switches: expiry, action cap, audit failure denial,
          // adapter error revocation, and the banner stop control.
          killSwitchProven:
            grant.maxActions > 0 && grant.maxLeaseDurationMs > 0,
        });
        if (!enabled.ok) {
          return this.fail(
            enabled.error,
            enabled.message,
            actionClass,
            request,
          );
        }
        lease = enabled.lease;
      }
    }

    if (!lease) {
      return this.fail(
        "control-off",
        "Computer control is off. Enable it in the chat session first.",
        actionClass,
        request,
      );
    }
    if (
      lease.runKind !== runKind ||
      lease.workspaceId !== request.workspaceId ||
      lease.engineGeneration !== request.engineGeneration ||
      (request.sessionId &&
        lease.sessionId !== request.sessionId &&
        !unattended)
    ) {
      return this.fail(
        "lease-busy",
        "Lease is bound to another session, workspace, or engine generation.",
        actionClass,
        request,
      );
    }
    const leaseClasses = unattended
      ? required
      : [
          actionClass,
          ...required.filter((c) => c === "type-text" || c === "key-chord"),
        ].filter((c) => c !== "submit-confirm" && c !== "destructive");
    if (!leaseClasses.every((c) => lease.grantedClasses.includes(c))) {
      return this.fail(
        "class-not-granted",
        `${leaseClasses.join(", ")} is not granted in this lease.`,
        actionClass,
        request,
      );
    }

    // Rate limit: 30 actions per minute, raw steps count individually.
    const now = this.now();
    this.actionTimes = this.actionTimes.filter((t) => now - t < 60000);
    const cost =
      action.action === "raw" || action.action === "sequence"
        ? Math.max(
            1,
            (action.sequence?.length ?? 0) + (action.keycodes?.length ?? 0),
          )
        : 1;
    if (this.actionTimes.length + cost > 30) {
      return this.fail(
        "rate-limited",
        "Computer control rate limit reached. Wait before acting again.",
        actionClass,
        request,
      );
    }

    // Geometry: screenshot first when coordinates are needed and unknown.
    const needsPoint = ["move", "click", "drag", "scroll", "focus"].includes(
      action.action,
    );
    let point: { x: number; y: number } | undefined;
    let toPoint: { x: number; y: number } | undefined;
    if (needsPoint) {
      const normalized = action.coordinateSpace === "normalized-1000";
      point = normalized
        ? this.mapNormalizedPoint(action.x, action.y)
        : this.mapPoint(
            action.displayId,
            action.x,
            action.y,
            action.geometryFingerprint,
          );
      if (!point) {
        return this.fail(
          "stale-geometry",
          normalized
            ? "Normalized coordinates need a screenshot first in this session, and the display layout must not have changed since it. Take a screenshot, recompute coordinates from it, and retry the corrected action."
            : "Display layout changed or point is outside the screenshot. Take a screenshot, recompute coordinates from it, and retry the corrected action.",
          actionClass,
          request,
        );
      }
      if (action.action === "drag") {
        toPoint = normalized
          ? this.mapNormalizedPoint(action.toX, action.toY)
          : this.mapPoint(
              action.displayId,
              action.toX,
              action.toY,
              action.geometryFingerprint,
            );
        if (!toPoint) {
          return this.fail(
            "stale-geometry",
            "Drag target is outside the screenshot. Take a screenshot, recompute coordinates, and retry.",
            actionClass,
            request,
          );
        }
      }
    }

    // Map raw sequence coordinates from screenshot pixels to logical.
    let execAction = action;
    let inputAction = action;
    if (action.action === "raw" && action.sequence?.length) {
      const steps = [];
      const inputSteps = [];
      for (const step of action.sequence) {
        if (
          step.step === "move" ||
          step.step === "click" ||
          step.step === "scroll"
        ) {
          const mapped = this.mapPoint(
            step.displayId,
            step.x,
            step.y,
            step.geometryFingerprint,
          );
          if (!mapped) {
            return this.fail(
              "stale-geometry",
              "Raw sequence point has stale geometry. Take a screenshot, recompute coordinates, and retry.",
              actionClass,
              request,
            );
          }
          steps.push({ ...step, ...mapped });
          inputSteps.push({ ...step, ...this.toInputPoint(mapped) });
        } else {
          steps.push(step);
          inputSteps.push(step);
        }
      }
      execAction = { ...action, sequence: steps };
      inputAction = { ...action, sequence: inputSteps };
    }

    const inputPoint = this.toInputPoint(point);
    let target: InputTarget | undefined;
    try {
      if (action.action !== "screenshot") {
        target = await this.deps.adapter.resolveTarget?.(
          inputAction,
          inputPoint,
        );
      }
    } catch (error) {
      return this.failInput(error, lease.leaseId, actionClass, request);
    }

    if (!unattended && PER_ACTION.includes(actionClass)) {
      const details = describeAction(
        {
          ...execAction,
          ...point,
          ...(toPoint ? { toX: toPoint.x, toY: toPoint.y } : {}),
        },
        target?.title,
      );
      if (!details) {
        return this.fail(
          "invalid-action",
          "The action is too long to show for approval. Split it into smaller actions.",
          actionClass,
          request,
        );
      }
      const confirmed = await this.deps
        .confirmAction({ action, actionClass, details })
        .catch(() => false);
      if (this.deps.leaseManager.activeLease()?.leaseId !== lease.leaseId) {
        return this.fail(
          "stopped-by-user",
          "Computer control ended before the action ran. Nothing was sent.",
          actionClass,
          request,
        );
      }
      if (!confirmed) {
        return this.fail(
          "fresh-confirmation-required",
          `${actionClass} was not confirmed by the user.`,
          actionClass,
          request,
        );
      }
    }

    // Audit before mutation; failure denies unattended and interactive.
    if (action.action !== "screenshot") {
      try {
        await this.deps.audit({
          computerEvent: "action-approved",
          outcome: unattended ? "auto-approved" : "approved",
          sessionId: lease.sessionId,
          adapter: this.deps.adapter.name,
          argSummary: `action=${action.action} class=${actionClass} runKind=${runKind}`,
        });
      } catch {
        return this.fail(
          "adapter-crashed",
          "Audit append failed, action denied.",
          actionClass,
          request,
        );
      }
    }

    if (!this.deps.leaseManager.noteAction(lease.leaseId)) {
      return this.fail(
        "rate-limited",
        "Lease action cap reached or lease ended.",
        actionClass,
        request,
      );
    }
    for (let i = 0; i < cost; i++) this.actionTimes.push(now);

    try {
      if (action.action !== "screenshot") {
        await this.deps.adapter.execute(
          inputAction,
          inputPoint,
          this.toInputPoint(toPoint),
          target,
        );
      }
    } catch (error) {
      await Promise.resolve(this.deps.adapter.releaseHeldInput()).catch(
        () => {},
      );
      return this.failInput(error, lease.leaseId, actionClass, request);
    }

    if (
      (action.action === "wait" || action.action === "sequence") &&
      this.deps.leaseManager.activeLease()?.leaseId !== lease.leaseId
    ) {
      return this.fail(
        "stopped-by-user",
        "Computer control ended during this action. Part of the input may have been sent. Take a screenshot to verify state.",
        actionClass,
        request,
      );
    }
    if (action.action !== "screenshot") {
      await new Promise((resolve) =>
        setTimeout(resolve, this.deps.settleMs ?? 0),
      );
      await this.deps.adapter.trackFocus?.().catch(() => undefined);
    }

    let screenshots: CapturedScreen[] = [];
    try {
      screenshots = await this.deps.capture();
      this.remember(screenshots);
    } catch {
      screenshots = [];
    }

    if (
      action.action === "screenshot" &&
      action.displayId &&
      !screenshots.some((s) => s.displayId === action.displayId)
    ) {
      return {
        ...this.fail(
          "invalid-action",
          `There is no display ${action.displayId}. Use a displayId from the attached screenshots.`,
          actionClass,
          request,
        ),
        screenshots,
      };
    }

    const debugDump: ComputerControlDebugDump | undefined =
      lease.debugDumpEnabled
        ? {
            kind: "computer-control-debug-dump",
            runKind,
            leaseId: lease.leaseId,
            parentLeaseId: lease.parentLeaseId,
            createdAt: this.now(),
            entries: [
              {
                action: execAction,
                actionClass,
                point,
                adapter: this.deps.adapter.name,
                geometries: [...this.geometries.values()],
                screenshots: screenshots.map((s) => ({
                  label: s.label,
                  displayId: s.displayId,
                  width: s.width,
                  height: s.height,
                  layoutFingerprint: s.layoutFingerprint,
                })),
              },
            ],
          }
        : undefined;

    let auditWarning: string | undefined;
    try {
      await this.deps.audit({
        computerEvent: "action-executed",
        outcome: unattended ? "auto-approved" : "approved",
        sessionId: lease.sessionId,
        adapter: this.deps.adapter.name,
        argSummary: `action=${action.action} class=${actionClass} runKind=${runKind}`,
      });
    } catch {
      // Input already happened exactly once. Surface the loss through
      // an independent diagnostic and the result; never replay input
      // to retry audit.
      auditWarning =
        "Post-execution audit append failed. The action ran once and was not replayed.";
      try {
        this.deps.onAuditFailure?.(auditWarning);
      } catch {}
    }

    return {
      ok: true,
      message:
        action.action === "screenshot"
          ? "Screenshot captured."
          : "Action executed. Verify the post-action screenshot.",
      actionClass,
      displayId: action.displayId,
      point,
      adapter: this.deps.adapter.name,
      ...(debugDump ? { debugDump } : {}),
      ...(auditWarning ? { auditWarning } : {}),
      screenshots,
    };
  }
}
