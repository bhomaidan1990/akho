/**
 * Typed dropped text-form tool calls (BEGIN_ARG coherence).
 *
 * A model can emit a tool call as text instead of a structured call:
 * a Mistral [TOOL_CALLS] marker, a tool_code fence, a ```tool
 * codeblock, or a bare TOOL_NAME/BEGIN_ARG/END_ARG block. Valid
 * recognized forms become real tool calls and go through the normal
 * policy and approval path. Anything that looks like an attempted
 * call but cannot be parsed deterministically becomes one of these
 * events instead of silently vanishing or leaking as prose, so the
 * caller can count it, give bounded correction feedback, and stop
 * cleanly instead of handing the model an unrestricted turn.
 *
 * Privacy: field names only, never argument values. The tool name
 * is present only when it exactly matches an advertised tool;
 * otherwise it is "unknown". ledgerToolName/ledgerServerId carry
 * the raw identity solely so the backend ledger can hash untrusted
 * names and attribute MCP intent; they must never be shown to the
 * user or the model.
 */

export type DroppedToolCallReason =
  | "malformed-marker"
  | "truncated-call"
  | "missing-end-arg"
  | "invalid-tool-name"
  | "invalid-arg-name"
  | "invalid-json"
  | "unrecognized-begin-arg"
  | "parse-error";

export type DroppedToolCallFormat =
  "mistral-marker" | "tool-code-fence" | "codeblock" | "bare-begin-arg";

export interface DroppedToolCallEvent {
  reason: DroppedToolCallReason;
  format: DroppedToolCallFormat;
  /** Exact advertised tool name, or "unknown". */
  toolName: string;
  /** Argument field names only, bounded. Never values. */
  fieldNames: string[];
  /**
   * MCP intent: an advertised search_mcp_tools/call_mcp_tool name,
   * or a server_id key. Only MCP-intent drops are ledger-recorded;
   * non-MCP drops still count in loop accounting.
   */
  mcpIntent: boolean;
  /** Raw identity for backend ledger hashing only. Never display. */
  ledgerToolName?: string;
  ledgerServerId?: string;
}

export interface TextToolCallParserOptions {
  /**
   * Exact advertised tool names for this request. Bare and fenced
   * BEGIN_ARG repair only ever produces a call for one of these.
   * When omitted, legacy parsing behavior is preserved.
   */
  advertisedToolNames?: readonly string[];
  /**
   * False when this request advertises no tools: text-form calls are
   * stripped and reported as dropped, never executed.
   */
  allowTextToolCalls?: boolean;
  onDroppedToolCall?: (event: DroppedToolCallEvent) => void;
}

const MCP_TOOL_NAMES = new Set(["search_mcp_tools", "call_mcp_tool"]);
export const VALID_ARG_NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;
const MAX_FIELD_NAMES = 12;

export function boundedFieldNames(names: Iterable<string>): string[] {
  const out: string[] = [];
  for (const name of names) {
    if (
      typeof name === "string" &&
      VALID_ARG_NAME_RE.test(name) &&
      !out.includes(name)
    ) {
      out.push(name);
      if (out.length >= MAX_FIELD_NAMES) break;
    }
  }
  return out;
}

export function makeDroppedToolCallEvent(input: {
  reason: DroppedToolCallReason;
  format: DroppedToolCallFormat;
  rawToolName?: string;
  advertisedToolNames?: readonly string[];
  fieldNames?: Iterable<string>;
  ledgerServerId?: string;
}): DroppedToolCallEvent {
  const fieldNames = boundedFieldNames(input.fieldNames ?? []);
  const raw = input.rawToolName?.slice(0, 512);
  const exact =
    raw && input.advertisedToolNames?.includes(raw) ? raw : undefined;
  return {
    reason: input.reason,
    format: input.format,
    toolName: exact ?? "unknown",
    fieldNames,
    mcpIntent:
      (raw !== undefined && MCP_TOOL_NAMES.has(raw)) ||
      fieldNames.includes("server_id") ||
      input.ledgerServerId !== undefined,
    ledgerToolName: raw || undefined,
    ledgerServerId: input.ledgerServerId?.slice(0, 512),
  };
}

export interface BareToolBlockResult {
  kind: "call" | "dropped" | "incomplete" | "prose";
  /** Characters consumed from the block text. */
  consumed: number;
  name?: string;
  arguments?: string;
  event?: DroppedToolCallEvent;
}

interface Line {
  text: string;
  /** Offset just past this line, including its newline. */
  end: number;
}

function splitLines(text: string): Line[] {
  const lines: Line[] = [];
  let start = 0;
  while (start < text.length) {
    const newline = text.indexOf("\n", start);
    if (newline === -1) {
      lines.push({ text: text.slice(start), end: text.length });
      break;
    }
    lines.push({ text: text.slice(start, newline), end: newline + 1 });
    start = newline + 1;
  }
  return lines;
}

function parseArgValue(raw: string): { value: unknown; invalidJson: boolean } {
  const trimmed = raw.trim();
  if (!trimmed) return { value: "", invalidJson: false };
  try {
    return { value: JSON.parse(trimmed), invalidJson: false };
  } catch {
    const looksJson =
      trimmed.startsWith("{") ||
      trimmed.startsWith("[") ||
      trimmed.startsWith('"') ||
      /^-?\d/.test(trimmed) ||
      /^(true|false|null)\b/.test(trimmed);
    return { value: trimmed, invalidJson: looksJson };
  }
}

/**
 * Parse one bare TOOL_NAME/BEGIN_ARG/END_ARG block at the start of
 * `text`. Deterministic repair only: line-start markers, an exact
 * advertised tool, every argument closed by END_ARG, valid argument
 * names, and JSON-looking values that actually parse. The caller
 * decides whether the block is the whole message tail or fenced;
 * `consumed` lets it tell a tail block from a prose quotation
 * followed by more text.
 */
export function parseBareToolBlock(
  text: string,
  advertisedToolNames: readonly string[],
  format: DroppedToolCallFormat = "bare-begin-arg",
): BareToolBlockResult {
  const lines = splitLines(text);
  const first = lines[0]?.text ?? "";
  const beginOnly = /^BEGIN_ARG:[ \t]*(.*)$/.exec(first);
  const toolMatch = /^TOOL_NAME:[ \t]*(.*)$/.exec(first);
  if (!toolMatch && !beginOnly) {
    return { kind: "prose", consumed: 0 };
  }

  const rawToolName = toolMatch ? toolMatch[1].trim() : undefined;
  const args: Record<string, unknown> = Object.create(null);
  const fieldNames: string[] = [];
  let ledgerServerId: string | undefined;
  let invalid: DroppedToolCallReason | undefined;
  if (beginOnly) invalid = "unrecognized-begin-arg";
  if (
    toolMatch &&
    (!rawToolName ||
      /\s/.test(rawToolName) ||
      !advertisedToolNames.includes(rawToolName))
  ) {
    invalid = "invalid-tool-name";
  }

  let index = toolMatch ? 1 : 0;
  let consumed = toolMatch ? lines[0].end : 0;
  let sawArg = false;
  while (index < lines.length) {
    const line = lines[index].text;
    if (!line.trim()) {
      // A blank line ends the block; anything after it is following
      // text for the caller to judge (tail versus quotation).
      break;
    }
    const begin = /^BEGIN_ARG:[ \t]*(.*)$/.exec(line);
    if (!begin) {
      if (
        index === lines.length - 1 &&
        line.trim() &&
        "BEGIN_ARG:".startsWith(line.trim())
      ) {
        // Split chunk inside the BEGIN_ARG marker itself.
        return {
          kind: "incomplete",
          consumed: text.length,
          event: makeDroppedToolCallEvent({
            reason: "truncated-call",
            format,
            rawToolName,
            advertisedToolNames,
            fieldNames,
            ledgerServerId,
          }),
        };
      }
      break;
    }
    sawArg = true;
    const argName = begin[1].trim();
    if (!VALID_ARG_NAME_RE.test(argName) || argName === "__proto__") {
      invalid ??= "invalid-arg-name";
    } else if (fieldNames.includes(argName)) {
      invalid ??= "parse-error";
    } else {
      fieldNames.push(argName);
    }
    index++;
    const valueLines: string[] = [];
    let closed = false;
    while (index < lines.length) {
      if (/^END_ARG[ \t]*$/.test(lines[index].text)) {
        closed = true;
        consumed = lines[index].end;
        index++;
        break;
      }
      valueLines.push(lines[index].text);
      index++;
    }
    if (!closed) {
      const event = makeDroppedToolCallEvent({
        reason: beginOnly ? "unrecognized-begin-arg" : "missing-end-arg",
        format,
        rawToolName,
        advertisedToolNames,
        fieldNames,
        ledgerServerId,
      });
      return { kind: "incomplete", consumed: text.length, event };
    }
    if (VALID_ARG_NAME_RE.test(argName) && argName !== "__proto__") {
      const { value, invalidJson } = parseArgValue(valueLines.join("\n"));
      if (invalidJson) invalid ??= "invalid-json";
      args[argName] = value;
      if (argName === "server_id" && typeof value === "string") {
        ledgerServerId = value;
      }
      if (
        argName === "arguments" &&
        value &&
        typeof value === "object" &&
        !Array.isArray(value) &&
        typeof (value as Record<string, unknown>).server_id === "string"
      ) {
        ledgerServerId = (value as Record<string, unknown>).server_id as string;
      }
    }
  }

  if (
    toolMatch &&
    !sawArg &&
    index < lines.length &&
    lines[index].text.trim()
  ) {
    // TOOL_NAME followed by unrelated text is not a complete block.
    // The caller treats following text as prose quotation, and a
    // tail-only fragment as a truncated call.
    return {
      kind: "dropped",
      consumed,
      event: makeDroppedToolCallEvent({
        reason: invalid ?? "truncated-call",
        format,
        rawToolName,
        advertisedToolNames,
        fieldNames,
        ledgerServerId,
      }),
    };
  }

  if (invalid) {
    return {
      kind: "dropped",
      consumed,
      event: makeDroppedToolCallEvent({
        reason: invalid,
        format,
        rawToolName,
        advertisedToolNames,
        fieldNames,
        ledgerServerId,
      }),
    };
  }
  return {
    kind: "call",
    consumed,
    name: rawToolName,
    arguments: JSON.stringify(args),
  };
}

export function droppedToolCallFingerprint(
  event: DroppedToolCallEvent,
): string {
  return [
    event.reason,
    event.format,
    event.toolName,
    [...event.fieldNames].sort().join(","),
  ].join("|");
}

export const MAX_PARSE_FEEDBACK_PER_REQUEST = 2;

export type ParseFeedbackDecision = "feedback" | "stop-repeat" | "stop-cap";

/**
 * Bounded correction feedback: at most two correction turns per
 * request, and a repeat of the same dropped-call fingerprint stops
 * cleanly instead of asking again.
 */
export function nextParseFeedbackDecision(
  state: { count: number; fingerprints: readonly string[] },
  event: DroppedToolCallEvent,
): ParseFeedbackDecision {
  if (state.fingerprints.includes(droppedToolCallFingerprint(event))) {
    return "stop-repeat";
  }
  if (state.count >= MAX_PARSE_FEEDBACK_PER_REQUEST) {
    return "stop-cap";
  }
  return "feedback";
}

const REASON_TEXT: Record<DroppedToolCallReason, string> = {
  "malformed-marker": "the tool call marker was malformed",
  "truncated-call": "the tool call was truncated",
  "missing-end-arg": "an argument was missing END_ARG",
  "invalid-tool-name": "the tool name was not an exact advertised tool",
  "invalid-arg-name": "an argument name was invalid",
  "invalid-json": "an argument value was not valid JSON",
  "unrecognized-begin-arg": "BEGIN_ARG appeared without TOOL_NAME",
  "parse-error": "the tool call could not be parsed",
};

/**
 * Correction message for one more model turn: the reason and the
 * exact format for the current mode. Field names only, no values.
 */
export function buildParseCorrection(
  event: DroppedToolCallEvent,
  mode: "native" | "system",
): string {
  const fields = event.fieldNames.length
    ? ` Argument fields seen: ${event.fieldNames.join(", ")}.`
    : "";
  const tool =
    event.toolName !== "unknown"
      ? ` for the advertised tool "${event.toolName}"`
      : " for one exact advertised tool";
  if (mode === "native") {
    return (
      `Your previous tool call was dropped because ${REASON_TEXT[event.reason]}.${fields} ` +
      `Re-emit it as a native structured tool call${tool}, with arguments as a JSON object. ` +
      `Do not output TOOL_NAME, BEGIN_ARG, or END_ARG text in this mode. ` +
      `For call_mcp_tool, the arguments object must be {"server_id": "...", "tool_name": "...", "arguments": {...}} ` +
      `with exact values from search_mcp_tools. If no tool is needed, answer without tools.`
    );
  }
  return (
    `Your previous tool call was dropped because ${REASON_TEXT[event.reason]}.${fields} ` +
    `Re-emit it${tool} in exactly this format, with every argument closed:\n` +
    "```tool\nTOOL_NAME: <exact advertised tool name>\nBEGIN_ARG: <argument name>\n<argument value>\nEND_ARG\n```\n" +
    `Stop immediately after the closing fence. If no tool is needed, answer without tools.`
  );
}

export function parseFeedbackStopSummary(
  event: DroppedToolCallEvent,
  decision: Exclude<ParseFeedbackDecision, "feedback">,
): string {
  return (
    `Stopped after a dropped tool call: ${REASON_TEXT[event.reason]} ` +
    `(${event.reason}, ${event.format}). ` +
    (decision === "stop-repeat"
      ? "The same malformed call was repeated after correction feedback, so no further model turn was started. "
      : "The correction feedback limit for this request was reached, so no further model turn was started. ") +
    `Retry the request, or choose a model with native tool calling.`
  );
}
