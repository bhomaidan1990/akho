// Design adapted from aaif-goose/goose (Apache-2.0) permission modes
// (crates/goose/src/permission/*, docs/guides/managing-tools/goose-permissions.md).
// Clean-room reimplementation in TypeScript; no goose code or branding copied.
//
// Fail-closed rules:
// - A Chat-mode restriction or "disabled" base policy (per-tool setting,
//   workspace trust, MCP pinning downgrade) is never overridden by permissions.
// - A remembered deny rule wins over allow rules and over Autonomous mode.
// - MCP / unknown tools are never auto-approved by Smart or Autonomous mode
//   unless their (pinning-checked) base policy already allows them without
//   permission, i.e. the user explicitly auto-approved that exact pinned
//   definition. Modes never bypass MCP trust/pinning.
// - Autonomous only auto-approves after an explicit opt-in for the current
//   session; without it, it degrades to Smart behaviour.
// - Audit entries carry only a redacted summary, never raw arguments/tokens.

import type { ToolPolicy } from "../terminalSecurity";
import { BuiltInToolNames } from "../builtIn";
import { KNOWN_SECRET_FORMATS } from "../../util/errorReport";

export type PermissionMode = "manual" | "smart" | "autonomous";

export type ToolRisk =
  "read" | "write" | "shell" | "network" | "sensitive" | "unknown";

export interface McpPermissionScope {
  serverId: string;
  toolName: string;
  /** Fingerprint of the exact arguments approved. Raw args never stored. */
  argsFingerprint: string;
  /** Fingerprint of the pinned tool definition approved. */
  definitionFingerprint: string;
}

export interface PermissionRule {
  id: string;
  toolName: string;
  decision: "allow" | "deny";
  /** Shell only: command prefix, or anchored glob when it contains "*". */
  argPattern?: string;
  /**
   * Exact-arguments scope for remembered allows: the same tool with
   * changed arguments asks again. Fingerprint only, never raw args.
   */
  argsFingerprint?: string;
  /** MCP remembered allow scope: exact server, tool, args, definition. */
  mcpScope?: McpPermissionScope;
  createdAt: number;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries
    .map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`)
    .join(",")}}`;
}

function cyrb53(str: string, seed: number): number {
  let h1 = 0xdeadbeef ^ seed;
  let h2 = 0x41c6ce57 ^ seed;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 =
    Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^
    Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 =
    Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^
    Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}

/** Scope fingerprint for exact-args matching. Not a secret store. */
export function argsFingerprint(value: unknown): string {
  const stable = stableStringify(value ?? {});
  return `${cyrb53(stable, 1).toString(16)}-${cyrb53(stable, 2).toString(16)}-${stable.length}`;
}

export type PermissionAuditOutcome =
  "auto-approved" | "approved" | "ask" | "denied";

export interface PermissionAuditEntry {
  timestamp: number;
  toolName: string;
  risk: ToolRisk;
  mode: PermissionMode;
  reason: PermissionReason;
  /** Final outcome. Optional only for pre-3D persisted entries. */
  outcome?: PermissionAuditOutcome;
  /** Redacted, length-capped summary. Never raw args or secrets. */
  argSummary: string;
}

export const PERMISSION_MODES: readonly PermissionMode[] = [
  "manual",
  "smart",
  "autonomous",
];
export const TOOL_RISKS: readonly ToolRisk[] = [
  "read",
  "write",
  "shell",
  "network",
  "sensitive",
  "unknown",
];
export const PERMISSION_AUDIT_OUTCOMES: readonly PermissionAuditOutcome[] = [
  "auto-approved",
  "approved",
  "ask",
  "denied",
];

/**
 * Fail-closed mode sanitization for persisted/untrusted values: a missing
 * value keeps the historical Smart default, but any present-but-invalid
 * value (corrupt/tampered storage) degrades to Manual, never to a more
 * permissive mode.
 */
export function sanitizePermissionMode(value: unknown): PermissionMode {
  if (value === undefined || value === null) {
    return "smart";
  }
  return (PERMISSION_MODES as readonly unknown[]).includes(value)
    ? (value as PermissionMode)
    : "manual";
}

export function outcomeForPolicy(policy: ToolPolicy): PermissionAuditOutcome {
  return policy === "allowedWithoutPermission"
    ? "auto-approved"
    : policy === "disabled"
      ? "denied"
      : "ask";
}

export type PermissionReason =
  | "base-disabled"
  | "remembered-deny"
  | "remembered-allow"
  | "manual-ask"
  | "smart-read-auto"
  | "smart-ask"
  | "explicit-tool-auto"
  | "explicit-tool-ask"
  | "autonomous-auto"
  | "autonomous-not-opted-in"
  | "mcp-pinning-ask"
  | "edit-diff-review"
  | "invalid-mode-ask"
  | "invalid-policy-deny"
  | "plan-mode-deny"
  | "chat-mode-deny"
  | "unknown-tool-deny"
  | "invalid-arguments-deny"
  | "dynamic-policy-ask"
  | "dynamic-policy-deny"
  | "audit-unavailable"
  | "computer-control-ask"
  | "web-search";

export const PERMISSION_REASONS: readonly PermissionReason[] = [
  "base-disabled",
  "remembered-deny",
  "remembered-allow",
  "manual-ask",
  "smart-read-auto",
  "smart-ask",
  "explicit-tool-auto",
  "explicit-tool-ask",
  "autonomous-auto",
  "autonomous-not-opted-in",
  "mcp-pinning-ask",
  "edit-diff-review",
  "invalid-mode-ask",
  "invalid-policy-deny",
  "plan-mode-deny",
  "chat-mode-deny",
  "unknown-tool-deny",
  "invalid-arguments-deny",
  "dynamic-policy-ask",
  "dynamic-policy-deny",
  "audit-unavailable",
  "computer-control-ask",
  "web-search",
];

export interface PermissionDecision {
  policy: ToolPolicy;
  risk: ToolRisk;
  reason: PermissionReason;
  /** True when this decision auto-approves and must be audit-logged. */
  autoApproved: boolean;
}

export interface PermissionInput {
  mode: PermissionMode;
  /** True only after explicit opt-in for the current session. */
  autonomousOptedIn: boolean;
  toolName: string;
  args?: Record<string, unknown>;
  /** Per-tool policy after MCP trust/pinning checks have been applied. */
  basePolicy: ToolPolicy;
  /**
   * The tool's default policy. When basePolicy allows without permission but
   * the default does not, the user explicitly auto-approved this tool in
   * settings; Smart mode respects that explicit choice.
   */
  defaultToolPolicy?: ToolPolicy;
  rules?: PermissionRule[];
  /** Exact-args fingerprint of this call, for args-scoped rules. */
  argsFingerprint?: string;
  /** Resolved MCP identity plus args and definition fingerprints. */
  mcpScope?: McpPermissionScope;
  isMcp?: boolean;
  readonly?: boolean;
}

const READ_TOOLS = new Set<string>([
  BuiltInToolNames.ReadFile,
  BuiltInToolNames.ReadFileRange,
  BuiltInToolNames.ReadCurrentlyOpenFile,
  BuiltInToolNames.GrepSearch,
  BuiltInToolNames.FileGlobSearch,
  BuiltInToolNames.LSTool,
  BuiltInToolNames.ViewDiff,
  BuiltInToolNames.ViewRepoMap,
  BuiltInToolNames.ViewSubdirectory,
  BuiltInToolNames.CodebaseTool,
  BuiltInToolNames.ReadSkill,
  BuiltInToolNames.SearchMcpTools,
  BuiltInToolNames.CreatePlan,
  BuiltInToolNames.UpdatePlan,
  BuiltInToolNames.BrowserListTabs,
  BuiltInToolNames.BrowserReadPage,
  BuiltInToolNames.BrowserReadCursor,
  BuiltInToolNames.BrowserWait,
  BuiltInToolNames.BrowserScroll,
  BuiltInToolNames.BrowserReadConsole,
]);

const WRITE_TOOLS = new Set<string>([
  BuiltInToolNames.EditExistingFile,
  BuiltInToolNames.SingleFindAndReplace,
  BuiltInToolNames.MultiEdit,
  BuiltInToolNames.CreateNewFile,
  BuiltInToolNames.RenameFile,
  BuiltInToolNames.CreateRuleBlock,
  BuiltInToolNames.RequestRule,
  BuiltInToolNames.InstallSkill,
  BuiltInToolNames.BrowserClick,
  BuiltInToolNames.BrowserFill,
  BuiltInToolNames.BrowserSelect,
  BuiltInToolNames.BrowserSetChecked,
  BuiltInToolNames.BrowserPressKey,
  BuiltInToolNames.BrowserActionPlan,
]);

const NETWORK_TOOLS = new Set<string>([
  BuiltInToolNames.SearchWeb,
  BuiltInToolNames.FetchUrlContent,
]);

// Capturing the user's screen or loading a photo sends image contents to
// the selected model (possibly a cloud provider). That is never a silent
// "read": Smart mode must ask, matching these tools' allowedWithPermission
// default, even though they are readonly.
const SENSITIVE_TOOLS = new Set<string>([
  BuiltInToolNames.TakeScreenshot,
  BuiltInToolNames.ReadImage,
  BuiltInToolNames.BrowserSubmitForm,
  BuiltInToolNames.BrowserRunJavaScript,
  // Mouse/keyboard takeover (issue #216) is at least as sensitive as a
  // screenshot, and decidePermission carves it out of every auto-approval
  // path below. The lease and per-action-class policy live in
  // computerControlPolicy.ts.
  BuiltInToolNames.ComputerControl,
]);

export function classifyToolRisk(
  toolName: string,
  opts: { isMcp?: boolean; readonly?: boolean } = {},
): ToolRisk {
  // MCP annotations (readonly hints) are advisory, never a security boundary.
  if (opts.isMcp) {
    return "unknown";
  }
  if (
    toolName === BuiltInToolNames.RunTerminalCommand ||
    toolName === BuiltInToolNames.InteractiveTerminal
  ) {
    return "shell";
  }
  if (NETWORK_TOOLS.has(toolName)) {
    return "network";
  }
  if (SENSITIVE_TOOLS.has(toolName)) {
    return "sensitive";
  }
  if (WRITE_TOOLS.has(toolName)) {
    return "write";
  }
  if (READ_TOOLS.has(toolName)) {
    return "read";
  }
  // Unknown/custom tools: only a readonly declaration from a non-MCP source
  // counts as read; anything else stays unknown and asks in Smart mode.
  return opts.readonly === true ? "read" : "unknown";
}

function shellCommand(args?: Record<string, unknown>): string {
  const command = args?.command;
  return typeof command === "string" ? command.trim() : "";
}

export function matchesArgPattern(pattern: string, command: string): boolean {
  const p = pattern.trim();
  const c = command.trim();
  if (!p || !c) {
    return false;
  }
  if (p.includes("*")) {
    const escaped = p
      .split("*")
      .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join("[^;&|`$<>\\r\\n]*");
    return new RegExp(`^${escaped}$`).test(c);
  }
  // Prefix match on a token boundary: "git status" matches
  // "git status --short" but not "git statusx" or "git stash".
  return (
    c === p ||
    ((c.startsWith(`${p} `) || c.startsWith(`${p}\t`)) &&
      !/[;&|`$<>\r\n]/.test(c.slice(p.length)))
  );
}

function commandSegments(command: string): string[] {
  return [command, ...command.split(/[;&|`()\r\n]|\$\(/)];
}

export function ruleMatches(
  rule: PermissionRule,
  toolName: string,
  args?: Record<string, unknown>,
  scope?: { argsFingerprint?: string; mcpScope?: McpPermissionScope },
): boolean {
  if (!rule || rule.toolName !== toolName) {
    return false;
  }
  if (rule.mcpScope) {
    const current = scope?.mcpScope;
    if (
      !current ||
      current.serverId !== rule.mcpScope.serverId ||
      current.toolName !== rule.mcpScope.toolName ||
      current.argsFingerprint !== rule.mcpScope.argsFingerprint ||
      current.definitionFingerprint !== rule.mcpScope.definitionFingerprint
    ) {
      return false;
    }
  } else if (rule.argsFingerprint) {
    if (scope?.argsFingerprint !== rule.argsFingerprint) {
      return false;
    }
  }
  if (rule.argPattern === undefined || rule.argPattern === "") {
    return true;
  }
  // Argument patterns are only defined for shell commands. A pattern on any
  // other tool never matches (fail closed for allow; validate on creation).
  if (toolName !== BuiltInToolNames.RunTerminalCommand) {
    return false;
  }
  const { argPattern } = rule;
  const command = shellCommand(args);
  if (rule.decision === "deny") {
    return commandSegments(command)
      .flatMap((segment) => [segment, segment.replace(/[$<>]/g, " ")])
      .some((segment) => matchesArgPattern(argPattern, segment));
  }
  return matchesArgPattern(argPattern, command);
}

export function validatePermissionRule(
  rule: Omit<PermissionRule, "id" | "createdAt">,
): string | undefined {
  if (!rule.toolName.trim()) {
    return "Tool name is required";
  }
  // Remembered allow rules must never exist for computer control
  // (issue #216): grants are lease-scoped and class-scoped only.
  if (
    rule.toolName === BuiltInToolNames.ComputerControl &&
    rule.decision === "allow"
  ) {
    return "Computer control cannot have a remembered allow rule";
  }
  if (
    rule.toolName === BuiltInToolNames.InteractiveTerminal &&
    rule.decision === "allow"
  ) {
    return "Interactive terminal cannot have a remembered allow rule";
  }
  if (rule.decision !== "allow" && rule.decision !== "deny") {
    return "Decision must be allow or deny";
  }
  if (
    rule.argPattern &&
    rule.toolName !== BuiltInToolNames.RunTerminalCommand
  ) {
    return "Argument patterns are only supported for run_terminal_command";
  }
  return undefined;
}

const SECRET_PATTERNS: RegExp[] = [
  // Auth schemes first: "Authorization: Bearer/Basic <cred>" must not leave
  // the credential (the generic pattern below would only eat the scheme).
  /\b(bearer|basic)\s+\S+/gi,
  /\b(api[_-]?key|access[_-]?token|auth[_-]?token|token|secret|password|passwd|authorization)\b\s*[:=]?\s*\S+/gi,
  // Known credential formats, even when short or embedded in a URL/flag.
  ...KNOWN_SECRET_FORMATS,
  // Long opaque blobs (hex/base64-ish) are likely keys or hashes.
  /\b[A-Za-z0-9+/=_-]{32,}\b/g,
];

/**
 * Defense-in-depth re-redaction of an already-built summary. The durable
 * audit store applies this to every entry it persists, so a caller bug (or
 * a forged audit/append message) cannot write a secret to disk.
 */
export function redactAuditSummary(summary: string): string {
  let out = String(summary ?? "").replace(/[\u0000-\u001f\u007f]/g, " ");
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, "[redacted]");
  }
  return out.slice(0, 120);
}

export function redactArgSummary(
  toolName: string,
  args?: Record<string, unknown>,
): string {
  if (toolName === BuiltInToolNames.InteractiveTerminal) {
    const action = args?.action;
    const validActions = [
      "start",
      "write",
      "read",
      "resize",
      "interrupt",
      "close",
    ];
    return typeof action === "string" && validActions.includes(action)
      ? "interactive_terminal action=" + action + "; input=[redacted]"
      : "interactive_terminal arguments redacted";
  }
  if (toolName === BuiltInToolNames.RunTerminalCommand) {
    let command = shellCommand(args);
    for (const pattern of SECRET_PATTERNS) {
      command = command.replace(pattern, "[redacted]");
    }
    return redactAuditSummary(command);
  }
  // For other tools, record only argument names, never values (file contents,
  // URLs with query tokens, etc. stay out of the audit log).
  const keys = args ? Object.keys(args).sort() : [];
  return keys.length ? `args: ${keys.join(", ")}`.slice(0, 120) : "";
}

export function decidePermission(input: PermissionInput): PermissionDecision {
  const risk = classifyToolRisk(input.toolName, {
    isMcp: input.isMcp,
    readonly: input.readonly,
  });
  const rules = input.rules ?? [];
  const decide = (
    policy: ToolPolicy,
    reason: PermissionReason,
  ): PermissionDecision => ({
    policy,
    risk,
    reason,
    autoApproved: policy === "allowedWithoutPermission",
  });

  if (
    input.basePolicy !== "disabled" &&
    input.basePolicy !== "allowedWithPermission" &&
    input.basePolicy !== "allowedWithoutPermission"
  ) {
    return decide("disabled", "invalid-policy-deny");
  }
  if (input.basePolicy === "disabled") {
    return decide("disabled", "base-disabled");
  }

  // Computer control carve-out (issue #216): remembered allow, explicit
  // tool auto-approval, Smart, and Autonomous must never auto-approve
  // mouse/keyboard takeover. A remembered deny still wins. Everything
  // else asks, and the lease plus action-class policy decide from there.
  if (input.toolName === BuiltInToolNames.ComputerControl) {
    const computerRules = rules.filter(
      (rule) => rule.toolName === input.toolName,
    );
    if (computerRules.some((rule) => rule.decision === "deny")) {
      return decide("disabled", "remembered-deny");
    }
    return decide("allowedWithPermission", "computer-control-ask");
  }

  const matching = rules.filter((rule) =>
    ruleMatches(rule, input.toolName, input.args, {
      argsFingerprint: input.argsFingerprint,
      mcpScope: input.mcpScope,
    }),
  );
  if (matching.some((rule) => rule.decision === "deny")) {
    return decide("disabled", "remembered-deny");
  }
  // Browser mutations must always pass the Desktop's fresh action approval.
  // Remembered allows and autonomous mode cannot turn a browser mutation into
  // an unattended action; remembered denies still remain a hard denial.
  const alwaysAsk = new Set<string>([
    BuiltInToolNames.InteractiveTerminal,
    BuiltInToolNames.InstallSkill,
    BuiltInToolNames.BrowserClick,
    BuiltInToolNames.BrowserFill,
    BuiltInToolNames.BrowserSelect,
    BuiltInToolNames.BrowserSetChecked,
    BuiltInToolNames.BrowserPressKey,
    BuiltInToolNames.BrowserActionPlan,
    BuiltInToolNames.BrowserSubmitForm,
    BuiltInToolNames.BrowserRunJavaScript,
  ]);
  if (alwaysAsk.has(input.toolName)) {
    return decide("allowedWithPermission", "dynamic-policy-ask");
  }
  if (matching.some((rule) => rule.decision === "allow")) {
    // A remembered allow must not bypass MCP pinning: if the pinned
    // definition check downgraded this tool to ask-first, keep asking.
    // An args-scoped MCP rule carries its own pinned definition
    // fingerprint, already matched above, so it is the pinning check.
    const scopedMcpAllow = matching.some(
      (rule) => rule.decision === "allow" && rule.mcpScope,
    );
    if (
      input.isMcp &&
      input.basePolicy !== "allowedWithoutPermission" &&
      !scopedMcpAllow
    ) {
      return decide("allowedWithPermission", "mcp-pinning-ask");
    }
    return decide("allowedWithoutPermission", "remembered-allow");
  }

  const explicitToolAuto =
    input.basePolicy === "allowedWithoutPermission" &&
    input.defaultToolPolicy !== "allowedWithoutPermission";
  // User explicitly set this tool to ask-first although its default is
  // auto-approve; Smart must not silently override that choice.
  const explicitToolAsk =
    input.basePolicy === "allowedWithPermission" &&
    input.defaultToolPolicy === "allowedWithoutPermission";

  switch (input.mode) {
    case "manual":
      return decide("allowedWithPermission", "manual-ask");
    case "autonomous": {
      if (!input.autonomousOptedIn) {
        // Fail closed: no opt-in for this session, behave like Smart.
        if (explicitToolAsk) {
          return decide("allowedWithPermission", "explicit-tool-ask");
        }
        if (risk === "read") {
          return decide("allowedWithoutPermission", "smart-read-auto");
        }
        if (explicitToolAuto) {
          return decide("allowedWithoutPermission", "explicit-tool-auto");
        }
        return decide("allowedWithPermission", "autonomous-not-opted-in");
      }
      if (input.isMcp || risk === "unknown") {
        // Autonomous never bypasses MCP trust/pinning or unknown-tool asks;
        // only an explicit, pinning-checked auto-approval runs unattended.
        return input.basePolicy === "allowedWithoutPermission"
          ? decide("allowedWithoutPermission", "autonomous-auto")
          : decide("allowedWithPermission", "mcp-pinning-ask");
      }
      return decide("allowedWithoutPermission", "autonomous-auto");
    }
    case "smart": {
      if (explicitToolAsk) {
        return decide("allowedWithPermission", "explicit-tool-ask");
      }
      if (risk === "read") {
        return decide("allowedWithoutPermission", "smart-read-auto");
      }
      if (explicitToolAuto) {
        return decide("allowedWithoutPermission", "explicit-tool-auto");
      }
      return decide("allowedWithPermission", "smart-ask");
    }
    default:
      // Unknown/corrupt mode: fail closed to asking, never Smart.
      return decide("allowedWithPermission", "invalid-mode-ask");
  }
}

export function makeAuditEntry(
  input: PermissionInput,
  decision: PermissionDecision,
  now: number = Date.now(),
): PermissionAuditEntry {
  return {
    timestamp: now,
    toolName: input.toolName,
    risk: decision.risk,
    mode: input.mode,
    reason: decision.reason,
    outcome: outcomeForPolicy(decision.policy),
    argSummary: redactArgSummary(input.toolName, input.args),
  };
}

export const MAX_PERMISSION_AUDIT_ENTRIES = 200;
