import type { OperationEffect } from "@continuedev/shared/tools/operations";
import { redactSecrets } from "@continuedev/shared/util/errorReport";
import {
  closestMcpToolName,
  formatMcpToolNameList,
} from "@continuedev/shared/tools/mcpToolName";
import type {
  McpFailingFieldContext,
  McpFailureSchemaContext,
  McpSchemaFieldContext,
} from "@continuedev/shared/tools/mcpArgumentValidation";

export type {
  McpFailingFieldContext,
  McpFailureSchemaContext,
  McpSchemaFieldContext,
} from "@continuedev/shared/tools/mcpArgumentValidation";

/**
 * Structured classification of MCP tool failures (ErrorLens phase 1).
 *
 * Pure module: no I/O, no MCP SDK types, no new dependency. It turns an
 * opaque MCP failure into a closed error code plus compact recovery
 * guidance for the model, with retry safety and side-effect state made
 * explicit. Ideas adapted from ErrorLens-MCP (MIT), reimplemented here.
 *
 * Classification order is deliberate:
 * 1. Timeout flag and MCP JSON-RPC error codes.
 * 2. Real HTTP status, only when the caller actually knows it. A status
 *    is never scraped from the message text.
 * 3. Narrow text heuristics last. Loose words such as "invalid" or
 *    "required" never classify on their own.
 *
 * The code set is closed: every code below is one this module can emit.
 * There is no confidence number; a made-up score would teach the model
 * false precision.
 */

export const MCP_ERROR_CODES = [
  "SIDE_EFFECT_UNKNOWN",
  "NETWORK_TIMEOUT",
  "RATE_LIMITED",
  "QUOTA_EXCEEDED",
  "AUTH_MISSING",
  "AUTH_EXPIRED",
  "PERMISSION_DENIED",
  "VALIDATION_FAILED",
  "RESOURCE_NOT_FOUND",
  "STATE_CONFLICT",
  "UPSTREAM_ERROR",
  "TOOL_NOT_FOUND",
  "PROTOCOL_ERROR",
  // A dropped text-form tool call that never reached a server.
  // Distinct from PROTOCOL_ERROR (a server or transport protocol
  // failure): the correction is to re-emit the call in the exact
  // format for the current mode, bounded by parse feedback.
  "PARSE_FAILED",
  "MCP_SERVER_UNREACHABLE",
  "DNS_FAILURE",
  "DESTRUCTIVE_ACTION_BLOCKED",
  "UNKNOWN_FAILURE",
] as const;

export type McpErrorCode = (typeof MCP_ERROR_CODES)[number];

export type McpErrorStateImpact =
  "none" | "read-only" | "unknown" | "possibly-applied";

/** Built-in preset identity, derived from the server URL host only.
 * A user-chosen server name never selects preset rules. */
export type McpPresetId = "github" | "exa" | "crawl4ai";

export function presetFromServerUrl(
  url: string | undefined,
): McpPresetId | undefined {
  if (!url) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "https:") return undefined;
  switch (parsed.hostname.replace(/\.$/, "")) {
    case "api.githubcopilot.com":
      return "github";
    case "mcp.exa.ai":
      return "exa";
    case "api.crawl4ai.com":
      return "crawl4ai";
    default:
      return undefined;
  }
}

export interface McpSessionRecoveryCapability {
  /** Tool the server documents for restoring a missing session. */
  toolName: string;
  /** Exact arguments documented for that recovery tool. */
  arguments: Record<string, unknown>;
}

export interface McpToolFailureInput {
  serverId: string;
  toolName: string;
  preset?: McpPresetId;
  /** Guidance label, "MCP" by default, "Tool" for built-in tools. */
  label?: string;
  /** Effect class from classifyOperation; MCP tools are side-effecting
   * unless a caller can prove otherwise. Readonly annotations stay
   * advisory and never downgrade this on their own. */
  effect: OperationEffect;
  /** Original error text, kept by the caller ahead of the guidance. */
  message: string;
  /** JSON-RPC error code from the MCP layer, when the failure threw. */
  mcpErrorCode?: number;
  timedOut?: boolean;
  /** Real HTTP status from the transport, never parsed from text. */
  httpStatus?: number;
  /** Real Retry-After delay from the transport, when known. */
  retryAfterMs?: number;
  /** structuredContent from an isError result, preserved in summary. */
  structuredContent?: unknown;
  /** Same-server tools advertising a readonly hint, advisory only. */
  availableReadTools?: readonly string[];
  /** Explicit opt-in; absent for servers without a known session bootstrap. */
  sessionRecovery?: McpSessionRecoveryCapability;
  /** Schema context for field, pattern and recovery guidance. */
  schemaContext?: McpFailureSchemaContext;
}

export interface McpErrorClassification {
  code: McpErrorCode;
  /** Whether retrying with unchanged arguments is safe. */
  retrySafe: boolean;
  retryAfterMs: number | null;
  maxAttempts: number;
  stateImpact: McpErrorStateImpact;
  sideEffectUnknown: boolean;
  /** Narrow session-state failure (issue 440), not auth expiry. */
  sessionState: boolean;
  userActionRequired: boolean;
  nextSteps: string[];
  doNot: string[];
  stopCondition: string;
  suggestedReadTools: string[];
  /** Redacted, size-capped structuredContent, or null when absent.
   * Present structuredContent is never silently dropped: when it cannot
   * be shown in full, this carries a minimal keys summary instead. */
  structuredContentSummary: string | null;
  /** Compact guidance, a few lines, appended after the original error. */
  guidance: string;
}

// MCP JSON-RPC error codes (SDK ErrorCode values, kept as literals so
// this module stays free of SDK imports).
const MCP_CODE = {
  connectionClosed: -32000,
  requestTimeout: -32001,
  parseError: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internalError: -32603,
} as const;

const STRUCTURED_CONTENT_CAP = 800;

interface Spec {
  code: McpErrorCode;
  sessionState?: boolean;
  retrySafe: boolean;
  retryAfterMs?: number | null;
  maxAttempts: number;
  stateImpact: McpErrorStateImpact;
  sideEffectUnknown?: boolean;
  userActionRequired: boolean;
  nextSteps: string[];
  doNot: string[];
  stopCondition: string;
  suggestReadTools?: boolean;
}

export function classifyMcpToolFailure(
  input: McpToolFailureInput,
): McpErrorClassification {
  const spec = classify(input);
  const suggestedReadTools = spec.suggestReadTools ? pickReadTools(input) : [];
  const structuredContentSummary = summarizeStructuredContent(
    input.structuredContent,
  );
  const classification: McpErrorClassification = {
    code: spec.code,
    retrySafe: spec.retrySafe,
    retryAfterMs: spec.retryAfterMs ?? null,
    maxAttempts: spec.maxAttempts,
    stateImpact: spec.stateImpact,
    sideEffectUnknown: spec.sideEffectUnknown ?? false,
    sessionState: spec.sessionState ?? false,
    userActionRequired: spec.userActionRequired,
    nextSteps: spec.nextSteps,
    doNot: spec.doNot,
    stopCondition: spec.stopCondition,
    suggestedReadTools,
    structuredContentSummary,
    guidance: "",
  };
  classification.guidance = formatGuidance(classification, input.label);
  return classification;
}

function classify(input: McpToolFailureInput): Spec {
  const sideEffecting = input.effect === "side-effecting";
  const message = input.message ?? "";

  // 1. Timeout flag and MCP codes first.
  if (input.timedOut || input.mcpErrorCode === MCP_CODE.requestTimeout) {
    return timeoutSpec(sideEffecting);
  }
  switch (input.mcpErrorCode) {
    case MCP_CODE.invalidParams:
      return validationSpec(input);
    case MCP_CODE.methodNotFound:
      return toolNotFoundSpec(input);
    case MCP_CODE.parseError:
      return parseFailedSpec();
    case MCP_CODE.invalidRequest:
      return protocolSpec();
    case MCP_CODE.connectionClosed:
      return sideEffecting ? sideEffectUnknownSpec() : unreachableSpec();
    case MCP_CODE.internalError:
      return sideEffecting ? sideEffectUnknownSpec() : upstreamSpec();
    default:
      break;
  }

  // 2. Real HTTP status, only when the caller knows it.
  const status = input.httpStatus;
  if (typeof status === "number") {
    const preset = presetSpec(input, message, status);
    if (preset) return preset;
    if (status === 429) return rateLimitedSpec(input, message);
    if (status === 402) return quotaSpec(input.preset);
    if (status === 401) return authSpec(message);
    if (status === 403) {
      // A 403 is not always permission: rate limits also surface as 403.
      return isRateLimitText(message) || retryAfterMs(input, message) !== null
        ? rateLimitedSpec(input, message)
        : permissionSpec();
    }
    if (status === 404) return notFoundSpec();
    if (status === 409) return conflictSpec();
    if (status === 400 || status === 422) return validationSpec(input);
    if (status === 408) return timeoutSpec(sideEffecting);
    if (status >= 500 && status <= 599) {
      return sideEffecting ? sideEffectUnknownSpec() : upstreamSpec();
    }
    return unknownSpec(sideEffecting);
  }

  // 3. Narrow text heuristics last, preset shapes first.
  const preset = presetSpec(input, message, undefined);
  if (preset) return preset;
  if (QUOTA_TEXT.test(message)) return quotaSpec(input.preset);
  if (isRateLimitText(message)) return rateLimitedSpec(input, message);
  if (AUTH_EXPIRED_TEXT.test(message)) return authExpiredSpec();
  if (AUTH_MISSING_TEXT.test(message)) return authMissingSpec();
  if (PERMISSION_TEXT.test(message)) return permissionSpec();
  if (isMcpSessionStateFailure(message)) {
    return sessionStateSpec(input);
  }
  if (parseEnumValidation(message)) return validationSpec(input);
  if (VALIDATION_TEXT.test(message)) return validationSpec(input);
  if (NOT_FOUND_TEXT.test(message)) return notFoundSpec();
  if (CONFLICT_TEXT.test(message)) return conflictSpec();
  if (DESTRUCTIVE_BLOCKED_TEXT.test(message)) return destructiveSpec();
  if (DNS_TEXT.test(message)) return dnsSpec();
  if (UNREACHABLE_TEXT.test(message)) {
    return sideEffecting && CONNECTION_CLOSED_TEXT.test(message)
      ? sideEffectUnknownSpec()
      : unreachableSpec();
  }
  if (TIMEOUT_TEXT.test(message)) return timeoutSpec(sideEffecting);
  return unknownSpec(sideEffecting);
}

const QUOTA_TEXT =
  /\binsufficient credits?\b|\bout of credits?\b|\bquota (?:exceeded|exhausted)\b|\bpayment required\b|\bcredits? exhausted\b/i;
const PRESET_DENIED_TEXT = /\bnot allowed for this MCP preset\b/i;
const RATE_LIMIT_TEXT =
  /\brate limit(?:ed|ing)?\b|\btoo many requests\b|\bsecondary rate limit\b|\babuse detection\b/i;
const AUTH_EXPIRED_TEXT =
  /\b(?:token|credentials?|session) (?:has )?expired\b|\bexpired (?:token|credentials?)\b/i;
const AUTH_MISSING_TEXT =
  /\bunauthorized\b|\bauthentication required\b|\bmissing (?:api key|token|credentials)\b|\bno credentials\b|\binvalid api key\b/i;
const PERMISSION_TEXT =
  /\bpermission denied\b|\bforbidden\b|\binsufficient scope\b|\bnot authorized to\b/i;
const VALIDATION_TEXT =
  /\bvalidation (?:failed|error)\b|\binvalid arguments?\b|\bmissing required (?:field|argument|parameter)\b|\bschema validation\b|\bdoes not match (?:the )?(?:tool'?s )?(?:output )?schema\b|\bargument \S+ (?:is required|must be)\b|\bnot valid JSON\b|\bwas not run\b|`[^`]+` argument is required\b|\bmust not be empty\b|\bnot a supported image\b|\bis not a PDF\b/i;
const SESSION_STATE_TEXT =
  /\bno active session\b|\bsession not found\b|\bcall start_session first\b/i;
const AUTH_SESSION_TEXT =
  /\b(?:sign in|log in|login|unauthorized|authentication|credentials?|token)\b/i;

/**
 * Narrow session-state detection (issue 440). Auth session errors
 * must never trigger MCP session recovery: an expired login session
 * is classified as auth before this text is reached, and any message
 * that also speaks of sign-in, credentials, or tokens is excluded
 * here as a second guard.
 */
export function isMcpSessionStateFailure(message: string): boolean {
  return SESSION_STATE_TEXT.test(message) && !AUTH_SESSION_TEXT.test(message);
}

const NOT_FOUND_TEXT =
  /\bresource not found\b|\bnot found\b|\bdoes not exist\b|\bno such (?:file|resource|record|item)\b/i;
const CONFLICT_TEXT =
  /\bstate conflict\b|\bversion conflict\b|\bstale version\b|\balready exists\b/i;
const DESTRUCTIVE_BLOCKED_TEXT =
  /\bblocked by policy\b|\bdestructive (?:action|operation) blocked\b|\boperation blocked\b/i;
const DNS_TEXT =
  /\benotfound\b|\bgetaddrinfo\b|\bdns (?:lookup )?(?:failed|error)\b/i;
const CONNECTION_CLOSED_TEXT = /\bconnection closed\b|\btransport closed\b/i;
const UNREACHABLE_TEXT =
  /\beconnrefused\b|\bconnection refused\b|\bserver unreachable\b|\bfailed to connect\b|\bconnection closed\b|\btransport closed\b/i;
const TIMEOUT_TEXT = /\btimed out\b|\btimeout\b|\betimedout\b/i;

function isRateLimitText(message: string): boolean {
  return RATE_LIMIT_TEXT.test(message);
}

/** Retry-After from the caller, else an explicit mention in the text:
 * "Retry-After: 12", "retry after 12 seconds", "retry in 500ms". */
function retryAfterMs(
  input: McpToolFailureInput,
  message: string,
): number | null {
  if (typeof input.retryAfterMs === "number" && input.retryAfterMs >= 0) {
    return Math.round(input.retryAfterMs);
  }
  const match =
    /\bretry[- ]after[:\s]+(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|seconds?)?\b/i.exec(
      message,
    ) ??
    /\bretry in (\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|seconds?)\b/i.exec(
      message,
    );
  if (!match) return null;
  const value = Number(match[1]);
  const unit = (match[2] ?? "s").toLowerCase();
  return Math.round(unit.startsWith("m") ? value : value * 1000);
}

function sideEffectUnknownSpec(): Spec {
  return {
    code: "SIDE_EFFECT_UNKNOWN",
    retrySafe: false,
    maxAttempts: 0,
    stateImpact: "possibly-applied",
    sideEffectUnknown: true,
    userActionRequired: false,
    nextSteps: [
      "Query current state with a read-only tool before any retry.",
      "Retry only if the state check proves the change did not happen.",
    ],
    doNot: [
      "Do not retry blindly, state may already be changed, verify with a read-only tool first.",
      "Do not change the arguments to force success.",
    ],
    stopCondition: "Stop until current state is checked with a read-only tool.",
    suggestReadTools: true,
  };
}

function timeoutSpec(sideEffecting: boolean): Spec {
  if (sideEffecting) return sideEffectUnknownSpec();
  return {
    code: "NETWORK_TIMEOUT",
    retrySafe: true,
    retryAfterMs: 1000,
    maxAttempts: 2,
    stateImpact: "read-only",
    userActionRequired: false,
    nextSteps: ["Retry the read once with the same arguments."],
    doNot: ["Do not change the query for the retry."],
    stopCondition: "Stop after 2 failed retry attempts and report it.",
  };
}

/**
 * Hardcoded preset failure shapes (issue #400). Only concrete, observed
 * shapes with preset-specific guidance; generic rules handle the rest.
 * No user rule files and no user regex.
 */
function presetSpec(
  input: McpToolFailureInput,
  message: string,
  status: number | undefined,
): Spec | null {
  switch (input.preset) {
    case "github":
      if (
        (status === 403 || status === undefined) &&
        (isRateLimitText(message) || retryAfterMs(input, message) !== null)
      ) {
        const spec = rateLimitedSpec(input, message);
        spec.nextSteps = [
          "GitHub rate limit: wait for the limit to reset, then retry once with the same arguments.",
        ];
        return spec;
      }
      if (status === 401 || AUTH_MISSING_TEXT.test(message)) {
        const spec = authSpec(message);
        spec.nextSteps = [
          "Ask the user to replace the GitHub token in this server Authorization header with a read-only token; saving stores it in the system keychain.",
        ];
        return spec;
      }
      return null;
    case "exa":
      if (status === 429 || isRateLimitText(message)) {
        const spec = rateLimitedSpec(input, message);
        spec.nextSteps = [
          "Exa keyless limit reached: wait before retrying, or ask the user to add an Exa API key.",
        ];
        return spec;
      }
      if (status === 403) {
        return {
          code: "PERMISSION_DENIED",
          retrySafe: false,
          maxAttempts: 0,
          stateImpact: "none",
          userActionRequired: true,
          nextSteps: [
            "Exa refused this connection, which happens on proxied or non-direct connections without a key. Ask the user to add an Exa API key or use another search provider.",
          ],
          doNot: ["Do not retry in a tight loop."],
          stopCondition:
            "Stop until the user adds a key or chooses another provider.",
        };
      }
      return null;
    case "crawl4ai":
      if (PRESET_DENIED_TEXT.test(message)) {
        return {
          code: "PERMISSION_DENIED",
          retrySafe: false,
          maxAttempts: 0,
          stateImpact: "none",
          userActionRequired: false,
          nextSteps: [
            "This preset exposes search only. Use the allowed search tool instead of catalog, batch, jobs, watch, or account tools.",
          ],
          doNot: ["Do not retry the denied tool."],
          stopCondition: "Stop using denied tools on this preset.",
        };
      }
      if (status === 402 || QUOTA_TEXT.test(message)) {
        return quotaSpec("crawl4ai");
      }
      if (status === 401 || AUTH_MISSING_TEXT.test(message)) {
        const spec = authSpec(message);
        spec.nextSteps = [
          "Ask the user to save the Crawl4AI key under Settings, Web search, Web page reader, then retry.",
        ];
        return spec;
      }
      return null;
    default:
      return null;
  }
}

function quotaSpec(preset: McpPresetId | undefined): Spec {
  return {
    code: "QUOTA_EXCEEDED",
    retrySafe: false,
    maxAttempts: 0,
    stateImpact: "none",
    userActionRequired: true,
    nextSteps: [
      preset === "crawl4ai"
        ? "Crawl4AI credits are exhausted. Ask the user to check the account balance or save a key with credits under Settings, Web search, Web page reader."
        : "Ask the user to check the account quota or billing for this server.",
    ],
    doNot: ["Do not retry until quota is restored."],
    stopCondition: "Stop until the user restores quota.",
  };
}

function rateLimitedSpec(input: McpToolFailureInput, message: string): Spec {
  const after = retryAfterMs(input, message);
  return {
    code: "RATE_LIMITED",
    retrySafe: true,
    retryAfterMs: after,
    maxAttempts: 2,
    stateImpact: "none",
    userActionRequired: false,
    nextSteps: [
      after !== null
        ? `Wait at least ${Math.ceil(after / 1000)}s, then retry once with the same arguments.`
        : "Wait before retrying once with the same arguments.",
    ],
    doNot: ["Do not retry in a tight loop."],
    stopCondition: "Stop after 2 failed retry attempts and tell the user.",
  };
}

function authSpec(message: string): Spec {
  return AUTH_EXPIRED_TEXT.test(message)
    ? authExpiredSpec()
    : authMissingSpec();
}

function authMissingSpec(): Spec {
  return {
    code: "AUTH_MISSING",
    retrySafe: false,
    maxAttempts: 0,
    stateImpact: "none",
    userActionRequired: true,
    nextSteps: ["Ask the user to provide or fix credentials for this server."],
    doNot: ["Do not retry with unchanged credentials."],
    stopCondition: "Stop until the user fixes credentials or grants access.",
  };
}

function authExpiredSpec(): Spec {
  return {
    code: "AUTH_EXPIRED",
    retrySafe: false,
    maxAttempts: 0,
    stateImpact: "none",
    userActionRequired: true,
    nextSteps: ["Ask the user to refresh credentials for this server."],
    doNot: ["Do not retry with the expired credentials."],
    stopCondition: "Stop until the user refreshes credentials.",
  };
}

function permissionSpec(): Spec {
  return {
    code: "PERMISSION_DENIED",
    retrySafe: false,
    maxAttempts: 0,
    stateImpact: "none",
    userActionRequired: true,
    nextSteps: [
      "Ask the user for permission, or choose a narrower authorized operation.",
    ],
    doNot: ["Do not bypass the permission boundary."],
    stopCondition: "Stop until permission is granted or scope is narrowed.",
  };
}

const MAX_GUIDANCE_FIELDS = 4;
const MAX_PATTERN_GUIDANCE_CHARS = 80;
const MAX_DESCRIPTION_GUIDANCE_CHARS = 100;

function cappedSchemaText(text: string | undefined, cap: number): string {
  if (!text) return "";
  const clean = redactSecrets(text.replace(/\s+/g, " ").trim());
  return clean.length > cap ? `${clean.slice(0, cap)}...` : clean;
}

function fieldStep(
  field: McpSchemaFieldContext | undefined,
  failing: McpFailingFieldContext,
  context: McpFailureSchemaContext,
): string {
  const name = failing.name;
  if (failing.kind === "unknown" || !field) {
    const allowed = (context.fields ?? []).map((f) => f.name);
    const list = allowed.length
      ? ` Allowed fields: ${allowed.slice(0, 12).join(", ")}${allowed.length > 12 ? ` (first 12 of ${allowed.length})` : ""}.`
      : "";
    return `Omit field "${name}": it is not listed in the tool schema.${list}`;
  }
  const description = cappedSchemaText(
    field.description,
    MAX_DESCRIPTION_GUIDANCE_CHARS,
  );
  const detail = description ? `: ${description}` : "";
  if (failing.kind === "missing") {
    return `Provide required field "${name}"${field.type ? ` (${field.type})` : ""}${detail}. Generate the full value, then retry once.`;
  }
  const pattern = cappedSchemaText(field.pattern, MAX_PATTERN_GUIDANCE_CHARS);
  const enumText = field.enumValues?.length
    ? ` Allowed values: ${field.enumValues.slice(0, 8).join("|")}.`
    : "";
  const shape = pattern
    ? ` must match pattern /${pattern}/`
    : field.type
      ? ` must be ${field.type}`
      : " is invalid";
  if (!field.required) {
    return `Field "${name}"${shape}${detail}.${enumText} It is optional: omit "${name}" instead of inventing a value, or pass a value that matches exactly.`;
  }
  return `Correct required field "${name}": it${shape}${detail}.${enumText} Generate a value that matches exactly, then retry once.`;
}

interface EnumValidationFailure {
  field: string;
  allowedValues: string[];
}

/**
 * Narrow server-side enum validation shapes, for example:
 * "Unknown mode 'vi'. Use one of: viewport, camera, angles, frames" or
 * "Invalid format 'yaml': must be one of json, xml, csv."
 * The server rejected the argument before executing, so nothing ran
 * and a corrected retry with a listed value is the recovery. Requires
 * a quoted rejected value and at least two listed values, so loose
 * prose about unknown things never classifies as validation.
 */
function parseEnumValidation(
  message: string,
): EnumValidationFailure | undefined {
  const match =
    /\b(?:unknown|invalid|unsupported)\s+["'`]?([A-Za-z_][\w.-]{0,63})["'`]?\s*(?:value\s*)?[:=]?\s*['"][^'"]{0,80}['"]\s*[.:;]?\s*(?:use one of|must be one of|allowed values(?: are)?|valid values(?: are)?|expected one of)\s*:?\s*([^\n]+)/i.exec(
      message.slice(0, 2000),
    );
  if (!match) return undefined;
  const allowedValues = match[2]
    .replace(/\.+\s*$/, "")
    .split(/\s*,\s*|\s+or\s+|\s*\|\s*/)
    .map((value) => value.trim().replace(/^["'`]|["'`]$/g, ""))
    .filter(
      (value) =>
        value.length > 0 &&
        value.length <= 40 &&
        /^[A-Za-z0-9][\w .:/-]*$/.test(value) &&
        redactSecrets(value) === value,
    )
    .slice(0, 12);
  if (allowedValues.length < 2) return undefined;
  return { field: match[1], allowedValues };
}

function validationSpec(input: McpToolFailureInput): Spec {
  const context = input.schemaContext;
  const fields = context?.fields ?? [];
  const failing = (context?.failingFields ?? []).slice(0, MAX_GUIDANCE_FIELDS);
  const enumFailure = parseEnumValidation(input.message ?? "");
  let nextSteps: string[];
  if (failing.length > 0) {
    const byName = new Map(fields.map((field) => [field.name, field]));
    const totalFailing = context?.failingFields?.length ?? 0;
    nextSteps = [
      `Correct the arguments: ${failing
        .map((item) => fieldStep(byName.get(item.name), item, context!))
        .join(
          " ",
        )}${totalFailing > failing.length ? ` Plus ${totalFailing - failing.length} more failing fields.` : ""}`,
    ];
  } else if (fields.length > 0) {
    const required = fields.filter((field) => field.required);
    const optional = fields.filter((field) => !field.required);
    const requiredText = required.length
      ? `Retry with all required fields: ${required
          .slice(0, MAX_GUIDANCE_FIELDS)
          .map((field) => {
            const description = cappedSchemaText(
              field.description,
              MAX_DESCRIPTION_GUIDANCE_CHARS,
            );
            return description ? `${field.name} (${description})` : field.name;
          })
          .join("; ")}.`
      : "Retry with corrected arguments.";
    const optionalText = optional.length
      ? ` Omit optional fields you cannot fill exactly instead of inventing values: ${optional
          .slice(0, MAX_GUIDANCE_FIELDS)
          .map((field) => field.name)
          .join(", ")}.`
      : "";
    nextSteps = [`Correct the arguments. ${requiredText}${optionalText}`];
  } else {
    nextSteps = ["Correct the arguments, then retry with the fixed input."];
  }
  if (enumFailure) {
    const schemaField = fields.find(
      (field) => field.name === enumFailure.field,
    );
    const omit =
      schemaField && !schemaField.required
        ? `, or omit "${enumFailure.field}"`
        : "";
    nextSteps = [
      `Nothing was executed. Correct field "${enumFailure.field}": pick exactly one listed value: ${enumFailure.allowedValues.join(", ")}${omit}, then make a corrected retry with that value. No read-only state verification is needed for this validation failure.`,
      ...nextSteps.filter(
        (step) => !step.startsWith("Correct the arguments, then retry"),
      ),
    ];
  }
  return {
    code: "VALIDATION_FAILED",
    retrySafe: false,
    maxAttempts: 0,
    stateImpact: "none",
    userActionRequired: false,
    nextSteps,
    doNot: [
      "Do not retry the same invalid arguments.",
      ...(fields.some((field) => !field.required)
        ? ["Do not invent values for optional fields; omit them instead."]
        : []),
    ],
    stopCondition: enumFailure
      ? "Stop only if the corrected retry repeats the same failure or the loop budget stops it."
      : "Stop retrying unchanged input; fix the arguments first.",
  };
}

function requiredFieldSuffix(input: McpToolFailureInput): string {
  const required = (input.schemaContext?.fields ?? [])
    .filter((field) => field.required)
    .map((field) => field.name)
    .slice(0, MAX_GUIDANCE_FIELDS);
  return required.length ? ` (${required.join(", ")})` : "";
}

function sessionIdGuidance(input: McpToolFailureInput): string {
  const fields = input.schemaContext?.fields;
  if (!fields) {
    return "Do not invent or pass a session_id unless the tool schema lists it.";
  }
  return fields.some((field) => field.name === "session_id")
    ? "Only pass session_id if the recovery call returned one; do not invent it."
    : `Do not pass session_id to ${input.toolName}, its schema does not list it.`;
}

function sessionStateSpec(input: McpToolFailureInput): Spec {
  const recovery = input.sessionRecovery;
  // Declared argument values never enter guidance (issue 440).
  const recoveryArguments =
    recovery && Object.keys(recovery.arguments).length === 0
      ? "empty arguments {}"
      : "its declared arguments";
  return {
    // Closest existing closed code: the session resource the call needs
    // does not exist on the server. The failed call changed nothing.
    code: "RESOURCE_NOT_FOUND",
    sessionState: true,
    retrySafe: false,
    maxAttempts: 1,
    stateImpact: "none",
    userActionRequired: false,
    nextSteps: [
      recovery
        ? `Call ${recovery.toolName} once with ${recoveryArguments}, then retry ${input.toolName} once with all required arguments${requiredFieldSuffix(input)}.`
        : "Inspect this server's discovered tools and documentation for a supported session or initialization recovery operation. Use only its documented arguments; do not assume start_session exists or call an arbitrary tool with empty arguments. Retry the original tool once only after recovery succeeds.",
    ],
    doNot: [
      "Do not retry unchanged.",
      ...(recovery
        ? []
        : [
            "Do not assume a tool named start_session exists or call an arbitrary tool with empty arguments.",
          ]),
      sessionIdGuidance(input),
    ],
    stopCondition:
      "Stop after one documented recovery sequence; if it still fails, report it.",
  };
}

function notFoundSpec(): Spec {
  return {
    code: "RESOURCE_NOT_FOUND",
    retrySafe: false,
    maxAttempts: 0,
    stateImpact: "none",
    userActionRequired: false,
    nextSteps: ["Search or list resources to confirm the target exists."],
    doNot: ["Do not repeat the same missing-target call."],
    stopCondition:
      "Stop retrying the same target until a search confirms it exists.",
    suggestReadTools: true,
  };
}

function conflictSpec(): Spec {
  return {
    code: "STATE_CONFLICT",
    retrySafe: false,
    maxAttempts: 0,
    stateImpact: "unknown",
    userActionRequired: false,
    nextSteps: ["Refresh the resource state or version before retrying."],
    doNot: ["Do not overwrite state without checking the latest version."],
    stopCondition: "Stop until the current state has been refreshed.",
    suggestReadTools: true,
  };
}

function upstreamSpec(): Spec {
  return {
    code: "UPSTREAM_ERROR",
    retrySafe: true,
    retryAfterMs: 1000,
    maxAttempts: 2,
    stateImpact: "none",
    userActionRequired: false,
    nextSteps: ["Retry once after a short wait with the same arguments."],
    doNot: ["Do not retry in a tight loop."],
    stopCondition: "Stop after 2 failed retry attempts and report it.",
  };
}

function toolNotFoundSpec(input: McpToolFailureInput): Spec {
  const available = input.schemaContext?.availableTools ?? [];
  const closest = closestMcpToolName(input.toolName, available);
  const list = formatMcpToolNameList(available);
  const nextSteps = list
    ? [
        `Use an exact configured tool name.${closest ? ` Closest exact name: ${closest}.` : ""} Configured tools: ${list}. Run search_mcp_tools to discover available MCP tools if needed.`,
      ]
    : ["Search the server tools again and use a current tool name."];
  return {
    code: "TOOL_NOT_FOUND",
    retrySafe: false,
    maxAttempts: 0,
    stateImpact: "none",
    userActionRequired: false,
    nextSteps,
    doNot: ["Do not invent a replacement tool name."],
    stopCondition: "Stop until tool discovery returns a valid tool.",
  };
}

function parseFailedSpec(): Spec {
  return {
    code: "PARSE_FAILED",
    retrySafe: true,
    maxAttempts: 2,
    stateImpact: "none",
    userActionRequired: false,
    nextSteps: [
      "Re-emit the tool call in the exact format for the current mode, with every argument closed.",
    ],
    doNot: [
      "Do not repeat the same malformed text form.",
      "Do not invent a replacement tool name.",
    ],
    stopCondition:
      "Stop after the bounded correction feedback is exhausted and report it.",
  };
}

function protocolSpec(): Spec {
  return {
    code: "PROTOCOL_ERROR",
    retrySafe: false,
    maxAttempts: 0,
    stateImpact: "unknown",
    userActionRequired: true,
    nextSteps: [
      "Tell the user the server returned a protocol error and check its configuration.",
    ],
    doNot: ["Do not retry the same malformed exchange."],
    stopCondition: "Stop until the server configuration is checked.",
  };
}

function unreachableSpec(): Spec {
  return {
    code: "MCP_SERVER_UNREACHABLE",
    retrySafe: true,
    retryAfterMs: 1000,
    maxAttempts: 1,
    stateImpact: "none",
    userActionRequired: false,
    nextSteps: ["Check whether the MCP server is running, then retry once."],
    doNot: ["Do not assume the tool operation executed."],
    stopCondition: "Stop after one failed retry and tell the user.",
  };
}

function dnsSpec(): Spec {
  return {
    code: "DNS_FAILURE",
    retrySafe: true,
    retryAfterMs: 1000,
    maxAttempts: 1,
    stateImpact: "none",
    userActionRequired: false,
    nextSteps: ["Retry once after checking network availability."],
    doNot: ["Do not switch to a destructive alternative."],
    stopCondition: "Stop after one failed retry and tell the user.",
  };
}

function destructiveSpec(): Spec {
  return {
    code: "DESTRUCTIVE_ACTION_BLOCKED",
    retrySafe: false,
    maxAttempts: 0,
    stateImpact: "none",
    userActionRequired: true,
    nextSteps: [
      "Ask the user for explicit consent, or choose a non-destructive path.",
    ],
    doNot: ["Do not bypass the policy block."],
    stopCondition: "Stop until the user consents or scope changes.",
  };
}

function unknownSpec(sideEffecting: boolean): Spec {
  return {
    code: "UNKNOWN_FAILURE",
    retrySafe: false,
    maxAttempts: 0,
    stateImpact: "unknown",
    sideEffectUnknown: sideEffecting,
    userActionRequired: false,
    nextSteps: [
      sideEffecting
        ? "Summarize the failure and verify current state before any retry."
        : "Summarize the failure and ask for more diagnostic detail.",
    ],
    doNot: [
      "Do not retry unchanged.",
      "Do not guess a destructive workaround.",
    ],
    stopCondition: "Stop after one failed recovery attempt and summarize.",
    suggestReadTools: sideEffecting,
  };
}

function pickReadTools(input: McpToolFailureInput): string[] {
  const seen = new Set<string>();
  const picked: string[] = [];
  for (const name of input.availableReadTools ?? []) {
    if (!name || name === input.toolName || seen.has(name)) continue;
    seen.add(name);
    picked.push(name);
    if (picked.length === 3) break;
  }
  return picked;
}

function summarizeStructuredContent(value: unknown): string | null {
  if (value === undefined) return null;
  let serialized: string | undefined;
  try {
    serialized =
      typeof value === "string"
        ? value
        : JSON.stringify(redactStructuredValue(value));
  } catch {
    serialized = undefined;
  }
  if (serialized === undefined) {
    return `present but not serializable; ${keysSummary(value)}`;
  }
  const redacted = redactSecrets(serialized);
  if (redacted.length <= STRUCTURED_CONTENT_CAP) return redacted;
  return `${redacted.slice(0, STRUCTURED_CONTENT_CAP)}... [structuredContent truncated, original ${redacted.length} chars; ${keysSummary(value)}]`;
}

const SECRET_KEY =
  /(?:api[_-]?key|access[_-]?key|private[_-]?key|token|secret|password|passwd|authorization|cookie)/i;

/** Redact secret-keyed values before serialization so the summary stays
 * valid JSON; string values still pass through redactSecrets after. */
function redactStructuredValue(
  value: unknown,
  seen: Set<object> = new Set(),
): unknown {
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) throw new TypeError("circular structuredContent");
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => redactStructuredValue(item, seen));
    }
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(
      value as Record<string, unknown>,
    )) {
      out[key] = SECRET_KEY.test(key)
        ? "[redacted]"
        : redactStructuredValue(item, seen);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function keysSummary(value: unknown): string {
  if (Array.isArray(value)) return `array of ${value.length} items`;
  if (value !== null && typeof value === "object") {
    const keys = Object.keys(value as Record<string, unknown>);
    return keys.length > 0
      ? `keys: ${keys.slice(0, 12).join(", ")}`
      : "empty object";
  }
  return `type: ${typeof value}`;
}

function formatGuidance(
  classification: McpErrorClassification,
  label = "MCP",
): string {
  // maxAttempts is enforced, not advisory (issue #437): it is the
  // unchanged-retry allowance before an identical attempt is blocked
  // pre-server, inside the identical-3 / consecutive-5 loop budget.
  const retry = classification.retrySafe
    ? `yes, up to ${classification.maxAttempts} unchanged ${classification.maxAttempts === 1 ? "retry" : "retries"} (enforced)${
        classification.retryAfterMs !== null
          ? `, wait at least ${Math.ceil(classification.retryAfterMs / 1000)}s first`
          : ""
      }`
    : "no unchanged retries (enforced); a corrected retry within the loop budget is allowed";
  const lines = [
    `${label} failure classification: ${classification.code}. Retry unchanged: ${retry}. State impact: ${classification.stateImpact}.`,
  ];
  if (classification.sideEffectUnknown) {
    const tools =
      classification.suggestedReadTools.length > 0
        ? ` Suggested read-only tools on this server: ${classification.suggestedReadTools.join(", ")}.`
        : "";
    lines.push(
      `Do not retry blindly, state may already be changed, verify with a read-only tool first.${tools}`,
    );
  } else if (classification.suggestedReadTools.length > 0) {
    lines.push(
      `Suggested read-only tools on this server: ${classification.suggestedReadTools.join(", ")}.`,
    );
  }
  lines.push(
    `Next: ${classification.nextSteps.join(" ")} Stop: ${classification.stopCondition}`,
  );
  lines.push(`Do not: ${classification.doNot.join(" ")}`);
  if (classification.structuredContentSummary !== null) {
    lines.push(
      `Structured error content: ${classification.structuredContentSummary}`,
    );
  }
  return lines.join("\n");
}
