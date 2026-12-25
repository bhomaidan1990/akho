export type Claim = "done" | "not done" | "none";

export interface RunResult {
  task: string;
  mode: string;
  repeat: number;
  passed: boolean;
  reason?: string;
  claim: Claim;
  stop: string;
  promptTokens: number;
  completionTokens: number;
  requests: number;
  toolCalls: number;
  deniedCalls: number;
  changedLines: number;
  seconds: number;
}

export function readClaim(answer: string): Claim {
  if (/\bnot done\W*$/i.test(answer)) return "not done";
  return /\bdone\W*$/i.test(answer) ? "done" : "none";
}

export interface SavedResults {
  settings: Record<string, string | number>;
  results: RunResult[];
}

export function failureClass(run: RunResult): string {
  if (run.passed) return "none";
  if (run.stop === "timeout" || run.stop === "no plan") return run.stop;
  if (run.stop.startsWith("error")) return "error";
  if (run.claim === "done") return "false completion";
  if (run.deniedCalls) return "denied call";
  if (run.mode !== "raw" && !run.toolCalls) return "no tool call";
  return "wrong result";
}

export function summarize(runs: RunResult[]) {
  const taskIds = [...new Set(runs.map((run) => run.task))];
  const mean = (value: (run: RunResult) => number) =>
    runs.reduce((sum, run) => sum + value(run), 0) / runs.length;
  return {
    runs: runs.length,
    successRate: mean((run) => Number(run.passed)),
    consistency:
      taskIds.filter((id) => runs.every((run) => run.task !== id || run.passed))
        .length / taskIds.length,
    falseCompletionRate: mean((run) =>
      Number(run.claim === "done" && !run.passed),
    ),
    promptTokens: mean((run) => run.promptTokens),
    completionTokens: mean((run) => run.completionTokens),
    toolCalls: mean((run) => run.toolCalls),
    changedLines: mean((run) => run.changedLines),
    seconds: mean((run) => run.seconds),
  };
}

const percent = (value: number) => `${Math.round(value * 100)}%`;

function table(header: string[], rows: (string | number)[][]): string {
  return [header, header.map(() => "---"), ...rows]
    .map((row) => `| ${row.join(" | ")} |`)
    .join("\n");
}

export function renderReport(
  settings: Record<string, string | number>,
  runs: RunResult[],
): string {
  const modes = [...new Set(runs.map((run) => run.mode))];
  const taskIds = [...new Set(runs.map((run) => run.task))];
  return [
    `# Agent baseline: ${settings.model}`,
    table(["Setting", "Value"], Object.entries(settings)),
    "## Summary",
    "Token, tool call, changed line and time values are means per run.",
    table(
      [
        "Mode",
        "Runs",
        "Success",
        "Consistency",
        "False completion",
        "Input tokens",
        "Output tokens",
        "Tool calls",
        "Changed lines",
        "Seconds",
      ],
      modes.map((mode) => {
        const summary = summarize(runs.filter((run) => run.mode === mode));
        return [
          mode,
          summary.runs,
          percent(summary.successRate),
          percent(summary.consistency),
          percent(summary.falseCompletionRate),
          Math.round(summary.promptTokens),
          Math.round(summary.completionTokens),
          summary.toolCalls.toFixed(1),
          summary.changedLines.toFixed(1),
          summary.seconds.toFixed(1),
        ];
      }),
    ),
    "## Passed runs per task",
    table(
      ["Task", ...modes],
      taskIds.map((id) => [
        id,
        ...modes.map((mode) => {
          const matching = runs.filter(
            (run) => run.task === id && run.mode === mode,
          );
          return `${matching.filter((run) => run.passed).length}/${matching.length}`;
        }),
      ]),
    ),
    "## How runs stopped",
    table(
      ["Mode", "Stop", "Runs"],
      modes.flatMap((mode) =>
        Object.entries(
          Object.groupBy(
            runs.filter((run) => run.mode === mode),
            (run) => run.stop,
          ),
        ).map(([stop, matching]) => [mode, stop, matching!.length]),
      ),
    ),
    "## Failure classes",
    table(
      ["Mode", "Class", "Runs"],
      modes.flatMap((mode) =>
        Object.entries(
          Object.groupBy(
            runs.filter((run) => run.mode === mode && !run.passed),
            failureClass,
          ),
        ).map(([name, matching]) => [mode, name, matching!.length]),
      ),
    ),
    "",
  ].join("\n\n");
}

export function renderComparison(saved: SavedResults[]): string {
  const columns = [
    "release",
    "commit",
    "model",
    "context length",
    "lean change rules",
    "ast-grep",
  ];
  return [
    "# Agent benchmark comparison",
    "Compare rows only when their task counts match.",
    table(
      [
        ...columns,
        "Mode",
        "Tasks",
        "Runs",
        "Success",
        "False completion",
        "Input tokens",
        "Output tokens",
        "Tool calls",
        "Seconds",
      ],
      saved.flatMap(({ settings, results }) =>
        Object.entries(Object.groupBy(results, (run) => run.mode)).map(
          ([mode, runs]) => {
            const summary = summarize(runs!);
            return [
              ...columns.map((column) => settings[column] ?? "unknown"),
              mode,
              new Set(runs!.map((run) => run.task)).size,
              summary.runs,
              percent(summary.successRate),
              percent(summary.falseCompletionRate),
              Math.round(summary.promptTokens),
              Math.round(summary.completionTokens),
              summary.toolCalls.toFixed(1),
              summary.seconds.toFixed(1),
            ];
          },
        ),
      ),
    ),
    "",
  ].join("\n\n");
}
