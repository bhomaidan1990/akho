/**
 * Shared read-only worker prompt assembly.
 *
 * The frontend uses this contract to budget Plan research dispatches before
 * starting workers. The backend uses the same builder at execution time, so
 * the context budget is checked against the exact prompt structure sent to
 * the worker rather than a caller-side approximation.
 */

export interface ReadOnlyWorkerPromptInput {
  overallObjective: string;
  taskId: string;
  taskObjective: string;
  relevantFiles?: string[];
  context?: string;
  acceptanceCriteria: string[];
  requiredReadCapabilities: string[];
  dependencyResults?: string[];
  maxChars: number;
}

export type ReadOnlyWorkerPromptResult =
  | {
      ok: true;
      prompt: string;
      /** The exact bounded context field that callers should persist/send. */
      context: string;
      promptChars: number;
      truncatedSections: string[];
    }
  | {
      ok: false;
      error: string;
      requiredChars: number;
      maxChars: number;
    };

const READ_ONLY_POLICY =
  "Allowed read tools only: {capabilities}. Terminal, MCP, browser, web, screenshots, external reads, writes, and nested delegation are unavailable. If a needed tool or evidence is unavailable, submit a blocked result naming the blocker instead of guessing.";

function truncateOptionalSection(
  label: string,
  value: string,
  availableChars: number,
): { value: string; truncated: boolean; error?: string } {
  if (!value) return { value: "", truncated: false };
  if (value.length <= availableChars) {
    return { value, truncated: false };
  }
  const omitted = value.length;
  const marker = `[ ${label.toUpperCase()} TRUNCATED: source omitted because the worker prompt budget was reached (${omitted} source characters). ]`;
  if (marker.length > availableChars) {
    return {
      value: "",
      truncated: true,
      error: `The ${label} section cannot fit its required truncation notice within the remaining worker prompt budget.`,
    };
  }
  const prefixChars = Math.max(0, availableChars - marker.length - 1);
  const prefix = prefixChars > 0 ? `${value.slice(0, prefixChars)}\n` : "";
  return { value: prefix + marker, truncated: true };
}

export function buildReadOnlyWorkerPrompt(
  input: ReadOnlyWorkerPromptInput,
): ReadOnlyWorkerPromptResult {
  const maxChars = Math.floor(input.maxChars);
  const capabilities = input.requiredReadCapabilities.join(", ");
  const mandatoryLines = [
    `Overall objective: ${input.overallObjective}`,
    `Subtask ${input.taskId}: ${input.taskObjective}`,
    ...(input.relevantFiles?.length
      ? [
          "Relevant files (required task scope):",
          ...input.relevantFiles.map((file) => `- ${file}`),
        ]
      : []),
    "Acceptance criteria:",
    ...input.acceptanceCriteria.map((criterion) => `- ${criterion}`),
    READ_ONLY_POLICY.replace("{capabilities}", capabilities),
  ];
  const mandatory = mandatoryLines.join("\n");
  if (mandatory.length > maxChars) {
    return {
      ok: false,
      error:
        `Required worker instructions for task "${input.taskId}" need ${mandatory.length} characters, exceeding the ${maxChars}-character prompt budget. Narrow the task objective, file list, or acceptance criteria in PLAN.md; required task instructions will not be truncated.`,
      requiredChars: mandatory.length,
      maxChars,
    };
  }

  let remaining = maxChars - mandatory.length;
  const optionalPromptBlocks: string[] = [];
  const truncatedSections: string[] = [];
  let boundedContext = "";
  const appendOptional = (
    label: string,
    value: string | undefined,
  ): string | undefined => {
    const section = value?.trim();
    if (!section) return undefined;
    const prefix = `\n\n${label}:\n`;
    const available = remaining - prefix.length;
    const fitted = truncateOptionalSection(label, section, available);
    if (fitted.error) return fitted.error;
    const block = prefix + fitted.value;
    optionalPromptBlocks.push(block);
    remaining -= block.length;
    if (label === "Plan context and user constraints") {
      boundedContext = fitted.value;
    }
    if (fitted.truncated) truncatedSections.push(label);
    return undefined;
  };

  // Verified dependency evidence is more useful than general plan context.
  const dependencyError = appendOptional(
    "Verified dependency results; recheck source files when needed",
    (input.dependencyResults ?? []).filter(Boolean).join("\n\n"),
  );
  if (dependencyError) {
    return {
      ok: false,
      error: dependencyError,
      requiredChars: mandatory.length,
      maxChars,
    };
  }
  const contextError = appendOptional("Plan context and user constraints", input.context);
  if (contextError) {
    return {
      ok: false,
      error: contextError,
      requiredChars: mandatory.length,
      maxChars,
    };
  }

  const prompt = mandatory + optionalPromptBlocks.join("");
  return {
    ok: true,
    prompt,
    context: boundedContext,
    promptChars: prompt.length,
    truncatedSections,
  };
}
