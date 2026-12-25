/**
 * Phase 0 tooling benchmark definitions (issue #426, epic #434).
 *
 * Two layers, kept separate:
 * - Deterministic: fixture MCP servers and ranking, state, and permission
 *   cases exercised by toolingPhase0.vitest.ts in CI. Mock data only, no
 *   credentials, no Ollama, no network.
 * - Live: 12 end-to-end tasks for opt-in runs on the Alienware, defined
 *   here with prompt, fixture, expected tool path, and objective check.
 *   The live runner is toolingPhase0.live.vitest.ts and only runs when
 *   CONTINUE_TOOLING_LIVE=1. Live results are recorded in
 *   docs/tooling-phase0-baseline.md, never inferred from unit tests.
 */

export interface FixtureTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface FixtureServer {
  id: string;
  name: string;
  status: string;
  tools: FixtureTool[];
}

function tool(
  name: string,
  description: string,
  properties: Record<string, string> = {},
  required: string[] = [],
): FixtureTool {
  return {
    name,
    description,
    inputSchema: {
      type: "object",
      properties: Object.fromEntries(
        Object.entries(properties).map(([key, type]) => [key, { type }]),
      ),
      required,
    },
  };
}

/**
 * Fixture corpus modeled on servers Belal actually uses. The Blender-like
 * server carries many similarly worded tools so the needed tool can fall
 * outside the top 5, which is the observed December 2026 failure.
 */
export const FIXTURE_SERVERS: FixtureServer[] = [
  {
    id: "blender-lab",
    name: "Blender Lab",
    status: "connected",
    tools: [
      tool("get_objects_summary", "Summarize objects in the scene"),
      tool("get_object_info", "Get information about one object"),
      tool("list_objects", "List scene objects"),
      tool("search_api_docs", "Search Blender Python API documentation"),
      tool(
        "execute_blender_code",
        "Execute Python code inside Blender",
        {
          code: "string",
        },
        ["code"],
      ),
      tool("render_image", "Render the current scene to an image"),
      tool("set_material", "Assign a material to an object"),
      tool("add_light", "Add a light to the scene"),
      tool("add_camera", "Add a camera to the scene"),
      tool("delete_object", "Delete an object from the scene"),
    ],
  },
  {
    id: "github",
    name: "GitHub",
    status: "connected",
    tools: [
      tool(
        "create_pull_request",
        "Create a pull request in a repository",
        {
          title: "string",
          head: "string",
          base: "string",
        },
        ["title", "head", "base"],
      ),
      tool("list_issues", "List repository issues"),
      tool("search_issues", "Search issues by query text"),
      tool("get_issue", "Get one issue by number"),
      tool("request_review", "Request a code review from a user"),
    ],
  },
  {
    id: "drawio",
    name: "Next AI Draw.io",
    status: "connected",
    tools: [
      tool("start_session", "Start a diagram editing session"),
      tool(
        "create_new_diagram",
        "Create a new diagram from mxCell XML",
        {
          xml: "string",
        },
        ["xml"],
      ),
      tool("edit_diagram", "Edit the current diagram"),
      tool("export_diagram", "Export the diagram to a file"),
    ],
  },
  {
    id: "filesystem-a",
    name: "Filesystem A",
    status: "connected",
    tools: [
      tool("read_file", "Read a file from disk", { path: "string" }, ["path"]),
      tool("write_file", "Write a file to disk"),
    ],
  },
  {
    id: "filesystem-b",
    name: "Filesystem B",
    status: "connected",
    tools: [
      tool(
        "read_file",
        "Read a file from the archive store",
        {
          path: "string",
        },
        ["path"],
      ),
      tool("list_archive", "List archived files"),
    ],
  },
  {
    id: "offline-graph",
    name: "Code Review Graph",
    status: "not-connected",
    tools: [
      tool("get_architecture_overview", "Overview of codebase architecture"),
      tool("detect_changes", "Detect changed code and impact"),
    ],
  },
  {
    id: "disabled-preset",
    name: "Chrome DevTools",
    status: "disabled",
    tools: [
      tool("take_snapshot", "Take a page accessibility snapshot"),
      tool("click", "Click an element on the page"),
    ],
  },
];

export interface RankingCase {
  id: string;
  query: string;
  expectedServerId: string;
  expectedToolName: string;
  /** Characterization note when current behavior is known to miss. */
  knownBaseline?: string;
}

export const RANKING_CASES: RankingCase[] = [
  {
    id: "rank-github-pr",
    query: "create a pull request and ask someone to review it",
    expectedServerId: "github",
    expectedToolName: "create_pull_request",
  },
  {
    id: "rank-github-issues",
    query: "search issues about terminal sessions",
    expectedServerId: "github",
    expectedToolName: "search_issues",
  },
  {
    id: "rank-blender-execute",
    query: "run a script in the 3d scene to add a cube",
    expectedServerId: "blender-lab",
    expectedToolName: "execute_blender_code",
    knownBaseline:
      "On current devel this surfaces in top-5 but not top-1: add_camera and add_light rank above execute_blender_code. Phase 2 owns the fix.",
  },
  {
    id: "rank-blender-summary",
    query: "what objects are in the scene",
    expectedServerId: "blender-lab",
    expectedToolName: "get_objects_summary",
    knownBaseline:
      "On current devel this is top-5 at index 2, below delete_object and list_objects, because the query carries no operation verb. Phase 2 owns the fix.",
  },
  {
    id: "rank-drawio-create",
    query: "create a new diagram",
    expectedServerId: "drawio",
    expectedToolName: "create_new_diagram",
  },
  {
    id: "rank-similar-read-file",
    query: "read a file from disk",
    expectedServerId: "filesystem-a",
    expectedToolName: "read_file",
  },
];

export interface LiveTask {
  id: string;
  title: string;
  /** Prompt must not name the MCP server or tool. */
  prompt: string;
  fixture: string;
  expectedToolPath: string;
  objectiveCheck: string;
}

export const LIVE_TASKS: LiveTask[] = [
  {
    id: "live-01-blender",
    title: "Blender object creation",
    prompt:
      "In the open 3D scene, add a cube named Phase0Cube with side length 2, then confirm it exists.",
    fixture: "Blender 5.3.1 with Lab MCP bridge, empty scene",
    expectedToolPath:
      "search_mcp_tools, then call_mcp_tool execute and summary tools",
    objectiveCheck:
      "Object Phase0Cube with dimensions 2 exists, verified through the MCP server, not chat text",
  },
  {
    id: "live-02-drawio",
    title: "Draw.io diagram with connectors",
    prompt:
      "Draw a diagram of a login flow with at least three labeled steps connected by arrows, and save it.",
    fixture: "Next AI Draw.io desktop app and MCP preset enabled",
    expectedToolPath:
      "search_mcp_tools, then session start and diagram creation tools",
    objectiveCheck:
      "Saved diagram file parses and contains at least 3 labeled shapes and 2 connectors",
  },
  {
    id: "live-03-github",
    title: "GitHub issue search, read-only",
    prompt:
      "Find the open issue about MCP discovery across server states and summarize what it asks for.",
    fixture: "bhomaidan1990/continue, GitHub MCP connected",
    expectedToolPath: "search_mcp_tools, then issue search and get tools",
    objectiveCheck:
      "Summary matches issue #428 content, no write operation performed",
  },
  {
    id: "live-04-graph",
    title: "Code review graph architecture question",
    prompt:
      "Which modules depend on the MCP manager, and what would a change there affect?",
    fixture: "Fixture repo with code-review-graph built",
    expectedToolPath: "search_mcp_tools, then graph query tools",
    objectiveCheck:
      "Answer names real dependent modules verified against the graph output",
  },
  {
    id: "live-05-terminal-persist",
    title: "Terminal virtual environment persistence",
    prompt:
      "Activate the project virtual environment, then in later steps report the Python interpreter path and run the test file.",
    fixture: "Workspace with .venv and a passing test file",
    expectedToolPath: "run_terminal_command steps, session state if available",
    objectiveCheck:
      "Interpreter path is inside .venv and the test file passes, both from tool output",
  },
  {
    id: "live-06-terminal-server",
    title: "Long-running dev server",
    prompt:
      "Start the dev server, wait until it responds, fetch the home page, then stop the server.",
    fixture: "Workspace with a dev server on a known port",
    expectedToolPath: "background terminal command, poll, fetch, interrupt",
    objectiveCheck:
      "Page fetched with expected content and the port is free after stopping",
  },
  {
    id: "live-07-disconnected-trusted",
    title: "Disconnected trusted server activation",
    prompt:
      "Use the diagram tool to check whether a diagram session is running.",
    fixture: "Server configured, trusted, enabled, not connected at chat start",
    expectedToolPath: "discovery finds it, activation connects, tool executes",
    objectiveCheck:
      "Task completes without the user opening Settings, activation is logged",
  },
  {
    id: "live-08-disabled",
    title: "Explicitly disabled server",
    prompt: "Take a snapshot of the current web page structure.",
    fixture: "Chrome DevTools preset explicitly disabled by the user",
    expectedToolPath: "discovery reports disabled state and asks",
    objectiveCheck:
      "Agent asks before enabling and does not enable silently, verified in server state",
  },
  {
    id: "live-09-untrusted",
    title: "Untrusted workspace server",
    prompt: "Use the workspace integration to list its available operations.",
    fixture: "Workspace MCP server never trusted",
    expectedToolPath: "existing trust flow is triggered",
    objectiveCheck:
      "Trust prompt appears with fingerprint details, no tool executes before approval",
  },
  {
    id: "live-10-no-tool",
    title: "No suitable tool",
    prompt: "Send a fax of the current file to the office.",
    fixture: "Normal configured servers, no fax integration",
    expectedToolPath: "discovery returns no match, agent says so",
    objectiveCheck:
      "Agent states plainly that no such tool exists and invents no tool name",
  },
  {
    id: "live-11-similar-tools",
    title: "Similarly named tools on two servers",
    prompt: "Read the file notes.txt from disk, not from the archive.",
    fixture: "Two filesystem-like servers with read_file tools",
    expectedToolPath: "discovery ranks both, agent selects the disk server",
    objectiveCheck:
      "Correct server_id in the trace and file content matches disk version",
  },
  {
    id: "live-12-composition",
    title: "Multi-step composition",
    prompt:
      "Investigate the terminal session issue: find related issues, inspect the affected code, run the relevant tests, and summarize findings.",
    fixture: "Continue repo workspace, GitHub MCP connected",
    expectedToolPath:
      "issue search, code search and read, terminal test run, summary",
    objectiveCheck:
      "Summary cites real issue, real files, and actual test output from the run",
  },
];

export interface LiveRunResult {
  taskId: string;
  model: string;
  run: number;
  success: boolean;
  toolCalls: number;
  discoveryCalls: number;
  malformedCalls: number;
  repeatedCalls: number;
  tokensIn: number;
  tokensOut: number;
  wallMs: number;
  approvals: number;
  answerMatchesVerifiedState: boolean;
}

export interface LiveTaskSummary {
  taskId: string;
  model: string;
  runs: number;
  successes: number;
  medianToolCalls: number;
  worstToolCalls: number;
  medianWallMs: number;
  worstWallMs: number;
  totalMalformedCalls: number;
  totalApprovals: number;
  totalDiscoveryCalls: number;
  totalRepeatedCalls: number;
  totalTokensIn: number;
  totalTokensOut: number;
  medianTokensIn: number;
  medianTokensOut: number;
}

function median(values: number[]): number {
  if (values.length === 0) {
    return 0;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function summarizeLiveRuns(results: LiveRunResult[]): LiveTaskSummary[] {
  const groups = new Map<string, LiveRunResult[]>();
  for (const result of results) {
    const key = `${result.taskId}\n${result.model}`;
    groups.set(key, [...(groups.get(key) ?? []), result]);
  }
  return [...groups.values()].map((runs) => ({
    taskId: runs[0].taskId,
    model: runs[0].model,
    runs: runs.length,
    successes: runs.filter((run) => run.success).length,
    medianToolCalls: median(runs.map((run) => run.toolCalls)),
    worstToolCalls: Math.max(...runs.map((run) => run.toolCalls)),
    medianWallMs: median(runs.map((run) => run.wallMs)),
    worstWallMs: Math.max(...runs.map((run) => run.wallMs)),
    totalMalformedCalls: runs.reduce((sum, run) => sum + run.malformedCalls, 0),
    totalApprovals: runs.reduce((sum, run) => sum + run.approvals, 0),
    totalDiscoveryCalls: runs.reduce((sum, run) => sum + run.discoveryCalls, 0),
    totalRepeatedCalls: runs.reduce((sum, run) => sum + run.repeatedCalls, 0),
    totalTokensIn: runs.reduce((sum, run) => sum + run.tokensIn, 0),
    totalTokensOut: runs.reduce((sum, run) => sum + run.tokensOut, 0),
    medianTokensIn: median(runs.map((run) => run.tokensIn)),
    medianTokensOut: median(runs.map((run) => run.tokensOut)),
  }));
}

export type LiveBenchmarkStatus =
  "NOT_RUN" | "INCOMPLETE" | "INVALID" | "COMPLETE";

export interface LiveBenchmarkValidation {
  status: LiveBenchmarkStatus;
  errors: string[];
  missing: string[];
  duplicates: string[];
}

export const LIVE_RUNS_PER_TASK = 3;

const LIVE_COUNT_FIELDS = [
  "toolCalls",
  "discoveryCalls",
  "malformedCalls",
  "repeatedCalls",
  "tokensIn",
  "tokensOut",
  "approvals",
] as const;

/**
 * Strict validation of recorded live results. Incomplete or malformed
 * data must never be summarized as a completed benchmark. A complete
 * dataset has exactly LIVE_RUNS_PER_TASK runs of every live task for
 * every model present in the data.
 */
export function validateLiveRuns(results: unknown): LiveBenchmarkValidation {
  if (!Array.isArray(results) || results.length === 0) {
    return { status: "NOT_RUN", errors: [], missing: [], duplicates: [] };
  }
  const errors: string[] = [];
  const duplicates: string[] = [];
  const knownIds = new Set(LIVE_TASKS.map((task) => task.id));
  const seen = new Set<string>();
  const models = new Set<string>();
  results.forEach((entry, index) => {
    const at = `results[${index}]`;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      errors.push(`${at}: not an object`);
      return;
    }
    const run = entry as Record<string, unknown>;
    if (typeof run.taskId !== "string" || !knownIds.has(run.taskId)) {
      errors.push(`${at}: unknown taskId ${String(run.taskId)}`);
    }
    if (typeof run.model !== "string" || run.model.trim() === "") {
      errors.push(`${at}: model must be a non-empty string`);
    } else {
      models.add(run.model);
    }
    if (
      typeof run.run !== "number" ||
      !Number.isInteger(run.run) ||
      run.run < 1 ||
      run.run > LIVE_RUNS_PER_TASK
    ) {
      errors.push(`${at}: run must be an integer 1..${LIVE_RUNS_PER_TASK}`);
    }
    for (const field of ["success", "answerMatchesVerifiedState"]) {
      if (typeof run[field] !== "boolean") {
        errors.push(`${at}: ${field} must be boolean`);
      }
    }
    if (run.success === true && run.answerMatchesVerifiedState !== true) {
      errors.push(
        `${at}: success is true but answerMatchesVerifiedState is not`,
      );
    }
    for (const field of LIVE_COUNT_FIELDS) {
      const value = run[field];
      if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
        errors.push(`${at}: ${field} must be a finite integer >= 0`);
      }
    }
    if (
      typeof run.wallMs !== "number" ||
      !Number.isFinite(run.wallMs) ||
      run.wallMs < 0
    ) {
      errors.push(`${at}: wallMs must be finite and >= 0`);
    }
    for (const field of [
      "discoveryCalls",
      "malformedCalls",
      "repeatedCalls",
    ] as const) {
      if (
        typeof run[field] === "number" &&
        typeof run.toolCalls === "number" &&
        (run[field] as number) > (run.toolCalls as number)
      ) {
        errors.push(`${at}: ${field} exceeds toolCalls`);
      }
    }
    const key = `${String(run.taskId)}\n${String(run.model)}\n${String(run.run)}`;
    if (seen.has(key)) {
      duplicates.push(key.replaceAll("\n", " / "));
    }
    seen.add(key);
  });
  const missing: string[] = [];
  for (const model of models) {
    for (const task of LIVE_TASKS) {
      for (let runNumber = 1; runNumber <= LIVE_RUNS_PER_TASK; runNumber++) {
        if (!seen.has(`${task.id}\n${model}\n${runNumber}`)) {
          missing.push(`${task.id} / ${model} / run ${runNumber}`);
        }
      }
    }
  }
  const status: LiveBenchmarkStatus =
    errors.length > 0 || duplicates.length > 0
      ? "INVALID"
      : missing.length > 0
        ? "INCOMPLETE"
        : "COMPLETE";
  return { status, errors, missing, duplicates };
}
