import { randomUUID } from "node:crypto";

import {
  BROWSER_CAPABILITY_VERSION,
  BROWSER_PROTOCOL_MINOR_VERSION,
  browserCapabilitySetHash,
  canonicalJson,
  decryptBrowserFrame,
  deriveSharedSecret,
  encodeCanonicalTranscript,
  deriveTrafficKeys,
  encryptBrowserFrame,
  fromBase64,
  generateEphemeralKeyPair,
  generateSigningIdentity,
  importEphemeralPublicKey,
  importSigningPrivateKey,
  importSigningPublicKey,
  publicKeyFingerprint,
  sha256,
  shortAuthenticationString,
  signTranscript,
  toBase64,
  verifyTranscript,
  type EncryptedBrowserFrame,
} from "@continuedev/shared/contracts/browserCrypto";
import {
  browserConsoleSchema,
  browserEvaluationSchema,
  browserFormInspectionSchema,
  browserPageSnapshotSchema,
  browserRequestSchema,
  type BrowserOperation,
  type BrowserRequest,
  type BrowserResult,
} from "@continuedev/shared/contracts/browser";
import type { BrowserAuditAppendInput } from "@continuedev/shared/contracts/audit";

import type { SecretStore } from "../secretStore";
import {
  BrowserBridgeServer,
  type BrowserBridgeClient,
} from "./browserBridge.ts";

const EXTENSION_ID = "pjnnfabgdliijhdadaiaagbagjgehfnf";
const SECRET_REFERENCE_RE = /\$\{\{\s*secrets\.[A-Za-z0-9_./-]+\s*\}\}/i;
const MAX_APPROVAL_DETAILS_LENGTH = 2048;
const MAX_APPROVAL_CODE_LINES = 30;

function displayApprovalValue(value: string): string {
  return JSON.stringify(value)
    .slice(1, -1)
    .replace(
      /[\u200b-\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g,
      (character) =>
        `\\u${character.codePointAt(0)!.toString(16).padStart(4, "0")}`,
    );
}

function displayApprovalCode(line: string): string {
  return line.replace(
    /[^\t\x20-\x7e\p{L}\p{M}\p{N}\p{P}\p{S}]/gu,
    (character) => `\\u{${character.codePointAt(0)!.toString(16)}}`,
  );
}

function createQueue() {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(step: () => Promise<T>): Promise<T> => {
    const run = tail.then(step);
    tail = run.catch(() => undefined);
    return run;
  };
}

const PAIRING_WINDOW_MS = 120_000;
const PAIRING_CONFIRMATION_MS = 60_000;
const PAIRING_ATTEMPT_WINDOW_MS = 10 * 60_000;
const MAX_PAIRING_ATTEMPTS = 3;
const SESSION_TTL_MS = 30 * 60_000;
const RUN_IDLE_MS = 60_000;
const REQUEST_TIMEOUT_MS = 35_000;
const APPROVAL_TIMEOUT_MS = 60_000;
const MAX_SEQUENCE = 0xffffffff;

const PAIRING_PROOF_DOMAIN = "continue-browser-pairing-extension-hello-v1";
const PAIRING_DESKTOP_DOMAIN = "continue-browser-pairing-desktop-sign-v1";
const PAIRING_CONFIRM_DOMAIN = "continue-browser-pairing-extension-sign-v1";
const PAIRING_COMPLETE_DOMAIN = "continue-browser-pairing-desktop-complete-v1";
const SESSION_DESKTOP_DOMAIN = "continue-browser-session-desktop-sign-v1";
const SESSION_EXTENSION_DOMAIN = "continue-browser-session-extension-sign-v1";
const SESSION_COMPLETE_DOMAIN = "continue-browser-session-desktop-complete-v1";
const GRANT_EXTENSION_DOMAIN = "continue-browser-grant-extension-v1";
const GRANT_DESKTOP_DOMAIN = "continue-browser-grant-desktop-v1";
const CONTROL_START_DOMAIN = "continue-browser-control-start-v1";
const CONTROL_STOP_DOMAIN = "continue-browser-control-stop-v1";

type PairingRecord = {
  version: 1;
  installationId: string;
  profileId: string;
  pairingId: string;
  extensionId: string;
  extensionPublicKey: string;
  desktopPublicKey: string;
  pairedAt: number;
};

type PairingPending = {
  pairingId: string;
  profileId: string;
  extensionPublicKey: string;
  extensionNonce: string;
  extensionEphemeralPublicKey: string;
  client: BrowserBridgeClient;
  transcript?: Record<string, unknown>;
  transcriptHash?: string;
  sas?: string;
  expiresAt: number;
  attempts: number;
  codeDialog: AbortController;
};

export type BrowserProjectContext = {
  workspaceId: string;
  engineGeneration: number;
  continueSessionId: string;
  isCurrent: () => boolean;
};

type ApprovalRequest = {
  kind: "mutation" | "plan" | "form-submit";
  origin: string;
  title: string;
  details: string[];
  expiresAt: number;
  signal: AbortSignal;
};

type PairingDetails = {
  sas: string;
  extensionFingerprint: string;
  desktopFingerprint: string;
  profileId: string;
  expiresAt: number;
};

export type BrowserSiteGrant = { profileId: string; origin: string };

export function requiresBrowserActionConfirmation(
  operation: BrowserOperation,
  autonomousOptedIn: boolean,
  requiresExplicitApproval = false,
): boolean {
  return (
    !autonomousOptedIn ||
    requiresExplicitApproval ||
    operation.kind === "submit-form" ||
    operation.kind === "run-javascript"
  );
}

type SubmitFormOperation = Extract<BrowserOperation, { kind: "submit-form" }>;

type ExtensionOperation =
  | BrowserOperation
  | (SubmitFormOperation & { inspectionId: string })
  | (Omit<SubmitFormOperation, "kind"> & { kind: "inspect-form" });

type ExtensionResult = BrowserResult | { ok: true; inspection: unknown };

type BrowserRejection = Extract<BrowserResult, { ok: false }>;

type ElementMetadata = {
  label: string;
  role: string;
  elementType: string;
  highImpact: boolean;
  sensitive: boolean;
  destination?: string;
  createdAt: number;
};

type FormMetadata = {
  method: string;
  actionOrigin: string;
  createdAt: number;
};

type PendingSession = {
  isCurrent: () => boolean;
  client: BrowserBridgeClient;
  baseTranscript: Record<string, unknown>;
  ephemeral: Awaited<ReturnType<typeof generateEphemeralKeyPair>>;
  noncePrefix: Uint8Array;
  resolve: (session: BrowserSession) => void;
  reject: (error: Error) => void;
  timeout: ReturnType<typeof setTimeout>;
};

type BrowserSession = {
  client: BrowserBridgeClient;
  sessionId: string;
  profileId: string;
  pairingId: string;
  workspaceId: string;
  engineGeneration: number;
  continueSessionId: string;
  browserRunId: string;
  epoch: number;
  originGrantRevision: number;
  sendKey: CryptoKey;
  receiveKey: CryptoKey;
  sendNoncePrefix: Uint8Array;
  receiveNoncePrefix: Uint8Array;
  sendSequence: number;
  receiveSequence: number;
  startedAt: number;
  lastUsedAt: number;
  activeRequests: number;
  isCurrent: () => boolean;
  inSendOrder: ReturnType<typeof createQueue>;
  inReceiveOrder: ReturnType<typeof createQueue>;
  pending: Map<
    string,
    {
      resolve: (result: ExtensionResult) => void;
      reject: (error: Error) => void;
      timeout: ReturnType<typeof setTimeout>;
    }
  >;
};

export interface BrowserBrokerOptions {
  installationId: string;
  desktopVersion: string;
  secretStore: SecretStore;
  appendAudit: (
    project: BrowserProjectContext | undefined,
    entry: BrowserAuditAppendInput,
  ) => Promise<void>;
  showPairingCode: (
    details: PairingDetails & { signal: AbortSignal },
  ) => Promise<void>;
  confirmPairing: (details: PairingDetails) => Promise<boolean>;
  confirmAction: (request: ApprovalRequest) => Promise<boolean>;
}

function pairingSecretName(profileId: string): string {
  return `BROWSER_PAIRING_${profileId.replace(/-/g, "").toUpperCase()}`;
}

function grantsSecretName(profileId: string): string {
  return `BROWSER_GRANTS_${profileId.replace(/-/g, "").toUpperCase()}`;
}

function canonicalOrigin(value: unknown): string {
  if (typeof value !== "string" || value.length > 2048) {
    throw new Error("Origin is invalid");
  }
  const url = new URL(value);
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  ) {
    throw new Error("Only a canonical HTTP(S) origin is supported");
  }
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  return `${url.protocol}//${url.hostname.toLowerCase()}:${port}`;
}

function hex(bytes: Uint8Array): string {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function actionType(
  operation: BrowserOperation,
): BrowserAuditAppendInput["actionType"] {
  switch (operation.kind) {
    case "list-tabs":
      return "list-tabs";
    case "read-page":
      return "read-page";
    case "read-cursor":
      return "read-cursor";
    case "wait":
      return "wait";
    case "scroll":
      return "scroll";
    case "click":
      return "click";
    case "fill":
      return "fill";
    case "select":
      return "select";
    case "set-checked":
      return "set-checked";
    case "press-key":
      return "press-key";
    case "action-plan":
      return "action-plan";
    case "submit-form":
      return "submit-form";
    case "read-console":
      return "read-console";
    case "run-javascript":
      return "run-javascript";
  }
}

function denied(
  code: Extract<BrowserResult, { ok: false }>["code"],
  message: string,
): BrowserRejection {
  return { ok: false, code, message };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function safeJson(value: string | undefined): unknown {
  if (!value) return undefined;
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

export class BrowserBroker {
  private readonly bridge: BrowserBridgeServer;
  private desktopPublicKeySpki: string | undefined;
  private desktopPrivateKey: CryptoKey | undefined;
  private pairingWindowExpiresAt = 0;
  private pairAttempts: number[] = [];
  private pendingPairing: PairingPending | undefined;
  private pairings = new Map<string, PairingRecord>();
  private client: BrowserBridgeClient | undefined;
  private activeProfileId: string | undefined;
  private stopped = true;
  private grants = new Map<string, Set<string>>();
  private grantRevisions = new Map<string, number>();
  private openApprovals = new AbortController();
  private readonly inSetupOrder = createQueue();
  private session: BrowserSession | undefined;
  private pendingSession: PendingSession | undefined;
  private readonly knownTabs = new Map<
    string,
    { origin: string; tabId?: number }
  >();
  private readonly elements = new Map<string, ElementMetadata>();
  private readonly forms = new Map<string, FormMetadata>();
  private readonly tabLocks = new Set<string>();
  private readonly cancelledRequests = new Set<string>();
  private readonly activeRequests = new Map<
    string,
    { workspaceId: string; engineGeneration: number; continueSessionId: string }
  >();

  private readonly options: BrowserBrokerOptions;

  constructor(options: BrowserBrokerOptions) {
    this.options = options;
    this.bridge = new BrowserBridgeServer(
      options.installationId,
      options.desktopVersion,
      (message, client) => this.handleBridgeMessage(message, client),
      () => this.handleDisconnect(),
      () => !this.stopped || !!this.pendingPairing,
    );
  }

  get status(): "listening" | "stopped" {
    return this.bridge.status;
  }

  get isStopped(): boolean {
    return this.stopped;
  }

  get siteGrants(): BrowserSiteGrant[] {
    return [...this.grants].flatMap(([profileId, origins]) =>
      [...origins].map((origin) => ({ profileId, origin })),
    );
  }

  private latchStop(): void {
    this.stopped = true;
    this.activeProfileId = undefined;
    this.grants.clear();
    this.openApprovals.abort();
    this.openApprovals = new AbortController();
  }

  private endPairing(): void {
    this.pendingPairing?.codeDialog.abort();
    this.pendingPairing = undefined;
  }

  async start(): Promise<void> {
    this.stopped = true;
    try {
      await this.options.secretStore.set("BROWSER_STOP_LATCH", "true", {
        requirePersistence: true,
      });
    } catch {
      // The bridge may still be discoverable, but no pairing/session can start.
    }
    await this.loadPairings();
    try {
      await this.ensureDesktopIdentity();
    } catch {
      /* Pairing remains unavailable without persistent OS keychain storage. */
    }
    await this.bridge.start();
  }

  async stopAllSessions(): Promise<void> {
    const pairing = this.activeProfileId
      ? this.pairings.get(this.activeProfileId)
      : undefined;
    this.latchStop();
    // Notify the paired extension so its persisted Stop latch is set.
    this.client?.send({ type: "browser:stop" });
    await this.stopSession("user-stop");
    await this.options.secretStore.set("BROWSER_STOP_LATCH", "true", {
      requirePersistence: true,
    });
    if (pairing) {
      await this.auditLifecycle("stop", "stop-latched", {
        pairing,
        outcome: "completed",
        decisionSource: "user",
      });
    }
  }

  async revokeAll(): Promise<void> {
    const errors: unknown[] = [];
    for (const profileId of [...this.pairings.keys()]) {
      try {
        await this.revokeProfile(profileId);
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length) throw errors[0];
  }

  async revokeSiteGrant({
    profileId,
    origin,
  }: BrowserSiteGrant): Promise<void> {
    const pairing = this.pairings.get(profileId);
    if (!pairing || !this.grants.get(profileId)?.delete(origin)) return;
    this.grantRevisions.set(
      profileId,
      (this.grantRevisions.get(profileId) ?? 0) + 1,
    );
    if (this.session?.profileId === profileId) {
      await this.stopSession("origin-grant-revision-changed");
    }
    this.client?.send({
      type: "grant:revoked",
      pairingId: pairing.pairingId,
      installationId: this.options.installationId,
      origin,
    });
    await this.auditLifecycle("revoke", "none", {
      pairing,
      origin,
      outcome: "completed",
      decisionSource: "user",
    });
  }

  async stop(): Promise<void> {
    this.latchStop();
    await this.stopSession("desktop-shutdown");
    await this.bridge.stop();
    this.client = undefined;
    this.endPairing();
    this.pairingWindowExpiresAt = 0;
  }

  /** Pairing is possible only during a visible, user-opened Desktop window. */
  openPairingWindow(): void {
    this.pairingWindowExpiresAt = Date.now() + PAIRING_WINDOW_MS;
    this.endPairing();
  }

  async revokeProfile(profileId: string): Promise<void> {
    const name = pairingSecretName(profileId);
    const record = this.loadPairingRecord(profileId);
    this.options.secretStore.delete(name);
    this.options.secretStore.delete(grantsSecretName(profileId));
    this.pairings.delete(profileId);
    this.grants.delete(profileId);
    this.grantRevisions.delete(profileId);
    const wasActive = this.activeProfileId === profileId;
    if (wasActive) this.latchStop();
    if (this.session?.profileId === profileId) {
      await this.stopSession("pairing-revoked");
    }
    if (record && this.client) {
      this.client.send({
        type: "pair:revoked",
        pairingId: record.pairingId,
        installationId: this.options.installationId,
      });
    }
    try {
      if (wasActive) {
        await this.options.secretStore.set("BROWSER_STOP_LATCH", "true", {
          requirePersistence: true,
        });
      }
    } finally {
      if (record) {
        await this.auditLifecycle("revoke", "none", {
          pairing: record,
          outcome: "completed",
          decisionSource: "user",
        });
      }
    }
  }

  async cancelAgentRequest(
    project: BrowserProjectContext,
    requestId: string,
    continueSessionId: string,
  ): Promise<{ cancelled: boolean }> {
    const active = this.activeRequests.get(requestId);
    if (
      !/^[0-9a-f-]{36}$/i.test(requestId) ||
      !project.isCurrent() ||
      continueSessionId !== project.continueSessionId ||
      !active ||
      active.workspaceId !== project.workspaceId ||
      active.engineGeneration !== project.engineGeneration ||
      active.continueSessionId !== continueSessionId
    ) {
      return { cancelled: false };
    }

    this.cancelledRequests.add(requestId);
    const pairing = this.session
      ? this.pairings.get(this.session.profileId)
      : this.currentPairing();
    this.latchStop();
    this.client?.send({ type: "browser:stop" });
    await this.stopSession("request-cancelled");
    await this.options.secretStore.set("BROWSER_STOP_LATCH", "true", {
      requirePersistence: true,
    });
    if (pairing) {
      await this.auditLifecycle("cancel", "cancelled", {
        pairing,
        outcome: "cancelled",
        decisionSource: "broker",
      });
    }
    return { cancelled: true };
  }

  async handleAgentRequest(
    project: BrowserProjectContext,
    untrustedRequest: unknown,
  ): Promise<BrowserResult> {
    const parsed = browserRequestSchema.safeParse(untrustedRequest);
    if (!parsed.success) {
      await this.auditDeniedRequest(
        project,
        "protocol-invalid",
        undefined,
        "security-reject",
      );
      return denied(
        "invalid-request",
        "Browser request did not match the typed protocol",
      );
    }
    const request = parsed.data;
    if (this.cancelledRequests.delete(request.requestId)) {
      return denied("cancelled", "Browser request was cancelled");
    }
    this.activeRequests.set(request.requestId, {
      workspaceId: project.workspaceId,
      engineGeneration: project.engineGeneration,
      continueSessionId: request.continueSessionId,
    });
    try {
      return await this.handleAgentRequestValidated(project, request);
    } finally {
      this.activeRequests.delete(request.requestId);
      this.cancelledRequests.delete(request.requestId);
    }
  }

  private async handleAgentRequestValidated(
    project: BrowserProjectContext,
    request: BrowserRequest,
  ): Promise<BrowserResult> {
    const client = this.client;
    if (!client) {
      await this.auditDeniedRequest(project, "disconnected", request);
      return denied(
        "disconnected",
        "Chrome is not connected to Continue Desktop",
      );
    }
    if (this.stopped) {
      await this.auditDeniedRequest(project, "stop-latched", request);
      return denied("stopped", "Browser access is stopped");
    }
    if (!project.isCurrent()) {
      await this.auditDeniedRequest(project, "stale-workspace", request);
      return denied(
        "stale-workspace",
        "The workspace engine generation is no longer current",
      );
    }

    const pairing = this.currentPairing();
    if (!pairing) {
      await this.auditDeniedRequest(project, "not-paired", request);
      return denied(
        "not-paired",
        "This Chrome profile is not paired with Desktop",
      );
    }
    let session: BrowserSession | undefined;
    try {
      session = await this.inSetupOrder(() =>
        this.acquireSession(
          project,
          request.continueSessionId,
          pairing,
          client,
        ),
      );
    } catch (error) {
      if (this.cancelledRequests.delete(request.requestId)) {
        return denied("cancelled", "Browser request was cancelled");
      }
      if (this.stopped) {
        return denied("stopped", "Browser access is stopped");
      }
      await this.auditDeniedRequest(project, "session-invalid", request);
      return denied(
        "disconnected",
        error instanceof Error
          ? error.message
          : "Browser session handshake failed",
      );
    }
    if (!session) {
      await this.auditDeniedRequest(project, "busy", request);
      return denied(
        "busy",
        "Another chat is using this Chrome profile; try again after it has been idle for a minute",
      );
    }
    try {
      return await this.runOperation(project, request, pairing, session);
    } finally {
      session.activeRequests -= 1;
      session.lastUsedAt = Date.now();
    }
  }

  private async acquireSession(
    project: BrowserProjectContext,
    continueSessionId: string,
    pairing: PairingRecord,
    client: BrowserBridgeClient,
  ): Promise<BrowserSession | undefined> {
    const current = this.session;
    if (
      current &&
      (current.profileId !== pairing.profileId ||
        current.workspaceId !== project.workspaceId ||
        current.engineGeneration !== project.engineGeneration ||
        current.continueSessionId !== continueSessionId)
    ) {
      const inUse =
        current.activeRequests > 0 ||
        Date.now() - current.lastUsedAt < RUN_IDLE_MS;
      if (inUse && current.isCurrent()) return undefined;
      await this.stopSession("idle-run-replaced");
    }
    const session = await this.ensureSession(
      project,
      continueSessionId,
      pairing,
      client,
    );
    session.activeRequests += 1;
    return session;
  }

  private async runOperation(
    project: BrowserProjectContext,
    request: BrowserRequest,
    pairing: PairingRecord,
    session: BrowserSession,
  ): Promise<BrowserResult> {
    const operation = request.operation;
    const target = this.targetFor(operation);
    if (operation.kind !== "list-tabs") {
      if (!target) {
        await this.audit(
          project,
          pairing,
          session,
          operation,
          undefined,
          "deny",
          "protocol-invalid",
        );
        return denied(
          "stale-target",
          "Tab handle is no longer valid; list the tabs again",
        );
      }
      if (!this.grants.get(pairing.profileId)?.has(target.origin)) {
        await this.audit(
          project,
          pairing,
          session,
          operation,
          target.origin,
          "deny",
          "origin-not-granted",
        );
        return denied(
          "origin-not-granted",
          "The exact origin and effective port has not been granted",
        );
      }
    }

    const classification = this.classifyMutation(operation, target?.origin);
    if (!classification.ok) {
      await this.audit(
        project,
        pairing,
        session,
        operation,
        target?.origin,
        "deny",
        classification.code,
      );
      return denied(classification.code, classification.message);
    }

    let dispatched: ExtensionOperation = operation;
    const auditPlan =
      classification.approval && operation.kind === "action-plan"
        ? {
            planHash: hex(
              await sha256(
                canonicalJson(
                  operation.actions.map((action) =>
                    action.kind === "fill" || action.kind === "select"
                      ? { ...action, value: "<redacted>" }
                      : action,
                  ),
                ),
              ),
            ),
            actionCount: operation.actions.length,
          }
        : classification.approval && operation.kind === "run-javascript"
          ? { planHash: hex(await sha256(operation.code)), actionCount: 1 }
          : {};
    if (
      classification.approval &&
      requiresBrowserActionConfirmation(
        operation,
        request.autonomousOptedIn === true,
        classification.requiresExplicitApproval === true,
      )
    ) {
      await this.audit(
        project,
        pairing,
        session,
        operation,
        target?.origin,
        "request",
        "approval-required",
        auditPlan,
      );
      const approval = { ...classification.approval };
      if (operation.kind === "submit-form") {
        const inspected = await this.inspectForm(
          session,
          operation,
          approval.origin,
        );
        if (!inspected.ok) {
          await this.audit(
            project,
            pairing,
            session,
            operation,
            target?.origin,
            "deny",
            this.reasonForResult(inspected),
          );
          return inspected;
        }
        approval.details = inspected.details;
        dispatched = { ...operation, inspectionId: inspected.inspectionId };
      }
      const approved = await this.confirm(approval);
      if (this.cancelledRequests.delete(request.requestId)) {
        return denied("cancelled", "Browser request was cancelled");
      }
      if (!approved || !project.isCurrent() || this.stopped) {
        await this.audit(
          project,
          pairing,
          session,
          operation,
          target?.origin,
          "deny",
          "approval-denied",
          auditPlan,
        );
        return denied(
          "approval-denied",
          "Desktop did not approve this exact browser action",
        );
      }
    }

    try {
      await this.audit(
        project,
        pairing,
        session,
        operation,
        target?.origin,
        "request",
        "none",
        auditPlan,
      );
    } catch {
      await this.stopSession("audit-failure");
      return denied(
        "audit-failure",
        "Durable browser audit is unavailable; the session has been stopped",
      );
    }

    if (this.cancelledRequests.delete(request.requestId)) {
      return denied("cancelled", "Browser request was cancelled");
    }
    const tabHandle =
      "tabHandle" in operation ? operation.tabHandle : undefined;
    if (tabHandle && this.tabLocks.has(tabHandle)) {
      return denied(
        "busy",
        "This browser tab is already being controlled by another request",
      );
    }
    if (tabHandle) this.tabLocks.add(tabHandle);
    try {
      let result = (await this.sendOperation(
        session,
        request.requestId,
        dispatched,
      )) as BrowserResult;
      if (!project.isCurrent()) {
        await this.stopSession("stale-engine");
        return denied(
          "stale-workspace",
          "The workspace engine changed before the browser result arrived",
        );
      }
      if (!this.isExpectedResult(result, operation, target?.origin)) {
        result = denied(
          "unsupported",
          "The page returned content that does not match the browser protocol",
        );
      }
      if (!result.ok) {
        await this.audit(
          project,
          pairing,
          session,
          operation,
          target?.origin,
          "result",
          this.reasonForResult(result),
          {},
          "failed",
        );
        return result;
      }
      this.captureResultMetadata(result);
      try {
        await this.audit(
          project,
          pairing,
          session,
          operation,
          target?.origin,
          "result",
          "none",
          {},
          "completed",
        );
      } catch {
        await this.stopSession("audit-result-failure");
        return denied(
          "audit-failure",
          "Browser audit failed after the operation; the session has been stopped",
        );
      }
      return result;
    } catch (error) {
      if (this.cancelledRequests.delete(request.requestId)) {
        return denied("cancelled", "Browser request was cancelled");
      }
      try {
        await this.audit(
          project,
          pairing,
          session,
          operation,
          target?.origin,
          "result",
          "unsupported",
          {},
          "failed",
        );
      } catch {
        await this.stopSession("audit-failure");
      }
      return denied(
        "disconnected",
        error instanceof Error ? error.message : "Browser operation failed",
      );
    } finally {
      if (tabHandle) this.tabLocks.delete(tabHandle);
    }
  }

  private isExpectedResult(
    result: BrowserResult,
    operation: BrowserOperation,
    origin: string | undefined,
  ): boolean {
    if (!result.ok) return true;
    if (operation.kind === "read-console") {
      return (
        "console" in result &&
        browserConsoleSchema.safeParse(result.console).success
      );
    }
    if (operation.kind === "run-javascript") {
      return (
        "evaluation" in result &&
        browserEvaluationSchema.safeParse(result.evaluation).success
      );
    }
    return (
      !("page" in result) || this.isExpectedPage(result.page, operation, origin)
    );
  }

  private isExpectedPage(
    page: unknown,
    operation: BrowserOperation,
    origin: string | undefined,
  ): boolean {
    const parsed = browserPageSnapshotSchema.safeParse(page);
    return (
      parsed.success &&
      "tabHandle" in operation &&
      parsed.data.tabHandle === operation.tabHandle &&
      canonicalOrigin(parsed.data.origin) === origin
    );
  }

  private async inspectForm(
    session: BrowserSession,
    operation: SubmitFormOperation,
    origin: string,
  ): Promise<
    { ok: true; inspectionId: string; details: string[] } | BrowserRejection
  > {
    let result: ExtensionResult;
    try {
      result = await this.sendOperation(session, randomUUID(), {
        ...operation,
        kind: "inspect-form",
      });
    } catch (error) {
      return denied(
        this.stopped ? "stopped" : "disconnected",
        error instanceof Error ? error.message : "Form inspection failed",
      );
    }
    if (!result.ok) return result;
    const parsed = browserFormInspectionSchema.safeParse(
      "inspection" in result ? result.inspection : undefined,
    );
    if (!parsed.success) {
      return denied("unsupported", "The form could not be inspected");
    }
    const { inspectionId, method, actionOrigin, fields } = parsed.data;
    if (method !== "post" || canonicalOrigin(actionOrigin) !== origin) {
      return denied(
        "high-impact",
        "Only ordinary same-origin POST form submission is permitted",
      );
    }
    const details = [
      "Method: POST",
      `Sends to: ${origin}`,
      "Values (JSON-escaped):",
      ...fields.map(
        (field) =>
          `${displayApprovalValue(field.label)} (${displayApprovalValue(field.type)}): "${displayApprovalValue(field.value)}"`,
      ),
    ];
    if (details.join("\n").length > MAX_APPROVAL_DETAILS_LENGTH) {
      return denied(
        "unsupported",
        "The form is too large to display for exact approval",
      );
    }
    return { ok: true, inspectionId, details };
  }

  private async confirm(
    request: Omit<ApprovalRequest, "signal" | "expiresAt">,
  ): Promise<boolean> {
    return await this.withTimeout(
      this.options.confirmAction({
        ...request,
        expiresAt: Date.now() + APPROVAL_TIMEOUT_MS,
        signal: this.openApprovals.signal,
      }),
      APPROVAL_TIMEOUT_MS,
      false,
    );
  }

  private async auditDeniedRequest(
    project: BrowserProjectContext,
    reasonCode: BrowserAuditAppendInput["reasonCode"],
    request?: BrowserRequest,
    eventType: BrowserAuditAppendInput["eventType"] = "deny",
  ): Promise<void> {
    try {
      const pairing = this.currentPairing();
      await this.options.appendAudit(project, {
        timestamp: Date.now(),
        eventType,
        installationId: this.options.installationId,
        pairingId: pairing?.pairingId,
        sessionId: this.session?.sessionId,
        workspaceId: project.workspaceId,
        actionType: request ? actionType(request.operation) : undefined,
        decisionSource: "broker",
        outcome: eventType === "security-reject" ? "rejected" : "denied",
        reasonCode,
      });
    } catch (error) {
      await this.stopForAuditFailure();
      throw error;
    }
  }

  private async auditLifecycle(
    eventType: BrowserAuditAppendInput["eventType"],
    reasonCode: BrowserAuditAppendInput["reasonCode"],
    details: {
      pairing?: PairingRecord;
      origin?: string;
      outcome?: BrowserAuditAppendInput["outcome"];
      decisionSource?: BrowserAuditAppendInput["decisionSource"];
    } = {},
  ): Promise<void> {
    try {
      await this.options.appendAudit(undefined, {
        timestamp: Date.now(),
        eventType,
        installationId: this.options.installationId,
        pairingId: details.pairing?.pairingId,
        origin: details.origin,
        decisionSource: details.decisionSource ?? "broker",
        outcome: details.outcome ?? "allowed",
        reasonCode,
      });
    } catch (error) {
      await this.stopForAuditFailure();
      throw error;
    }
  }

  private async withTimeout<T>(
    promise: Promise<T>,
    timeoutMs: number,
    fallback: T,
  ): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<T>((resolve) => {
          timer = setTimeout(() => resolve(fallback), timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async handleBridgeMessage(
    message: Record<string, unknown>,
    client: BrowserBridgeClient,
  ): Promise<void> {
    this.client = client;
    try {
      switch (message.type) {
        case "pair:hello":
          await this.handlePairHello(message, client);
          return;
        case "pair:confirm":
          await this.handlePairConfirm(message, client);
          return;
        case "grant:request":
          await this.handleGrantRequest(message, client);
          return;
        case "browser:start":
          await this.handleStart(message, client);
          return;
        case "browser:stop":
          await this.handleStop(message, client);
          return;
        case "session:finish":
          await this.handleSessionFinish(message, client);
          return;
        case "session:frame":
          await this.handleSessionFrame(
            message as unknown as EncryptedBrowserFrame,
            client,
          );
          return;
        default:
          await this.auditLifecycle("security-reject", "protocol-invalid", {
            pairing: this.currentPairing(),
            outcome: "rejected",
          });
          client.send({
            type: "bridge:error",
            code: "unsupported",
            message: "Unsupported Desktop bridge operation",
          });
      }
    } catch (error) {
      if (!this.stopped) {
        await this.auditLifecycle("security-reject", "protocol-invalid", {
          pairing: this.currentPairing(),
          outcome: "rejected",
        }).catch(() => undefined);
      }
      throw error;
    }
  }

  private async ensureDesktopIdentity(): Promise<void> {
    if (this.desktopPrivateKey && this.desktopPublicKeySpki) return;
    if (!this.options.secretStore.canPersist) {
      throw new Error(
        "OS keychain persistence is required to pair this extension; Linux basic_text is not sufficient",
      );
    }
    const privateName = "BROWSER_DESKTOP_SIGNING_PRIVATE";
    const publicName = "BROWSER_DESKTOP_SIGNING_PUBLIC";
    let privatePkcs8 = this.options.secretStore.get(privateName);
    let publicSpki = this.options.secretStore.get(publicName);
    if (!privatePkcs8 && !publicSpki) {
      const generated = await generateSigningIdentity();
      privatePkcs8 = generated.privateKeyPkcs8;
      publicSpki = generated.publicKeySpki;
      await this.options.secretStore.set(privateName, privatePkcs8, {
        requirePersistence: true,
      });
      await this.options.secretStore.set(publicName, publicSpki, {
        requirePersistence: true,
      });
    }
    if (!privatePkcs8 || !publicSpki) {
      throw new Error("Desktop browser signing identity is incomplete");
    }
    this.desktopPrivateKey = await importSigningPrivateKey(privatePkcs8);
    this.desktopPublicKeySpki = publicSpki;
  }

  private async loadPairings(): Promise<void> {
    this.pairings.clear();
    this.grants.clear();
    for (const name of this.options.secretStore.names()) {
      if (!name.startsWith("BROWSER_PAIRING_")) continue;
      const raw = this.options.secretStore.get(name);
      const record = safeJson(raw) as PairingRecord | undefined;
      if (
        record?.version !== 1 ||
        record.installationId !== this.options.installationId ||
        record.extensionId !== EXTENSION_ID ||
        typeof record.profileId !== "string" ||
        typeof record.pairingId !== "string" ||
        typeof record.extensionPublicKey !== "string" ||
        typeof record.desktopPublicKey !== "string"
      ) {
        continue;
      }
      this.pairings.set(record.profileId, record);
      this.options.secretStore.delete(grantsSecretName(record.profileId));
    }
  }

  private loadPairingRecord(profileId: string): PairingRecord | undefined {
    const cached = this.pairings.get(profileId);
    if (cached) return cached;
    const parsed = safeJson(
      this.options.secretStore.get(pairingSecretName(profileId)),
    ) as PairingRecord | undefined;
    return parsed?.profileId === profileId ? parsed : undefined;
  }

  private currentPairing(): PairingRecord | undefined {
    if (this.activeProfileId) return this.pairings.get(this.activeProfileId);
    if (this.session) return this.pairings.get(this.session.profileId);
    const records = [...this.pairings.values()];
    return records.length === 1 ? records[0] : undefined;
  }

  private async handlePairHello(
    message: Record<string, unknown>,
    client: BrowserBridgeClient,
  ): Promise<void> {
    const now = Date.now();
    this.pairAttempts = this.pairAttempts.filter(
      (at) => now - at < PAIRING_ATTEMPT_WINDOW_MS,
    );
    if (
      now > this.pairingWindowExpiresAt ||
      this.pairAttempts.length >= MAX_PAIRING_ATTEMPTS ||
      this.pendingPairing
    ) {
      await this.auditLifecycle("security-reject", "rate-limited", {
        outcome: "rejected",
      });
      client.send({
        type: "pair:denied",
        reason: "pairing-window-closed-or-rate-limited",
      });
      return;
    }
    this.pairAttempts.push(now);
    try {
      await this.ensureDesktopIdentity();
      const capabilitySetHash = await browserCapabilitySetHash();
      if (
        message.protocolVersion !== 1 ||
        message.protocolMinor !== BROWSER_PROTOCOL_MINOR_VERSION ||
        message.capabilityVersion !== BROWSER_CAPABILITY_VERSION ||
        message.capabilitySetHash !== capabilitySetHash ||
        message.role !== "extension" ||
        message.extensionId !== EXTENSION_ID ||
        message.installationId !== this.options.installationId ||
        typeof message.profileId !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
          message.profileId,
        ) ||
        typeof message.pairingId !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
          message.pairingId,
        ) ||
        typeof message.extensionPublicKey !== "string" ||
        typeof message.extensionNonce !== "string" ||
        typeof message.extensionEphemeralPublicKey !== "string" ||
        typeof message.extensionSignature !== "string"
      ) {
        throw new Error(
          "Pairing hello is malformed or targets a different installation",
        );
      }
      if (fromBase64(message.extensionNonce).length !== 32) {
        throw new Error("Pairing client nonce must be 32 bytes");
      }
      await importEphemeralPublicKey(message.extensionEphemeralPublicKey);
      const extensionPublicKey = await importSigningPublicKey(
        message.extensionPublicKey,
      );
      const proof = {
        protocolVersion: message.protocolVersion,
        protocolMinor: message.protocolMinor,
        capabilityVersion: message.capabilityVersion,
        capabilitySetHash: message.capabilitySetHash,
        role: message.role,
        extensionId: message.extensionId,
        installationId: message.installationId,
        profileId: message.profileId,
        pairingId: message.pairingId,
        extensionPublicKey: message.extensionPublicKey,
        extensionNonce: message.extensionNonce,
        extensionEphemeralPublicKey: message.extensionEphemeralPublicKey,
      };
      if (
        !(await verifyTranscript(
          extensionPublicKey,
          proof,
          message.extensionSignature,
          "continue-browser-pairing-extension-hello-v1",
        ))
      ) {
        throw new Error("Extension pairing signature is invalid");
      }

      await this.auditLifecycle("pair", "none", {
        pairing: {
          version: 1,
          installationId: this.options.installationId,
          profileId: String(message.profileId),
          pairingId: String(message.pairingId),
          extensionId: EXTENSION_ID,
          extensionPublicKey: String(message.extensionPublicKey),
          desktopPublicKey: this.desktopPublicKeySpki!,
          pairedAt: now,
        },
        outcome: "allowed",
        decisionSource: "broker",
      });
      const desktopEphemeral = await generateEphemeralKeyPair();
      const desktopNonce = toBase64(
        globalThis.crypto.getRandomValues(new Uint8Array(32)),
      );
      const extensionFingerprint = await publicKeyFingerprint(
        String(message.extensionPublicKey),
      );
      const desktopFingerprint = await publicKeyFingerprint(
        this.desktopPublicKeySpki!,
      );
      const transcript = {
        protocolVersion: 1,
        protocolMinor: BROWSER_PROTOCOL_MINOR_VERSION,
        capabilityVersion: BROWSER_CAPABILITY_VERSION,
        capabilitySetHash,
        extensionFingerprint,
        desktopFingerprint,
        role: "desktop-pairing",
        extensionId: EXTENSION_ID,
        installationId: this.options.installationId,
        profileId: message.profileId,
        pairingId: message.pairingId,
        extensionPublicKey: message.extensionPublicKey,
        desktopPublicKey: this.desktopPublicKeySpki!,
        extensionNonce: message.extensionNonce,
        desktopNonce,
        extensionEphemeralPublicKey: message.extensionEphemeralPublicKey,
        desktopEphemeralPublicKey: desktopEphemeral.publicKeySpki,
        createdAt: now,
        expiresAt: Math.min(
          this.pairingWindowExpiresAt,
          now + PAIRING_CONFIRMATION_MS,
        ),
      };
      const desktopSignature = await signTranscript(
        this.desktopPrivateKey!,
        transcript,
        "continue-browser-pairing-desktop-sign-v1",
      );
      const sas = await shortAuthenticationString(transcript);
      const transcriptHash = hex(
        await sha256(
          encodeCanonicalTranscript("continue-browser-pairing-v1", transcript),
        ),
      );
      const codeDialog = new AbortController();
      const pending: PairingPending = {
        pairingId: String(message.pairingId),
        profileId: String(message.profileId),
        extensionPublicKey: String(message.extensionPublicKey),
        extensionNonce: String(message.extensionNonce),
        extensionEphemeralPublicKey: String(
          message.extensionEphemeralPublicKey,
        ),
        client,
        transcript,
        transcriptHash,
        sas,
        expiresAt: Number(transcript.expiresAt),
        attempts: 1,
        codeDialog,
      };
      this.pendingPairing = pending;
      client.send({
        type: "pair:challenge",
        installationId: this.options.installationId,
        transcript,
        desktopPublicKey: this.desktopPublicKeySpki,
        desktopSignature,
        transcriptHash,
        sas,
      });
      void this.options
        .showPairingCode({
          sas,
          extensionFingerprint,
          desktopFingerprint,
          profileId: pending.profileId,
          expiresAt: pending.expiresAt,
          signal: codeDialog.signal,
        })
        .catch(() => undefined)
        .then(() => {
          if (codeDialog.signal.aborted) return;
          this.endPairing();
          client.send({
            type: "pair:denied",
            reason: "pairing-cancelled-in-desktop",
          });
        });
    } catch (error) {
      this.endPairing();
      if (!this.stopped) {
        const reasonCode =
          error instanceof Error && /signature/i.test(error.message)
            ? "signature-invalid"
            : "protocol-invalid";
        await this.auditLifecycle("security-reject", reasonCode, {
          outcome: "rejected",
        }).catch(() => undefined);
      }
      client.send({
        type: "pair:denied",
        reason: error instanceof Error ? error.message : "pairing-rejected",
      });
    }
  }

  private async handlePairConfirm(
    message: Record<string, unknown>,
    client: BrowserBridgeClient,
  ): Promise<void> {
    const pending = this.pendingPairing;
    if (
      !pending ||
      pending.client !== client ||
      Date.now() > pending.expiresAt ||
      message.pairingId !== pending.pairingId ||
      message.profileId !== pending.profileId ||
      message.transcriptHash !== pending.transcriptHash ||
      typeof message.confirmationSignature !== "string"
    ) {
      await this.auditLifecycle(
        "security-reject",
        pending && Date.now() > pending.expiresAt
          ? "pairing-timeout"
          : "protocol-invalid",
        { outcome: "rejected" },
      );
      client.send({
        type: "pair:denied",
        reason: "pairing-timeout-or-invalid-confirmation",
      });
      this.endPairing();
      return;
    }
    try {
      const extensionKey = await importSigningPublicKey(
        pending.extensionPublicKey,
      );
      const confirmationTranscript = {
        ...pending.transcript,
        confirmation: "extension-confirmed",
      };
      if (
        !(await verifyTranscript(
          extensionKey,
          confirmationTranscript,
          message.confirmationSignature,
          "continue-browser-pairing-extension-sign-v1",
        ))
      ) {
        throw new Error("Extension confirmation signature is invalid");
      }
      const fingerprint = await publicKeyFingerprint(
        pending.extensionPublicKey,
      );
      const desktopFingerprint = await publicKeyFingerprint(
        this.desktopPublicKeySpki!,
      );
      pending.codeDialog.abort();
      const approved = await this.withTimeout(
        this.options.confirmPairing({
          sas: pending.sas!,
          extensionFingerprint: fingerprint,
          desktopFingerprint,
          profileId: pending.profileId,
          expiresAt: pending.expiresAt,
        }),
        Math.max(1, pending.expiresAt - Date.now()),
        false,
      );
      if (!approved || Date.now() > pending.expiresAt) {
        throw new Error("Desktop user denied or timed out the pairing request");
      }
      const record: PairingRecord = {
        version: 1,
        installationId: this.options.installationId,
        profileId: pending.profileId,
        pairingId: pending.pairingId,
        extensionId: EXTENSION_ID,
        extensionPublicKey: pending.extensionPublicKey,
        desktopPublicKey: this.desktopPublicKeySpki!,
        pairedAt: Date.now(),
      };
      await this.options.secretStore.set(
        pairingSecretName(record.profileId),
        JSON.stringify(record),
        { requirePersistence: true },
      );
      this.pairings.set(record.profileId, record);
      await this.auditLifecycle("pair", "none", {
        pairing: record,
        outcome: "completed",
        decisionSource: "user",
      });
      const completionTranscript = {
        ...pending.transcript,
        confirmation: "pairing-complete",
      };
      const desktopSignature = await signTranscript(
        this.desktopPrivateKey!,
        completionTranscript,
        "continue-browser-pairing-desktop-complete-v1",
      );
      client.send({
        type: "pair:complete",
        pairingId: record.pairingId,
        desktopSignature,
      });
      this.endPairing();
      this.pairingWindowExpiresAt = 0;
    } catch (error) {
      this.endPairing();
      if (!this.stopped) {
        const signatureFailure =
          error instanceof Error && /signature/i.test(error.message);
        await this.auditLifecycle(
          signatureFailure ? "security-reject" : "deny",
          signatureFailure ? "signature-invalid" : "approval-denied",
          { outcome: "rejected" },
        ).catch(() => undefined);
      }
      client.send({
        type: "pair:denied",
        reason: error instanceof Error ? error.message : "pairing-failed",
      });
    }
  }

  private async handleGrantRequest(
    message: Record<string, unknown>,
    client: BrowserBridgeClient,
  ): Promise<void> {
    const grant = message.grant;
    if (!isRecord(grant) || typeof grant.profileId !== "string") {
      await this.auditLifecycle("security-reject", "protocol-invalid", {
        outcome: "rejected",
      });
      client.send({ type: "grant:result", approved: false, origin: "" });
      return;
    }
    const pairing = this.pairings.get(grant.profileId);
    if (
      !pairing ||
      pairing.pairingId !== grant.pairingId ||
      pairing.installationId !== grant.installationId ||
      grant.extensionId !== EXTENSION_ID ||
      typeof message.signature !== "string"
    ) {
      await this.auditLifecycle("security-reject", "not-paired", {
        pairing,
        outcome: "rejected",
      });
      client.send({ type: "grant:result", approved: false, origin: "" });
      return;
    }
    try {
      await this.ensureDesktopIdentity();
      const publicKey = await importSigningPublicKey(
        pairing.extensionPublicKey,
      );
      if (
        !(await verifyTranscript(
          publicKey,
          grant,
          message.signature,
          GRANT_EXTENSION_DOMAIN,
        ))
      ) {
        throw new Error("Origin grant signature is invalid");
      }
      if (
        typeof grant.requestId !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
          grant.requestId,
        ) ||
        !Number.isSafeInteger(grant.createdAt) ||
        Math.abs(Date.now() - Number(grant.createdAt)) > 60_000
      ) {
        throw new Error("Origin grant request is expired or malformed");
      }
      const origin = canonicalOrigin(grant.origin);
      await this.auditLifecycle("request", "approval-required", {
        pairing,
        origin,
        decisionSource: "chrome-permission",
      });
      const isActive = () =>
        !this.stopped && this.activeProfileId === pairing.profileId;
      const confirmed =
        isActive() &&
        (await this.confirm({
          kind: "mutation",
          origin,
          title: "Grant browser access to this site?",
          details: [
            `Origin: ${origin}`,
            "Continue will be able to read tabs, page content and console output on this exact origin and port.",
            "Page content is untrusted. Mutations still require separate Desktop confirmation.",
            "Access ends when browser access is stopped or disconnected.",
          ],
        }));
      const approved = confirmed && isActive();
      await this.auditLifecycle(
        approved ? "grant" : "deny",
        approved ? "none" : "approval-denied",
        {
          pairing,
          origin,
          outcome: approved ? "approved" : "denied",
          decisionSource: "user",
        },
      );
      if (approved) {
        const updated = new Set(this.grants.get(pairing.profileId));
        updated.add(origin);
        this.grants.set(pairing.profileId, updated);
        this.grantRevisions.set(
          pairing.profileId,
          (this.grantRevisions.get(pairing.profileId) ?? 0) + 1,
        );
        if (this.session?.profileId === pairing.profileId) {
          await this.stopSession("origin-grant-revision-changed");
        }
      }
      const result = {
        pairingId: pairing.pairingId,
        profileId: pairing.profileId,
        installationId: this.options.installationId,
        origin,
        requestId: grant.requestId,
        approved,
        createdAt: grant.createdAt,
      };
      const signature = await signTranscript(
        this.desktopPrivateKey!,
        result,
        GRANT_DESKTOP_DOMAIN,
      );
      client.send({ type: "grant:result", ...result, signature });
    } catch (error) {
      if (!this.stopped) {
        const signatureFailure =
          error instanceof Error && /signature/i.test(error.message);
        const protocolFailure =
          error instanceof Error &&
          /malformed|expired|invalid browser origin/i.test(error.message);
        await this.auditLifecycle(
          signatureFailure || protocolFailure ? "security-reject" : "deny",
          signatureFailure
            ? "signature-invalid"
            : protocolFailure
              ? "protocol-invalid"
              : "unsupported",
          { pairing, outcome: "failed" },
        ).catch(() => undefined);
      }
      client.send({ type: "grant:result", approved: false, origin: "" });
    }
  }

  private async handleStart(
    message: Record<string, unknown>,
    client: BrowserBridgeClient,
  ): Promise<void> {
    const pairing =
      typeof message.profileId === "string"
        ? this.pairings.get(message.profileId)
        : undefined;
    if (
      !pairing ||
      pairing.pairingId !== message.pairingId ||
      message.installationId !== this.options.installationId ||
      typeof message.signature !== "string" ||
      typeof message.startId !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
        message.startId,
      )
    ) {
      await this.auditLifecycle("security-reject", "protocol-invalid", {
        pairing,
        outcome: "rejected",
      });
      client.send({ type: "browser:start:result", approved: false });
      return;
    }
    await this.ensureDesktopIdentity();
    const transcript = {
      type: "browser:start",
      installationId: this.options.installationId,
      pairingId: pairing.pairingId,
      profileId: pairing.profileId,
      startId: message.startId,
      createdAt: message.createdAt,
    };
    const publicKey = await importSigningPublicKey(pairing.extensionPublicKey);
    const valid = await verifyTranscript(
      publicKey,
      transcript,
      message.signature,
      CONTROL_START_DOMAIN,
    );
    if (
      !valid ||
      !Number.isSafeInteger(message.createdAt) ||
      Math.abs(Date.now() - Number(message.createdAt)) > 30_000
    ) {
      await this.auditLifecycle(
        "security-reject",
        valid ? "protocol-invalid" : "signature-invalid",
        { pairing, outcome: "rejected" },
      );
      client.send({ type: "browser:start:result", approved: false });
      return;
    }
    if (
      this.activeProfileId &&
      this.activeProfileId !== pairing.profileId &&
      !this.stopped
    ) {
      await this.auditLifecycle("deny", "busy", {
        pairing,
        outcome: "denied",
        decisionSource: "broker",
      });
      client.send({ type: "browser:start:result", approved: false });
      return;
    }
    const lastStartId = await this.options.secretStore.get(
      "BROWSER_LAST_START_ID",
    );
    if (lastStartId === message.startId) {
      await this.auditLifecycle("security-reject", "protocol-invalid", {
        pairing,
        outcome: "rejected",
      });
      client.send({ type: "browser:start:result", approved: false });
      return;
    }
    await this.options.secretStore.set(
      "BROWSER_LAST_START_ID",
      message.startId,
      {
        requirePersistence: true,
      },
    );
    await this.options.secretStore.set("BROWSER_STOP_LATCH", "false", {
      requirePersistence: true,
    });
    this.activeProfileId = pairing.profileId;
    this.stopped = false;
    await this.auditLifecycle("connect", "none", {
      pairing,
      outcome: "allowed",
      decisionSource: "user",
    });
    client.send({
      type: "browser:start:result",
      approved: true,
      startId: message.startId,
    });
  }

  private async handleStop(
    message: Record<string, unknown>,
    client: BrowserBridgeClient,
  ): Promise<void> {
    const pairing =
      typeof message.profileId === "string"
        ? this.pairings.get(message.profileId)
        : undefined;
    if (
      !pairing ||
      pairing.pairingId !== message.pairingId ||
      message.installationId !== this.options.installationId ||
      typeof message.signature !== "string" ||
      typeof message.stopId !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
        message.stopId,
      ) ||
      !Number.isSafeInteger(message.createdAt) ||
      Math.abs(Date.now() - Number(message.createdAt)) > 30_000
    ) {
      await this.auditLifecycle("security-reject", "protocol-invalid", {
        pairing,
        outcome: "rejected",
      });
      return;
    }
    await this.ensureDesktopIdentity();
    const transcript = {
      type: "browser:stop",
      installationId: this.options.installationId,
      pairingId: pairing.pairingId,
      profileId: pairing.profileId,
      stopId: message.stopId,
      createdAt: message.createdAt,
    };
    const publicKey = await importSigningPublicKey(pairing.extensionPublicKey);
    if (
      !(await verifyTranscript(
        publicKey,
        transcript,
        message.signature,
        CONTROL_STOP_DOMAIN,
      ))
    ) {
      await this.auditLifecycle("security-reject", "signature-invalid", {
        pairing,
        outcome: "rejected",
      });
      return;
    }
    this.latchStop();
    await this.stopSession("user-stop");
    await this.options.secretStore.set("BROWSER_STOP_LATCH", "true", {
      requirePersistence: true,
    });
    try {
      await this.auditLifecycle("stop", "stop-latched", {
        pairing,
        outcome: "completed",
        decisionSource: "user",
      });
    } catch {
      // The stop latch and session cancellation take precedence over logging.
    }
    client.send({
      type: "browser:stop:result",
      stopId: message.stopId,
      stopped: true,
    });
  }

  private async ensureSession(
    project: BrowserProjectContext,
    continueSessionId: string,
    pairing: PairingRecord,
    client: BrowserBridgeClient,
  ): Promise<BrowserSession> {
    const grantRevision = this.grantRevisions.get(pairing.profileId) ?? 0;
    if (
      this.session &&
      this.session.client === client &&
      this.session.workspaceId === project.workspaceId &&
      this.session.engineGeneration === project.engineGeneration &&
      this.session.continueSessionId === continueSessionId &&
      this.session.originGrantRevision === grantRevision &&
      Date.now() - this.session.startedAt < SESSION_TTL_MS &&
      this.session.sendSequence < MAX_SEQUENCE &&
      this.session.receiveSequence < MAX_SEQUENCE
    ) {
      return this.session;
    }
    await this.ensureDesktopIdentity();
    if (this.stopped) {
      throw new Error("Browser session was stopped before handshake");
    }
    const previous = this.session;
    if (previous?.pending.size) {
      throw new Error(
        "A browser request is still in flight; rekey/reconnect is postponed",
      );
    }
    const grants = [
      ...(this.grants.get(pairing.profileId) ?? new Set<string>()),
    ].sort();
    const grantsHash = hex(
      await sha256(
        "continue-browser-origin-grants-v1\0" + canonicalJson(grants),
      ),
    );
    const sessionId = randomUUID();
    const browserRunId = previous?.browserRunId ?? randomUUID();
    const epoch = previous ? previous.epoch + 1 : 0;
    const desktopEphemeral = await generateEphemeralKeyPair();
    const desktopNonce = toBase64(
      globalThis.crypto.getRandomValues(new Uint8Array(32)),
    );
    const desktopNoncePrefix = globalThis.crypto.getRandomValues(
      new Uint8Array(4),
    );
    const capabilitySetHash = await browserCapabilitySetHash();
    const extensionFingerprint = await publicKeyFingerprint(
      pairing.extensionPublicKey,
    );
    const desktopFingerprint = await publicKeyFingerprint(
      pairing.desktopPublicKey,
    );
    const baseTranscript = {
      protocolVersion: 1,
      protocolMinor: BROWSER_PROTOCOL_MINOR_VERSION,
      capabilityVersion: BROWSER_CAPABILITY_VERSION,
      capabilitySetHash,
      extensionFingerprint,
      desktopFingerprint,
      initiatorRole: "desktop",
      responderRole: "extension",
      role: "desktop-session",
      installationId: this.options.installationId,
      extensionId: EXTENSION_ID,
      profileId: pairing.profileId,
      pairingId: pairing.pairingId,
      workspaceId: project.workspaceId,
      engineGeneration: project.engineGeneration,
      continueSessionId,
      browserRunId,
      sessionId,
      epoch,
      previousSessionId: previous?.sessionId ?? null,
      rekeyReason: previous ? "session-expiry-or-grant-revision" : "initial",
      originGrantRevision: grantRevision,
      originGrantHash: grantsHash,
      desktopNonce,
      desktopNoncePrefix: toBase64(desktopNoncePrefix),
      desktopEphemeralPublicKey: desktopEphemeral.publicKeySpki,
      createdAt: Date.now(),
      expiresAt: Date.now() + SESSION_TTL_MS,
    };
    const desktopSignature = await signTranscript(
      this.desktopPrivateKey!,
      baseTranscript,
      SESSION_DESKTOP_DOMAIN,
    );
    const wait = new Promise<BrowserSession>((resolve, reject) => {
      const timeout = setTimeout(() => {
        if (this.pendingSession?.baseTranscript.sessionId === sessionId) {
          this.pendingSession = undefined;
        }
        reject(new Error("Browser session handshake timed out"));
      }, 10_000);
      this.pendingSession = {
        isCurrent: project.isCurrent,
        client,
        baseTranscript,
        ephemeral: desktopEphemeral,
        noncePrefix: desktopNoncePrefix,
        resolve,
        reject,
        timeout,
      };
    });
    client.send({
      type: "session:challenge",
      pairingId: pairing.pairingId,
      baseTranscript,
      desktopSignature,
    });
    this.session = undefined;
    return await wait;
  }

  private async handleSessionFinish(
    message: Record<string, unknown>,
    client: BrowserBridgeClient,
  ): Promise<void> {
    const pending = this.pendingSession;
    if (!pending || message.sessionId !== pending.baseTranscript.sessionId) {
      return;
    }
    if (
      pending.client !== client ||
      !isRecord(message.transcript) ||
      typeof message.extensionSignature !== "string"
    ) {
      throw new Error("Unexpected browser session finish");
    }
    const fullTranscript = message.transcript;
    for (const [key, value] of Object.entries(pending.baseTranscript)) {
      if (canonicalJson(fullTranscript[key]) !== canonicalJson(value)) {
        throw new Error(`Session transcript changed its ${key} binding`);
      }
    }
    if (
      typeof fullTranscript.extensionEphemeralPublicKey !== "string" ||
      typeof fullTranscript.extensionNonce !== "string" ||
      typeof fullTranscript.extensionNoncePrefix !== "string" ||
      fromBase64(fullTranscript.extensionNonce).length !== 32 ||
      fromBase64(fullTranscript.extensionNoncePrefix).length !== 4
    ) {
      throw new Error(
        "Extension session transcript is incomplete or has invalid nonce lengths",
      );
    }
    const pairing = this.pairings.get(String(fullTranscript.profileId));
    if (!pairing) throw new Error("Pairing was revoked during session setup");
    const extensionKey = await importSigningPublicKey(
      pairing.extensionPublicKey,
    );
    if (
      !(await verifyTranscript(
        extensionKey,
        fullTranscript,
        message.extensionSignature,
        SESSION_EXTENSION_DOMAIN,
      ))
    ) {
      throw new Error("Extension session signature is invalid");
    }
    const sharedSecret = await deriveSharedSecret(
      pending.ephemeral.privateKey,
      fullTranscript.extensionEphemeralPublicKey,
    );
    const keys = await deriveTrafficKeys(
      sharedSecret,
      fullTranscript,
      "desktop",
    );
    const session: BrowserSession = {
      client,
      sessionId: String(fullTranscript.sessionId),
      profileId: pairing.profileId,
      pairingId: pairing.pairingId,
      workspaceId: String(fullTranscript.workspaceId),
      engineGeneration: Number(fullTranscript.engineGeneration),
      continueSessionId: String(fullTranscript.continueSessionId),
      browserRunId: String(fullTranscript.browserRunId),
      epoch: Number(fullTranscript.epoch),
      originGrantRevision: Number(fullTranscript.originGrantRevision),
      sendKey: keys.sendKey,
      receiveKey: keys.receiveKey,
      sendNoncePrefix: pending.noncePrefix,
      receiveNoncePrefix: fromBase64(fullTranscript.extensionNoncePrefix),
      sendSequence: 0,
      receiveSequence: 0,
      startedAt: Date.now(),
      lastUsedAt: Date.now(),
      activeRequests: 0,
      isCurrent: pending.isCurrent,
      inSendOrder: createQueue(),
      inReceiveOrder: createQueue(),
      pending: new Map(),
    };
    const desktopSignature = await signTranscript(
      this.desktopPrivateKey!,
      fullTranscript,
      SESSION_COMPLETE_DOMAIN,
    );
    if (this.pendingSession !== pending) return;
    client.send({
      type: "session:ready",
      sessionId: session.sessionId,
      desktopSignature,
    });
    this.pendingSession = undefined;
    clearTimeout(pending.timeout);
    this.session = session;
    pending.resolve(session);
  }

  private async handleSessionFrame(
    frame: EncryptedBrowserFrame,
    client: BrowserBridgeClient,
  ): Promise<void> {
    const session = this.session;
    if (
      !session ||
      session.client !== client ||
      frame.sessionId !== session.sessionId
    ) {
      return;
    }
    const message = await session.inReceiveOrder(async () => {
      const decrypted = await decryptBrowserFrame(
        session.receiveKey,
        session.receiveNoncePrefix,
        {
          sessionId: session.sessionId,
          direction: "extension-to-desktop",
          workspaceId: session.workspaceId,
          engineGeneration: session.engineGeneration,
          browserRunId: session.browserRunId,
          epoch: session.epoch,
        },
        session.receiveSequence,
        frame,
      );
      session.receiveSequence += 1;
      return decrypted;
    });
    if (
      message.type !== "browser:result" ||
      typeof message.requestId !== "string"
    ) {
      throw new Error("Unexpected browser result");
    }
    const pending = session.pending.get(message.requestId);
    if (!pending) return;
    session.pending.delete(message.requestId);
    clearTimeout(pending.timeout);
    if (!isRecord(message.result) || typeof message.result.ok !== "boolean") {
      pending.reject(new Error("Browser extension returned an invalid result"));
    } else {
      pending.resolve(message.result as ExtensionResult);
    }
  }

  private async sendOperation(
    session: BrowserSession,
    requestId: string,
    operation: ExtensionOperation,
  ): Promise<ExtensionResult> {
    if (session.pending.has(requestId)) {
      return denied("invalid-request", "Duplicate browser request ID");
    }
    const response = new Promise<ExtensionResult>((resolve, reject) => {
      const timeout = setTimeout(() => {
        session.pending.delete(requestId);
        reject(new Error("Browser request timed out"));
      }, REQUEST_TIMEOUT_MS);
      session.pending.set(requestId, { resolve, reject, timeout });
    });
    response.catch(() => undefined);
    const assertLive = () => {
      if (this.session !== session || this.stopped) {
        throw new Error("Browser request was cancelled before dispatch");
      }
    };
    try {
      await session.inSendOrder(async () => {
        assertLive();
        const frame = await encryptBrowserFrame(
          session.sendKey,
          session.sendNoncePrefix,
          {
            sessionId: session.sessionId,
            direction: "desktop-to-extension",
            workspaceId: session.workspaceId,
            engineGeneration: session.engineGeneration,
            browserRunId: session.browserRunId,
            epoch: session.epoch,
          },
          session.sendSequence,
          { type: "browser:request", requestId, operation },
        );
        session.sendSequence += 1;
        assertLive();
        session.client.send(frame as unknown as Record<string, unknown>);
      });
    } catch (error) {
      clearTimeout(session.pending.get(requestId)?.timeout);
      session.pending.delete(requestId);
      throw error;
    }
    return await response;
  }

  private targetFor(
    operation: BrowserOperation,
  ): { origin: string; tabHandle?: string; tabId?: number } | undefined {
    if (!("tabHandle" in operation)) return undefined;
    const known = this.knownTabs.get(operation.tabHandle);
    if (!known) return undefined;
    return { ...known, tabHandle: operation.tabHandle };
  }

  private classifyMutation(
    operation: BrowserOperation,
    origin?: string,
  ):
    | {
        ok: true;
        approval?: Omit<ApprovalRequest, "signal" | "expiresAt">;
        requiresExplicitApproval?: boolean;
      }
    | {
        ok: false;
        code:
          "high-impact" | "sensitive-field" | "stale-target" | "unsupported";
        message: string;
      } {
    if (
      operation.kind === "list-tabs" ||
      operation.kind === "read-page" ||
      operation.kind === "read-cursor" ||
      operation.kind === "wait" ||
      operation.kind === "scroll" ||
      operation.kind === "read-console"
    ) {
      return { ok: true };
    }
    if (!origin) {
      return {
        ok: false,
        code: "stale-target",
        message: "Tab metadata is stale; read the page again",
      };
    }
    if (operation.kind === "run-javascript") {
      if (SECRET_REFERENCE_RE.test(operation.code)) {
        return {
          ok: false,
          code: "sensitive-field",
          message: "SecretStore references cannot be used in page scripts",
        };
      }
      const lines = operation.code.split(/\r\n|[\n\r\u2028\u2029]/);
      const details = [
        "This script can read and change anything on the page, including passwords, and can act as you on this site.",
        "",
        ...lines.map(
          (line, index) => `${index + 1}: ${displayApprovalCode(line)}`,
        ),
      ];
      if (
        lines.length > MAX_APPROVAL_CODE_LINES ||
        details.join("\n").length > MAX_APPROVAL_DETAILS_LENGTH
      ) {
        return {
          ok: false,
          code: "unsupported",
          message:
            "The script is too long to display for exact approval; send a shorter one",
        };
      }
      return {
        ok: true,
        approval: {
          kind: "mutation",
          origin,
          title: "Run this JavaScript in the page?",
          details,
        },
      };
    }
    if (operation.kind === "submit-form") {
      const meta = this.forms.get(
        operation.tabHandle + ":" + operation.formHandle,
      );
      if (!meta || Date.now() - meta.createdAt > 60_000) {
        return {
          ok: false,
          code: "stale-target",
          message: "Form handle is stale; read the page again",
        };
      }
      if (meta.method !== "post" || meta.actionOrigin !== origin) {
        return {
          ok: false,
          code: "high-impact",
          message:
            "Only ordinary same-origin POST form submission is permitted",
        };
      }
      return {
        ok: true,
        approval: {
          kind: "form-submit",
          origin,
          title: "Submit this browser form?",
          details: [],
        },
      };
    }
    if (operation.kind === "action-plan") {
      if (operation.actions.length < 1 || operation.actions.length > 8) {
        return {
          ok: false,
          code: "unsupported",
          message: "Action plan must contain 1-8 operations",
        };
      }
      const details: string[] = [];
      for (const action of operation.actions) {
        if (
          (action.kind === "fill" || action.kind === "select") &&
          SECRET_REFERENCE_RE.test(action.value)
        ) {
          return {
            ok: false,
            code: "sensitive-field",
            message:
              "SecretStore references cannot be entered into browser fields",
          };
        }
        if ("elementHandle" in action) {
          const meta = this.elements.get(
            operation.tabHandle + ":" + action.elementHandle,
          );
          if (!meta || Date.now() - meta.createdAt > 60_000) {
            return {
              ok: false,
              code: "stale-target",
              message: "An action-plan target is stale",
            };
          }
          if (meta.sensitive)
            return {
              ok: false,
              code: "sensitive-field",
              message: "Action plan includes a sensitive field",
            };
          if (meta.highImpact)
            return {
              ok: false,
              code: "high-impact",
              message: "Action plan includes a high-impact control",
            };
          if (action.kind === "click" && meta.destination === "javascript:") {
            return {
              ok: false,
              code: "unsupported",
              message:
                "JavaScript links cannot be included in browser action plans",
            };
          }
          if (
            action.kind === "click" &&
            meta.destination &&
            meta.destination !== "javascript:" &&
            meta.destination !== origin
          )
            return {
              ok: false,
              code: "unsupported",
              message:
                "Links that leave this site need their own approval; click the link on its own",
            };
          details.push(
            this.describeAction(
              { ...action, tabHandle: operation.tabHandle } as Exclude<
                BrowserOperation,
                {
                  kind:
                    | "list-tabs"
                    | "read-page"
                    | "read-cursor"
                    | "wait"
                    | "scroll"
                    | "submit-form"
                    | "read-console"
                    | "run-javascript"
                    | "action-plan";
                }
              >,
              meta,
              origin,
            ),
          );
        } else {
          details.push(`Press safe key ${action.key}`);
        }
      }
      if (details.join("\n").length > MAX_APPROVAL_DETAILS_LENGTH) {
        return {
          ok: false,
          code: "unsupported",
          message:
            "The action plan is too large to display for exact approval; split it into smaller requests",
        };
      }
      return {
        ok: true,
        approval: {
          kind: "plan",
          origin,
          title: "Approve this exact browser action plan?",
          details,
        },
      };
    }
    if (
      operation.kind === "click" ||
      operation.kind === "fill" ||
      operation.kind === "select" ||
      operation.kind === "set-checked"
    ) {
      if (
        (operation.kind === "fill" || operation.kind === "select") &&
        SECRET_REFERENCE_RE.test(operation.value)
      ) {
        return {
          ok: false,
          code: "sensitive-field",
          message:
            "SecretStore references cannot be entered into browser fields",
        };
      }
      const meta = this.elements.get(
        operation.tabHandle + ":" + operation.elementHandle,
      );
      if (!meta || Date.now() - meta.createdAt > 60_000) {
        return {
          ok: false,
          code: "stale-target",
          message: "Element handle is stale; read the page again",
        };
      }
      if (meta.sensitive)
        return {
          ok: false,
          code: "sensitive-field",
          message: "Sensitive browser fields cannot be read or populated",
        };
      if (meta.highImpact)
        return {
          ok: false,
          code: "high-impact",
          message: "High-impact browser controls are blocked",
        };
      const detail = this.describeAction(operation, meta, origin);
      if (detail.length > MAX_APPROVAL_DETAILS_LENGTH) {
        return {
          ok: false,
          code: "unsupported",
          message:
            "The action value is too large to display for exact approval",
        };
      }
      return {
        ok: true,
        approval: {
          kind: "mutation",
          origin,
          title: "Approve this browser action?",
          details: [detail],
        },
        ...(operation.kind === "click" &&
        meta.destination &&
        (meta.destination === "javascript:" || meta.destination !== origin)
          ? { requiresExplicitApproval: true }
          : {}),
      };
    }
    if (operation.kind === "press-key") {
      return {
        ok: true,
        approval: {
          kind: "mutation",
          origin,
          title: "Approve this browser key press?",
          details: [
            `Press ${operation.key} in the selected tab. Enter is denied if it can submit a form.`,
          ],
        },
        ...(operation.key === "Enter"
          ? { requiresExplicitApproval: true }
          : {}),
      };
    }
    return {
      ok: false,
      code: "unsupported",
      message: "Unsupported browser mutation",
    };
  }

  private describeAction(
    action: Exclude<
      BrowserOperation,
      {
        kind:
          | "list-tabs"
          | "read-page"
          | "read-cursor"
          | "wait"
          | "scroll"
          | "submit-form"
          | "read-console"
          | "run-javascript"
          | "action-plan";
      }
    >,
    meta: ElementMetadata,
    origin?: string,
  ): string {
    const label = displayApprovalValue(meta.label);
    const role = displayApprovalValue(meta.role);
    if (action.kind === "click") {
      const destination = meta.destination
        ? `, which opens ${displayApprovalValue(meta.destination)}${meta.destination === origin ? "" : " (different site)"}`
        : "";
      return `Click ${role} "${label}"${destination}`;
    }
    if (action.kind === "fill")
      return `Fill ${role} "${label}" with the exact value (JSON-escaped): ${displayApprovalValue(action.value)}`;
    if (action.kind === "select")
      return `Select the exact value (JSON-escaped) "${displayApprovalValue(action.value)}" in ${role} "${label}"`;
    if (action.kind === "set-checked")
      return `${action.checked ? "Check" : "Uncheck"} ${role} "${label}"`;
    return `Perform ${action.kind}`;
  }

  private captureResultMetadata(result: BrowserResult): void {
    if ("tabs" in result) {
      for (const tab of result.tabs) {
        try {
          const origin = canonicalOrigin(tab.origin);
          this.knownTabs.set(tab.tabHandle, { origin });
        } catch {
          // Invalid origins are never made eligible for future operations.
        }
      }
    }
    if ("page" in result) {
      const page = result.page;
      const origin = canonicalOrigin(page.origin);
      this.knownTabs.set(page.tabHandle, { origin });
      for (const element of page.elements) {
        this.elements.set(page.tabHandle + ":" + element.elementHandle, {
          label: element.label,
          role: element.role,
          elementType: element.elementType,
          highImpact: element.highImpact,
          sensitive: element.sensitive,
          destination: element.destination?.startsWith("http")
            ? canonicalOrigin(element.destination)
            : element.destination,
          createdAt: Date.now(),
        });
      }
      for (const form of page.forms) {
        this.forms.set(page.tabHandle + ":" + form.formHandle, {
          method: form.method.toLowerCase(),
          actionOrigin: canonicalOrigin(form.actionOrigin),
          createdAt: Date.now(),
        });
      }
    }
  }

  private async audit(
    project: BrowserProjectContext,
    pairing: PairingRecord,
    session: BrowserSession,
    operation: BrowserOperation,
    origin: string | undefined,
    eventType: BrowserAuditAppendInput["eventType"],
    reasonCode: BrowserAuditAppendInput["reasonCode"],
    extra: Pick<BrowserAuditAppendInput, "planHash" | "actionCount"> = {},
    outcome: BrowserAuditAppendInput["outcome"] = eventType === "deny"
      ? "denied"
      : "allowed",
  ): Promise<void> {
    const tabHandle =
      "tabHandle" in operation ? operation.tabHandle : undefined;
    try {
      await this.options.appendAudit(project, {
        timestamp: Date.now(),
        eventType,
        installationId: this.options.installationId,
        pairingId: pairing.pairingId,
        sessionId: session.sessionId,
        workspaceId: project.workspaceId,
        agentRunId: session.browserRunId,
        origin,
        tabId: tabHandle,
        actionType: actionType(operation),
        decisionSource: "broker",
        outcome,
        reasonCode,
        ...extra,
      });
    } catch (error) {
      // A failed durable audit append must stop the session, not merely reject
      // this request: otherwise a later request could retry and proceed.
      await this.stopForAuditFailure();
      throw error;
    }
  }

  private async stopForAuditFailure(): Promise<void> {
    this.latchStop();
    try {
      this.client?.send({ type: "browser:stop" });
    } catch {
      // The session is stopped locally even if the extension is disconnected.
    }
    await this.stopSession("audit-failure");
    try {
      await this.options.secretStore.set("BROWSER_STOP_LATCH", "true", {
        requirePersistence: true,
      });
    } catch {
      // Keep the in-memory stop latch; startup also defaults to stopped.
    }
  }

  private reasonForResult(
    result: Extract<BrowserResult, { ok: false }>,
  ): BrowserAuditAppendInput["reasonCode"] {
    const mapping: Record<string, BrowserAuditAppendInput["reasonCode"]> = {
      "origin-not-granted": "origin-not-granted",
      "restricted-page": "restricted-page",
      "high-impact": "high-impact",
      "sensitive-field": "sensitive-field",
      "approval-required": "approval-required",
      "approval-denied": "approval-denied",
      "approval-expired": "approval-expired",
      stopped: "stop-latched",
      cancelled: "cancelled",
      "audit-failure": "audit-failure",
      unsupported: "unsupported",
      "stale-target": "protocol-invalid",
      disconnected: "session-invalid",
      "invalid-request": "protocol-invalid",
      busy: "stale-run",
      "stale-workspace": "stale-workspace",
    };
    return mapping[result.code] ?? "unsupported";
  }

  private async stopSession(reason: string): Promise<void> {
    const session = this.session;
    this.session = undefined;
    if (session) {
      for (const [requestId, pending] of session.pending) {
        clearTimeout(pending.timeout);
        pending.reject(new Error(`Browser session stopped (${reason})`));
        session.pending.delete(requestId);
      }
    }
    this.tabLocks.clear();
    this.knownTabs.clear();
    this.elements.clear();
    this.forms.clear();
    if (this.pendingSession) {
      clearTimeout(this.pendingSession.timeout);
      this.pendingSession.reject(
        new Error(`Browser session stopped (${reason})`),
      );
      this.pendingSession = undefined;
    }
  }

  private handleDisconnect(): void {
    const pairing = this.activeProfileId
      ? this.pairings.get(this.activeProfileId)
      : undefined;
    this.client = undefined;
    this.endPairing();
    this.latchStop();
    if (pairing) {
      void this.auditLifecycle("disconnect", "session-invalid", {
        pairing,
        outcome: "failed",
      }).catch(() => undefined);
    }
    void this.stopSession("bridge-disconnected");
    void this.options.secretStore
      .set("BROWSER_STOP_LATCH", "true", {
        requirePersistence: true,
      })
      .catch(() => undefined);
  }
}
