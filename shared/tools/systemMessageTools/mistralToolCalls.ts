import type { ChatMessage, PromptLog } from "../..";
import { normalizeToMessageParts } from "../../util/messageContent";
import {
  makeDroppedToolCallEvent,
  parseBareToolBlock,
  type DroppedToolCallEvent,
  type DroppedToolCallFormat,
  type DroppedToolCallReason,
  type TextToolCallParserOptions,
} from "./droppedToolCall";
import { createDelta, generateOpenAIToolCallId } from "./systemToolUtils";

export type { DroppedToolCallEvent, TextToolCallParserOptions };

// Mistral models sometimes emit their native tool-call marker as plain
// content text, even when the actual call arrives through another format:
//   Checking the scene.[TOOL_CALLS]tool
//   TOOL_NAME: ls
// or as a complete text call with no structured tool_calls at all:
//   [TOOL_CALLS]tool[ARGS]{"TOOL_NAME": "ls", "BEGIN_ARG": {"dirPath": "."}}
//   [TOOL_CALLS]ls[ARGS]{"dirPath": "."}
//   [TOOL_CALLS][{"name": "ls", "arguments": {"dirPath": "."}}]
// The marker and raw ARGS JSON must never reach visible assistant content.
// Valid text calls are parsed into real tool calls. A marker in front of a
// codeblock-format call is stripped and the codeblock call still executes.
// A malformed or truncated call is dropped with a calm notice instead of
// leaking raw syntax or crashing the stream. A marker mentioned in prose,
// with whitespace after it, is left untouched.
const MARKER = "[TOOL_CALLS]";
// Some models, from any provider, emit a fenced JSON call instead of a
// native one:
//   ```tool_code
//   {"server_id": "example-mcp-server", "tool_name": "search_docs", "arguments": {"query": "setup"}}
//   ```
// The tool may also be named with "name" instead of "tool_name", and the
// arguments may be under "parameters" or as a stringified JSON object.
// Without "server_id" it is a direct tool call, for example
// {"tool_name": "ls", "arguments": {"dirPath": "."}}.
const TOOL_CODE_FENCE = "```tool_code";
const MALFORMED_NOTICE =
  "\nThe model sent a malformed tool call, so it was ignored.";

export interface MistralTextToolCall {
  name: string;
  arguments: string;
}

type Segment =
  | { type: "text"; text: string }
  | { type: "toolCall"; name: string; arguments: string }
  | { type: "dropped"; event: DroppedToolCallEvent };

function scanBalancedJson(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{" || ch === "[") {
      depth++;
    } else if (ch === "}" || ch === "]") {
      depth--;
      if (depth === 0) {
        return i + 1;
      }
      if (depth < 0) {
        return -1;
      }
    }
  }
  return -1;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface DeriveResult {
  call?: MistralTextToolCall;
  reason?: DroppedToolCallReason;
  rawToolName?: string;
  fieldNames?: string[];
  ledgerServerId?: string;
}

function deriveCall(
  prefixName: string | undefined,
  parsed: unknown,
): DeriveResult {
  if (!isPlainObject(parsed)) {
    return { reason: "malformed-marker" };
  }
  const hasServerId = Object.prototype.hasOwnProperty.call(parsed, "server_id");
  const fieldNames = [
    ...Object.keys(parsed),
    ...(isPlainObject(parsed.BEGIN_ARG) ? Object.keys(parsed.BEGIN_ARG) : []),
    ...(isPlainObject(parsed.arguments) ? Object.keys(parsed.arguments) : []),
  ];
  const ledgerServerId =
    typeof parsed.server_id === "string" ? parsed.server_id : undefined;
  if (typeof parsed.TOOL_NAME === "string" && parsed.TOOL_NAME) {
    // Legacy Mistral TOOL_NAME syntax is a direct tool call, not an MCP
    // envelope. Never let a present server_id fall through this path.
    if (hasServerId) {
      return {
        reason: "malformed-marker",
        rawToolName: parsed.TOOL_NAME,
        fieldNames,
        ledgerServerId,
      };
    }
    if (
      Object.prototype.hasOwnProperty.call(parsed, "BEGIN_ARG") &&
      !isPlainObject(parsed.BEGIN_ARG)
    ) {
      // A string or array BEGIN_ARG is not a deterministic repair.
      return {
        reason: "invalid-json",
        rawToolName: parsed.TOOL_NAME,
        fieldNames,
      };
    }
    const args: Record<string, unknown> = isPlainObject(parsed.BEGIN_ARG)
      ? { ...parsed.BEGIN_ARG }
      : {};
    for (const [key, value] of Object.entries(parsed)) {
      if (key !== "TOOL_NAME" && key !== "BEGIN_ARG" && key !== "END_ARG") {
        args[key] = value;
      }
    }
    return {
      call: { name: parsed.TOOL_NAME, arguments: JSON.stringify(args) },
    };
  }
  const toolName =
    typeof parsed.tool_name === "string" && parsed.tool_name
      ? parsed.tool_name
      : typeof parsed.name === "string" && parsed.name
        ? parsed.name
        : undefined;
  if (toolName) {
    const rawArgs = parsed.arguments ?? parsed.parameters ?? {};
    // The presence of server_id selects the MCP envelope format. A malformed
    // value must never fall through and execute as a direct tool call.
    if (hasServerId) {
      const serverId = parsed.server_id;
      if (
        typeof serverId !== "string" ||
        !serverId ||
        serverId.trim() !== serverId ||
        /[\u0000-\u001f\u007f]/.test(serverId)
      ) {
        return {
          reason: "malformed-marker",
          rawToolName: toolName,
          fieldNames,
          ledgerServerId,
        };
      }

      // MCP arguments must end up as an object. A stringified JSON object
      // is parsed and preserved; anything else is malformed rather than
      // silently dropped to {}.
      let mcpArgs: Record<string, unknown>;
      if (isPlainObject(rawArgs)) {
        mcpArgs = rawArgs;
      } else if (typeof rawArgs === "string") {
        let parsedArgs: unknown;
        try {
          parsedArgs = JSON.parse(rawArgs);
        } catch {
          return {
            reason: "invalid-json",
            rawToolName: toolName,
            fieldNames,
            ledgerServerId,
          };
        }
        if (!isPlainObject(parsedArgs)) {
          return {
            reason: "invalid-json",
            rawToolName: toolName,
            fieldNames,
            ledgerServerId,
          };
        }
        mcpArgs = parsedArgs;
      } else {
        return {
          reason: "invalid-json",
          rawToolName: toolName,
          fieldNames,
          ledgerServerId,
        };
      }
      return {
        call: {
          name: "call_mcp_tool",
          arguments: JSON.stringify({
            server_id: serverId,
            tool_name: toolName,
            arguments: mcpArgs,
          }),
        },
      };
    }
    return {
      call: {
        name: toolName,
        arguments:
          typeof rawArgs === "string" ? rawArgs : JSON.stringify(rawArgs),
      },
    };
  }
  if (prefixName && prefixName !== "tool" && !hasServerId) {
    return {
      call: { name: prefixName, arguments: JSON.stringify(parsed) },
    };
  }
  return {
    reason: "malformed-marker",
    rawToolName: prefixName,
    fieldNames,
    ledgerServerId,
  };
}

/** Field names and identity hints from unparseable call text. */
function scanDroppedHints(text: string): {
  fieldNames: string[];
  ledgerServerId?: string;
  rawToolName?: string;
} {
  const fieldNames = [...text.matchAll(/"([A-Za-z0-9_.-]{1,64})"\s*:/g)].map(
    (match) => match[1],
  );
  const server = /"server_id"\s*:\s*"((?:[^"\\]|\\.){1,512})"/.exec(text);
  const tool =
    /"(?:tool_name|TOOL_NAME|name)"\s*:\s*"((?:[^"\\]|\\.){1,512})"/.exec(text);
  const unescape = (value: string | undefined) => {
    if (!value) return undefined;
    try {
      const parsed = JSON.parse(`"${value}"`);
      return typeof parsed === "string" ? parsed : undefined;
    } catch {
      return undefined;
    }
  };
  return {
    fieldNames,
    ledgerServerId: unescape(server?.[1]),
    rawToolName: unescape(tool?.[1]),
  };
}

export class MistralToolCallFilter {
  private held = "";
  /** Whether held starts at a line start in the full message. */
  private atLineStart = true;

  constructor(private options: TextToolCallParserOptions = {}) {}

  push(text: string): Segment[] {
    this.held += text;
    return this.drain(false);
  }

  flush(): Segment[] {
    return this.drain(true);
  }

  private drain(final: boolean): Segment[] {
    const segments: Segment[] = [];
    const emitText = (text: string) => {
      if (text) {
        segments.push({ type: "text", text });
        this.atLineStart = text.endsWith("\n");
      }
    };
    const emitDropped = (
      reason: DroppedToolCallReason,
      format: DroppedToolCallFormat,
      hints: {
        rawToolName?: string;
        fieldNames?: string[];
        ledgerServerId?: string;
      } = {},
    ) => {
      segments.push({
        type: "dropped",
        event: makeDroppedToolCallEvent({
          reason,
          format,
          rawToolName: hints.rawToolName,
          advertisedToolNames: this.options.advertisedToolNames,
          fieldNames: hints.fieldNames,
          ledgerServerId: hints.ledgerServerId,
        }),
      });
      this.atLineStart = true;
    };
    const emitDerived = (
      derived: DeriveResult,
      format: DroppedToolCallFormat,
    ) => {
      if (derived.call) {
        segments.push({ type: "toolCall", ...derived.call });
        this.atLineStart = true;
      } else {
        emitDropped(derived.reason ?? "malformed-marker", format, derived);
      }
    };
    // Bare or fenced BEGIN_ARG candidate at a line start. Only with
    // an advertised tool list: repair is deterministic and exact,
    // and a prose quotation followed by more text is left as prose.
    const findBareCandidate = (): number => {
      if (!this.options.advertisedToolNames) return -1;
      const pattern =
        /(^|\n)(TOOL_NAME:|BEGIN_ARG:|```tool[ \t]*(?:\n|$)|```[ \t]*\nTOOL_NAME:)/g;
      for (const match of this.held.matchAll(pattern)) {
        const start = (match.index ?? 0) + (match[1] ? 1 : 0);
        if (start === 0 && !match[1] && !this.atLineStart) continue;
        return start;
      }
      return -1;
    };
    const analyzeBareCandidate = (): "hold" | "handled" => {
      const advertised = this.options.advertisedToolNames!;
      const text = this.held;
      if (text.startsWith("```")) {
        const firstNewline = text.indexOf("\n");
        const fenceLine =
          firstNewline === -1 ? text : text.slice(0, firstNewline);
        const isToolFence = /^```tool[ \t]*$/.test(fenceLine);
        const insideStart =
          firstNewline === -1 ? text.length : firstNewline + 1;
        const closing = /\n```[ \t]*(\n|$)/.exec(text.slice(insideStart));
        if (!closing) {
          if (!final) return "hold";
          const inside = text.slice(insideStart);
          if (/^(TOOL_NAME:|BEGIN_ARG:)/.test(inside)) {
            const parsed = parseBareToolBlock(inside, advertised, "codeblock");
            if (parsed.event) {
              segments.push({ type: "dropped", event: parsed.event });
            } else {
              emitDropped(
                "truncated-call",
                "codeblock",
                scanDroppedHints(inside),
              );
            }
          } else {
            emitText(text);
          }
          this.held = "";
          return "handled";
        }
        const inside = text.slice(insideStart, insideStart + closing.index);
        const consumed = insideStart + closing.index + closing[0].length;
        const parsed = parseBareToolBlock(inside, advertised, "codeblock");
        if (parsed.kind === "call" && parsed.name) {
          segments.push({
            type: "toolCall",
            name: parsed.name,
            arguments: parsed.arguments ?? "{}",
          });
          this.atLineStart = true;
        } else if (parsed.event && isToolFence) {
          segments.push({ type: "dropped", event: parsed.event });
          this.atLineStart = true;
        } else {
          // A plain fence that is not an exact advertised call is a
          // prose example, preserved verbatim.
          emitText(text.slice(0, consumed));
        }
        this.held = text.slice(consumed);
        return "handled";
      }
      const parsed = parseBareToolBlock(text, advertised, "bare-begin-arg");
      const following = text.slice(parsed.consumed);
      if (parsed.kind === "incomplete") {
        if (!final) return "hold";
        if (parsed.event) {
          segments.push({ type: "dropped", event: parsed.event });
        }
        this.held = "";
        return "handled";
      }
      if (following.trim()) {
        // Complete or invalid block followed by prose: a quotation
        // or explanation, never a repair and never a dropped call.
        emitText(text.slice(0, parsed.consumed));
        this.held = following;
        return "handled";
      }
      if (!final) {
        // Tail not proven yet; more prose could still follow.
        return "hold";
      }
      if (parsed.kind === "call" && parsed.name) {
        segments.push({
          type: "toolCall",
          name: parsed.name,
          arguments: parsed.arguments ?? "{}",
        });
      } else if (parsed.event) {
        segments.push({ type: "dropped", event: parsed.event });
      } else {
        emitText(text);
      }
      this.held = "";
      return "handled";
    };

    while (this.held) {
      const markerIndex = this.held.indexOf(MARKER);
      const fenceIndex = this.held.indexOf(TOOL_CODE_FENCE);
      const bareIndex = findBareCandidate();
      if (
        bareIndex !== -1 &&
        (markerIndex === -1 || bareIndex <= markerIndex) &&
        (fenceIndex === -1 || bareIndex <= fenceIndex)
      ) {
        if (bareIndex > 0) {
          emitText(this.held.slice(0, bareIndex));
          this.held = this.held.slice(bareIndex);
          continue;
        }
        if (analyzeBareCandidate() === "hold") break;
        continue;
      }
      if (
        fenceIndex !== -1 &&
        (markerIndex === -1 || fenceIndex < markerIndex)
      ) {
        if (fenceIndex > 0) {
          emitText(this.held.slice(0, fenceIndex));
          this.held = this.held.slice(fenceIndex);
          continue;
        }
        const rest = this.held.slice(TOOL_CODE_FENCE.length);
        const jsonMatch = rest.match(/^\s*\{/);
        if (!jsonMatch) {
          if (!rest.trim() && !final) {
            break;
          }
          if (!rest.trim() && final) {
            emitDropped("truncated-call", "tool-code-fence");
            this.held = "";
            break;
          }
          // A tool_code fence without a JSON object is ordinary prose.
          emitText(TOOL_CODE_FENCE);
          this.held = rest;
          continue;
        }
        const jsonStart = jsonMatch[0].length - 1;
        const jsonEnd = scanBalancedJson(rest, jsonStart);
        if (jsonEnd === -1) {
          if (final) {
            emitDropped(
              "truncated-call",
              "tool-code-fence",
              scanDroppedHints(rest),
            );
            this.held = "";
          }
          break;
        }
        const afterJson = rest.slice(jsonEnd);
        const closeMatch = afterJson.match(/^\s*```(?!`)/);
        if (!closeMatch) {
          // A fenced call is not complete until its closing fence arrives.
          // Keep only a whitespace/partial-fence suffix while streaming;
          // at EOF the truncated call is discarded and never executed.
          if (!final && /^\s*`{0,2}\s*$/.test(afterJson)) {
            break;
          }
          emitDropped(
            "truncated-call",
            "tool-code-fence",
            scanDroppedHints(rest),
          );
          this.held = "";
          break;
        }
        let derived: DeriveResult;
        try {
          derived = deriveCall(
            undefined,
            JSON.parse(rest.slice(jsonStart, jsonEnd)),
          );
        } catch {
          derived = {
            reason: "invalid-json",
            ...scanDroppedHints(rest.slice(jsonStart, jsonEnd)),
          };
        }
        emitDerived(derived, "tool-code-fence");
        this.held = afterJson.slice(closeMatch[0].length);
        continue;
      }
      if (markerIndex === -1) {
        if (final) {
          emitText(this.held);
          this.held = "";
        } else {
          // Hold a suffix that could be the start of a split marker/fence.
          let hold = 0;
          const tokens = [MARKER, TOOL_CODE_FENCE];
          if (this.options.advertisedToolNames) {
            tokens.push(
              "\nTOOL_NAME:",
              "\nBEGIN_ARG:",
              "\n```tool\n",
              "\n```\nTOOL_NAME:",
            );
            if (this.atLineStart) {
              tokens.push(
                "TOOL_NAME:",
                "BEGIN_ARG:",
                "```tool\n",
                "```\nTOOL_NAME:",
              );
            }
          }
          for (const token of tokens) {
            for (
              let k = Math.min(token.length - 1, this.held.length);
              k > hold;
              k--
            ) {
              if (this.held.endsWith(token.slice(0, k))) {
                hold = k;
                break;
              }
            }
          }
          emitText(this.held.slice(0, this.held.length - hold));
          this.held = hold ? this.held.slice(-hold) : "";
        }
        break;
      }
      if (markerIndex > 0) {
        emitText(this.held.slice(0, markerIndex));
        this.held = this.held.slice(markerIndex);
        continue;
      }

      const rest = this.held.slice(MARKER.length);
      if (!rest) {
        if (final) {
          this.held = "";
        }
        break;
      }

      // Official array form: [TOOL_CALLS][{"name": ..., "arguments": ...}]
      // Whitespace may sit between the marker and the payload. A
      // bracket that cannot start a JSON call is prose, not a drop.
      const arrayMatch = /^\s*\[\s*(\{|$)/.test(rest)
        ? rest.match(/^\s*\[/)
        : null;
      if (arrayMatch) {
        const jsonStart = arrayMatch[0].length - 1;
        const jsonEnd = scanBalancedJson(rest, jsonStart);
        if (jsonEnd === -1) {
          if (final) {
            emitDropped(
              "truncated-call",
              "mistral-marker",
              scanDroppedHints(rest),
            );
            this.held = "";
          }
          break;
        }
        let emitted = false;
        let firstDerived: DeriveResult | undefined;
        try {
          const parsed: unknown = JSON.parse(rest.slice(jsonStart, jsonEnd));
          if (Array.isArray(parsed)) {
            for (const entry of parsed) {
              const derived = deriveCall(undefined, entry);
              firstDerived ??= derived;
              if (derived.call) {
                segments.push({ type: "toolCall", ...derived.call });
                emitted = true;
              }
            }
          }
        } catch {
          firstDerived = {
            reason: "invalid-json",
            ...scanDroppedHints(rest.slice(jsonStart, jsonEnd)),
          };
        }
        if (!emitted) {
          emitDropped(
            firstDerived?.reason ?? "malformed-marker",
            "mistral-marker",
            firstDerived ?? scanDroppedHints(rest),
          );
        }
        this.held = rest.slice(jsonEnd);
        continue;
      }

      // Name plus ARGS form: [TOOL_CALLS]name[ARGS]{...}
      const argsMatch = rest.match(/^\s*([A-Za-z0-9_.-]+)\]?\[ARGS\]\s*/);
      if (argsMatch) {
        const afterArgs = rest.slice(argsMatch[0].length);
        if (!afterArgs.startsWith("{")) {
          if (!afterArgs && !final) {
            break;
          }
          emitDropped("malformed-marker", "mistral-marker", {
            rawToolName: argsMatch[1],
          });
          this.held = afterArgs;
          continue;
        }
        const jsonStart = argsMatch[0].length;
        const jsonEnd = scanBalancedJson(rest, jsonStart);
        if (jsonEnd === -1) {
          if (final) {
            emitDropped("truncated-call", "mistral-marker", {
              rawToolName: argsMatch[1],
              ...scanDroppedHints(rest),
            });
            this.held = "";
          }
          break;
        }
        let derived: DeriveResult;
        try {
          derived = deriveCall(
            argsMatch[1],
            JSON.parse(rest.slice(jsonStart, jsonEnd)),
          );
        } catch {
          derived = {
            reason: "invalid-json",
            rawToolName: argsMatch[1],
            ...scanDroppedHints(rest.slice(jsonStart, jsonEnd)),
          };
        }
        emitDerived(derived, "mistral-marker");
        this.held = rest.slice(jsonEnd);
        continue;
      }

      // Whitespace between the marker and its name, bracket, or JSON
      // payload is still call syntax, for example "[TOOL_CALLS] tool]"
      // or "[TOOL_CALLS] ls {...}". Only a following prose word makes
      // it a mention, handled below.
      const bracketMatch = rest.match(/^\s*([A-Za-z0-9_.-]+)\]/);
      if (bracketMatch) {
        this.held = rest.slice(bracketMatch[0].length);
        continue;
      }
      const callKeys = ["name", "tool_name", "TOOL_NAME", "server_id"];
      const hasCallKeys = (value: unknown): boolean =>
        isPlainObject(value) &&
        callKeys.some((key) =>
          Object.prototype.hasOwnProperty.call(value, key),
        );
      const payloadCall = (
        prefixName: string | undefined,
        jsonStart: number,
        jsonEnd: number,
      ): boolean => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(rest.slice(jsonStart, jsonEnd));
        } catch {
          if (!scanDroppedHints(rest.slice(jsonStart, jsonEnd)).rawToolName) {
            return false;
          }
          emitDropped("invalid-json", "mistral-marker", {
            rawToolName: prefixName,
            ...scanDroppedHints(rest.slice(jsonStart, jsonEnd)),
          });
          this.held = rest.slice(jsonEnd);
          return true;
        }
        const advertised =
          prefixName !== undefined &&
          (this.options.advertisedToolNames?.includes(prefixName) ?? false);
        if (!hasCallKeys(parsed) && !advertised) {
          return false;
        }
        emitDerived(deriveCall(prefixName, parsed), "mistral-marker");
        this.held = rest.slice(jsonEnd);
        return true;
      };
      const objectMatch = rest.match(/^\s*\{/);
      const nameJsonMatch = objectMatch
        ? null
        : rest.match(/^\s*([A-Za-z0-9_.-]+)\s+(\{)/);
      if (objectMatch || nameJsonMatch) {
        const jsonStart = objectMatch
          ? objectMatch[0].length - 1
          : nameJsonMatch![0].length - 1;
        const jsonEnd = scanBalancedJson(rest, jsonStart);
        if (jsonEnd === -1) {
          const hints = scanDroppedHints(rest);
          const advertised =
            nameJsonMatch !== null &&
            (this.options.advertisedToolNames?.includes(nameJsonMatch[1]) ??
              false);
          if (!final && (advertised || hints.rawToolName || objectMatch)) {
            break;
          }
          if (final && (advertised || hints.rawToolName || objectMatch)) {
            emitDropped("truncated-call", "mistral-marker", {
              rawToolName: nameJsonMatch?.[1],
              ...hints,
            });
            this.held = "";
            break;
          }
          // Not proven call syntax: fall through to the prose path.
        } else if (payloadCall(nameJsonMatch?.[1], jsonStart, jsonEnd)) {
          continue;
        }
      }
      const prefixMatch = rest.match(
        /^\s*([A-Za-z0-9_.-]+)(\s+)(```|TOOL_NAME:|BEGIN_ARG:)/,
      );
      if (prefixMatch) {
        // Marker-only prefix in front of another call format.
        this.held = rest.slice(prefixMatch[0].length - prefixMatch[3].length);
        continue;
      }
      if (final && /^\s*[A-Za-z0-9_.-]+\s+$/.test(rest)) {
        // Trailing marker and name at stream end.
        this.held = "";
        break;
      }

      // Could still become a name plus ARGS form once more chunks arrive.
      if (
        !final &&
        (/^\s*[A-Za-z0-9_.-]*\]?(\[(A(R(G(S(\])?)?)?)?)?)?$/.test(rest) ||
          /^\s+$/.test(rest) ||
          /^\s*[A-Za-z0-9_.-]+\s+$/.test(rest))
      ) {
        break;
      }

      // Marker mentioned in prose: whitespace, then a word that is not a
      // call. Leave the marker and the following text untouched.
      if (/^\s/.test(rest)) {
        emitText(MARKER);
        this.held = rest;
        continue;
      }

      // Marker-only prefix in front of another format, for example a
      // TOOL_NAME codeblock call, or trailing at stream end. Strip the
      // marker and its name, keep whatever follows.
      const nameMatch = rest.match(/^([A-Za-z0-9_.-]+)([\s\S]*)$/);
      if (nameMatch) {
        const following = nameMatch[2];
        if (!following || /^\s/.test(following)) {
          this.held = following;
          continue;
        }
        if (following.startsWith("]")) {
          // [TOOL_CALLS]tool] form: marker, name, and bracket are
          // call syntax, whatever prose follows is kept.
          this.held = following.slice(1);
          continue;
        }
      }
      if (rest.startsWith("]")) {
        this.held = rest.slice(1);
        continue;
      }

      // Anything else is prose that happens to contain the marker.
      emitText(MARKER);
      this.held = rest;
    }
    return segments;
  }
}

export function parseMistralToolCalls(
  content: string,
  options: TextToolCallParserOptions = {},
): {
  text: string;
  toolCalls: MistralTextToolCall[];
  dropped: DroppedToolCallEvent[];
} {
  const filter = new MistralToolCallFilter(options);
  const segments = [...filter.push(content), ...filter.flush()];
  const dropped = segments
    .filter((segment) => segment.type === "dropped")
    .map((segment) => (segment as { event: DroppedToolCallEvent }).event);
  if (options.onDroppedToolCall) {
    for (const event of dropped) options.onDroppedToolCall(event);
  }
  return {
    // Without a dropped-call handler, keep the calm visible notice
    // so a malformed call never vanishes silently. With a handler,
    // the caller owns feedback and the stop summary.
    text:
      segments
        .filter((segment) => segment.type === "text")
        .map((segment) => (segment as { text: string }).text)
        .join("") +
      (options.onDroppedToolCall
        ? ""
        : dropped.map(() => MALFORMED_NOTICE).join("")),
    toolCalls: segments
      .filter((segment) => segment.type === "toolCall")
      .map((segment) => {
        const call = segment as MistralTextToolCall;
        return { name: call.name, arguments: call.arguments };
      }),
    dropped,
  };
}

function assistantText(message: ChatMessage): string | undefined {
  if (message.role !== "assistant" && message.role !== "thinking") {
    return undefined;
  }
  const parts = normalizeToMessageParts(message);
  if (parts.some((part) => part.type !== "text")) {
    return undefined;
  }
  return parts.map((part) => (part as { text: string }).text).join("");
}

export async function* stripMistralToolCallMarkers(
  messageGenerator: AsyncGenerator<ChatMessage[], PromptLog | undefined>,
  abortController?: AbortController,
  options: TextToolCallParserOptions = {},
): AsyncGenerator<ChatMessage[], PromptLog | undefined> {
  const filter = new MistralToolCallFilter(options);
  // Reasoning text gets the same marker cleaning, but a call found
  // there is dropped, never executed: thinking is not an instruction.
  const thinkingFilter = new MistralToolCallFilter(options);
  let thinkingTemplate: ChatMessage | undefined;

  const segmentMessages = (
    template: ChatMessage,
    segments: Segment[],
    dropCalls: boolean,
  ): ChatMessage[] =>
    segments.flatMap((segment): ChatMessage[] => {
      if (segment.type === "text") {
        return segment.text
          ? [{ ...template, content: segment.text } as ChatMessage]
          : [];
      }
      if (dropCalls) {
        // A structured call already carries the invocation; a text
        // duplicate or its dropped form is not a second failure.
        return [];
      }
      if (segment.type === "toolCall" && options.allowTextToolCalls === false) {
        options.onDroppedToolCall?.(
          makeDroppedToolCallEvent({
            reason: "malformed-marker",
            format: "mistral-marker",
            rawToolName: segment.name,
            advertisedToolNames: options.advertisedToolNames,
          }),
        );
        return options.onDroppedToolCall
          ? []
          : [{ ...template, content: MALFORMED_NOTICE } as ChatMessage];
      }
      if (segment.type === "dropped") {
        if (options.onDroppedToolCall) {
          options.onDroppedToolCall(segment.event);
          return [];
        }
        return [{ ...template, content: MALFORMED_NOTICE } as ChatMessage];
      }
      return [
        {
          ...template,
          content: "",
          toolCalls: [
            createDelta(
              segment.name,
              segment.arguments,
              generateOpenAIToolCallId(),
            ),
          ],
        } as ChatMessage,
      ];
    });

  while (true) {
    const result = await messageGenerator.next();
    if (result.done) {
      if (thinkingTemplate) {
        const flushedThinking = segmentMessages(
          thinkingTemplate,
          thinkingFilter.flush(),
          true,
        );
        if (flushedThinking.length) {
          yield flushedThinking;
        }
      }
      const flushed = segmentMessages(
        { role: "assistant", content: "" },
        filter.flush(),
        false,
      );
      if (flushed.length) {
        yield flushed;
      }
      return result.value;
    }
    for (const message of result.value) {
      if (abortController?.signal.aborted) {
        break;
      }
      const text = assistantText(message);
      if (text === undefined) {
        // Keep any held partial marker: it may complete in the next
        // assistant chunk after this tool or thinking message.
        yield [message];
        continue;
      }
      if (message.role === "thinking") {
        thinkingTemplate = message;
        const messages = segmentMessages(
          message,
          thinkingFilter.push(text),
          true,
        );
        if (messages.length) {
          yield messages;
        }
        continue;
      }
      if (thinkingTemplate) {
        const flushedThinking = segmentMessages(
          thinkingTemplate,
          thinkingFilter.flush(),
          true,
        );
        thinkingTemplate = undefined;
        if (flushedThinking.length) {
          yield flushedThinking;
        }
      }
      if (
        message.role === "assistant" &&
        "toolCalls" in message &&
        message.toolCalls?.length
      ) {
        // The structured call already carries the real invocation, so a
        // marker segment in the content is a duplicate leak, not a
        // second call to execute.
        const cleaned = parseMistralToolCalls(text, {
          advertisedToolNames: options.advertisedToolNames,
        }).text;
        yield [
          {
            ...message,
            content:
              text.includes(MARKER) || text.includes(TOOL_CODE_FENCE)
                ? cleaned.trimEnd()
                : text,
          } as ChatMessage,
        ];
        continue;
      }
      const messages = segmentMessages(message, filter.push(text), false);
      if (messages.length) {
        yield messages;
      }
    }
  }
}
