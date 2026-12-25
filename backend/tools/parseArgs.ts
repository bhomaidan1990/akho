import { ToolCallDelta } from "..";
import { coerceMcpArgsToSchema } from "@continuedev/shared/tools/mcpArgumentValidation";

/** Shared with frontend pre-approval validation (issue 438). */
export const coerceArgsToSchema = coerceMcpArgsToSchema as (
  args: Record<string, any>,
  schema?: Record<string, any>,
) => Record<string, any>;

export function parseToolCallArgs(
  toolCall: ToolCallDelta,
): Record<string, any> {
  const args = toolCall.function?.arguments;
  const invalidObject = () =>
    new Error(
      `Invalid arguments: the arguments for ${toolCall.function?.name} must be a JSON object, so it was not run and no state changed. Call it again with corrected complete JSON object arguments only, no code fence or surrounding text.`,
    );

  if (args && typeof args === "object") {
    if (Array.isArray(args)) throw invalidObject();
    return args;
  }
  if (args !== undefined && args !== null && typeof args !== "string") {
    throw invalidObject();
  }

  const raw = typeof args === "string" ? args.trim() || "{}" : "{}";
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw invalidObject();
    }
    return parsed;
  } catch (e) {
    if (e instanceof Error && e.message.startsWith("Invalid arguments:")) {
      throw e;
    }
    // Local models often wrap args in a code fence, add prose around the
    // object, or leave a trailing comma. Salvage those before failing the
    // tool call, which otherwise costs a whole retry turn.
    const salvaged = salvageJsonObject(raw);
    if (salvaged !== undefined) {
      return salvaged;
    }
    throw new Error(
      `Invalid arguments: the arguments for ${toolCall.function?.name} were not valid JSON, so it was not run and no state changed. Call it again with corrected complete JSON arguments only, no code fence or surrounding text.`,
    );
  }
}

function salvageJsonObject(raw: string): Record<string, any> | undefined {
  const unfenced = raw.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  const start = unfenced.indexOf("{");
  const end = unfenced.lastIndexOf("}");
  if (start === -1 || end <= start) {
    return undefined;
  }
  const candidate = unfenced.slice(start, end + 1);
  for (const text of [candidate, candidate.replace(/,\s*([}\]])/g, "$1")]) {
    try {
      const parsed = JSON.parse(text);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? parsed
        : undefined;
    } catch {
      continue;
    }
  }
  return undefined;
}

export function safeParseToolCallArgs(
  toolCall: ToolCallDelta,
): Record<string, any> {
  try {
    return parseToolCallArgs(toolCall);
  } catch {
    return {};
  }
}

export function getStringArg(
  args: any,
  argName: string,
  allowEmpty = false,
): string {
  if (!args || !Object.prototype.hasOwnProperty.call(args, argName)) {
    throw new Error(
      `\`${argName}\` argument is required${allowEmpty ? "" : " and must not be empty or whitespace-only"}. (type string)`,
    );
  }

  let value = args[argName];

  // Handle case where JSON was parsed into an object by the tool call parser.
  // If the arguments to the tool call are valid JSON (e.g. the model attempts to create a .json file)
  // the earlier call to JSON.parse() will have deeply parsed the returned arguments.
  // If that has happened, convert back to string.
  if (typeof value === "object" && value !== null) {
    try {
      value = JSON.stringify(value);
      return value;
    } catch (e) {
      //Swallow this, because it might be fine later.
    }
  }

  if (typeof value !== "string") {
    throw new Error(
      `\`${argName}\` argument is required${allowEmpty ? "" : " and must not be empty or whitespace-only"}. (type string)`,
    );
  }

  if (!allowEmpty && !value.trim()) {
    throw new Error(`Argument ${argName} must not be empty or whitespace-only`);
  }

  return value;
}

export function getOptionalStringArg(
  args: any,
  argName: string,
  allowEmpty = false,
) {
  if (typeof args?.[argName] === "undefined") {
    return undefined;
  }
  return getStringArg(args, argName, allowEmpty);
}

export function getNumberArg(args: any, argName: string): number {
  if (!args || !Object.prototype.hasOwnProperty.call(args, argName)) {
    throw new Error(`Argument \`${argName}\` is required (type number)`);
  }
  const value = args[argName];
  if (typeof value === "string") {
    const parsed = parseInt(value, 10);
    if (isNaN(parsed)) {
      throw new Error(`Argument \`${argName}\` must be a valid number`);
    }
    return parsed;
  }
  if (typeof value !== "number" || isNaN(value)) {
    throw new Error(`Argument \`${argName}\` must be a valid number`);
  }
  return Math.floor(value); // Ensure integer for line numbers (supports negative numbers)
}

export function getBooleanArg(args: any, argName: string, required = false) {
  if (!args || !Object.prototype.hasOwnProperty.call(args, argName)) {
    if (required) {
      throw new Error(`Argument \`${argName}\` is required (type boolean)`);
    } else {
      return undefined;
    }
  }
  if (typeof args[argName] === "string") {
    if (args[argName].toLowerCase() === "false") {
      return false;
    }
    if (args[argName].toLowerCase() === "true") {
      return true;
    }
  }
  if (typeof args[argName] !== "boolean") {
    throw new Error(`Argument \`${argName}\` must be a boolean true or false`);
  }
  return args[argName];
}
