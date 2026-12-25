import { describe, expect, it } from "vitest";
import {
  clearToolingTrace,
  listToolingTrace,
} from "../diagnostics/toolingTrace";
import { runTerminalCommandImpl } from "../tools/implementations/runTerminalCommand";
import { searchMcpToolsImpl } from "../tools/implementations/searchMcpTools";
import { evaluateTerminalCommandSecurity } from "../tools/terminalSecurity/evaluateTerminalCommandSecurity";
import {
  FIXTURE_SERVERS,
  LIVE_TASKS,
  LIVE_RUNS_PER_TASK,
  LiveRunResult,
  RANKING_CASES,
  summarizeLiveRuns,
  validateLiveRuns,
} from "./toolingPhase0";

function extras() {
  return { config: { mcpServerStatuses: FIXTURE_SERVERS } } as any;
}

async function discover(query: string) {
  const results = await searchMcpToolsImpl({ query }, extras());
  try {
    return JSON.parse(results[0].content).tools as Array<{
      server_id: string;
      tool_name: string;
    }>;
  } catch {
    return [];
  }
}

describe("tooling Phase 0 deterministic benchmark", () => {
  it("ranking fixture: top-5 and top-1, known baseline miss only", async () => {
    // Deterministic discovery-unit benchmark only. This measures lexical
    // ranking of searchMcpToolsImpl on fixtures, not end-to-end agent
    // behavior. Live GUI tasks measure the agent.
    const top5Misses: string[] = [];
    const top1Misses: string[] = [];
    for (const rankingCase of RANKING_CASES) {
      const tools = await discover(rankingCase.query);
      const order = tools
        .map((candidate) => `${candidate.server_id}/${candidate.tool_name}`)
        .join(" | ");
      const hitIndex = tools.findIndex(
        (candidate) =>
          candidate.server_id === rankingCase.expectedServerId &&
          candidate.tool_name === rankingCase.expectedToolName,
      );
      if (hitIndex === -1) {
        top5Misses.push(rankingCase.id);
      }
      if (hitIndex !== 0) {
        top1Misses.push(rankingCase.id);
      }
      if (!rankingCase.knownBaseline) {
        // Every previously passing case must stay top-1. Candidate order
        // in the message makes a regression diagnosable.
        expect(hitIndex, `${rankingCase.id} order: ${order}`).toBe(0);
      }
    }
    // Characterization of current devel, not aspiration: every case is
    // in top-5, and only the two documented cases miss top-1. Phase 2
    // must shrink this list, never grow it.
    expect(top5Misses).toEqual([]);
    expect(top1Misses).toEqual([
      "rank-blender-execute",
      "rank-blender-summary",
    ]);
  });

  it("state fixture: disconnected and disabled servers are visible but not usable now", async () => {
    // Current devel discovery (issue #428) advertises every configured
    // server with its state and reason. Nothing is silently enabled:
    // non-connected candidates carry usable_now false.
    const graphTools = (await discover(
      "architecture overview of the codebase",
    )) as Array<Record<string, unknown>>;
    const graph = graphTools.find(
      (candidate) => candidate.server_id === "offline-graph",
    );
    expect(graph).toMatchObject({
      server_state: "disconnected",
      usable_now: false,
    });
    expect(String(graph?.reason)).toContain("not connected");
    const snapshotTools = (await discover("take a page snapshot")) as Array<
      Record<string, unknown>
    >;
    const snapshot = snapshotTools.find(
      (candidate) => candidate.server_id === "disabled-preset",
    );
    expect(snapshot).toMatchObject({
      server_state: "disabled",
      usable_now: false,
    });
    expect(String(snapshot?.reason)).toContain("disabled");
  });

  it("discovery records a trace event with server states and scores", async () => {
    clearToolingTrace();
    await discover("create a pull request");
    const events = listToolingTrace();
    expect(events).toHaveLength(1);
    expect(events[0].kind).toBe("mcp_discovery");
    expect(events[0].serverStates?.connected).toBeGreaterThan(0);
    expect(events[0].serverStates?.disabled).toBe(1);
    expect(events[0].candidates?.[0].toolName).toBe("create_pull_request");
    expect(JSON.stringify(events[0])).not.toContain("description");
  });

  it("permission fixture: terminal security decisions are characterized", () => {
    expect(
      evaluateTerminalCommandSecurity("allowedWithoutPermission", "ls -la"),
    ).toBe("allowedWithoutPermission");
    expect(
      evaluateTerminalCommandSecurity(
        "allowedWithoutPermission",
        "rm -rf /tmp/example",
      ),
    ).not.toBe("allowedWithoutPermission");
    expect(evaluateTerminalCommandSecurity("disabled", "ls")).toBe("disabled");
  });

  it("live task definitions are complete and prompts hide server names", () => {
    expect(LIVE_TASKS).toHaveLength(12);
    for (const task of LIVE_TASKS) {
      expect(task.prompt.length).toBeGreaterThan(10);
      expect(task.fixture).toBeTruthy();
      expect(task.expectedToolPath).toBeTruthy();
      expect(task.objectiveCheck).toBeTruthy();
      expect(task.prompt.toLowerCase()).not.toContain("search_mcp_tools");
      expect(task.prompt.toLowerCase()).not.toContain("call_mcp_tool");
    }
    expect(new Set(LIVE_TASKS.map((task) => task.id)).size).toBe(12);
  });

  it("live summary reports median and worst case per task and model", () => {
    const summary = summarizeLiveRuns([
      {
        taskId: "live-01-blender",
        model: "lfm3-coder-32k",
        run: 1,
        success: true,
        toolCalls: 4,
        discoveryCalls: 1,
        malformedCalls: 0,
        repeatedCalls: 0,
        tokensIn: 100,
        tokensOut: 50,
        wallMs: 1000,
        approvals: 1,
        answerMatchesVerifiedState: true,
      },
      {
        taskId: "live-01-blender",
        model: "lfm3-coder-32k",
        run: 2,
        success: false,
        toolCalls: 12,
        discoveryCalls: 5,
        malformedCalls: 3,
        repeatedCalls: 2,
        tokensIn: 300,
        tokensOut: 90,
        wallMs: 9000,
        approvals: 2,
        answerMatchesVerifiedState: false,
      },
      {
        taskId: "live-01-blender",
        model: "lfm3-coder-32k",
        run: 3,
        success: true,
        toolCalls: 6,
        discoveryCalls: 2,
        malformedCalls: 1,
        repeatedCalls: 0,
        tokensIn: 150,
        tokensOut: 60,
        wallMs: 3000,
        approvals: 1,
        answerMatchesVerifiedState: true,
      },
    ]);
    expect(summary).toHaveLength(1);
    expect(summary[0]).toMatchObject({
      runs: 3,
      successes: 2,
      medianToolCalls: 6,
      worstToolCalls: 12,
      medianWallMs: 3000,
      worstWallMs: 9000,
      totalMalformedCalls: 4,
      totalApprovals: 4,
      totalDiscoveryCalls: 8,
      totalRepeatedCalls: 2,
      totalTokensIn: 550,
      totalTokensOut: 200,
      medianTokensIn: 150,
      medianTokensOut: 60,
    });
  });

  it("live validation: NOT_RUN, INCOMPLETE, INVALID, COMPLETE", () => {
    const base: LiveRunResult = {
      taskId: LIVE_TASKS[0].id,
      model: "m1",
      run: 1,
      success: true,
      toolCalls: 2,
      discoveryCalls: 1,
      malformedCalls: 0,
      repeatedCalls: 0,
      tokensIn: 10,
      tokensOut: 5,
      wallMs: 100,
      approvals: 0,
      answerMatchesVerifiedState: true,
    };
    expect(validateLiveRuns(undefined).status).toBe("NOT_RUN");
    expect(validateLiveRuns([]).status).toBe("NOT_RUN");
    expect(validateLiveRuns("nope").status).toBe("NOT_RUN");

    const incomplete = validateLiveRuns([base]);
    expect(incomplete.status).toBe("INCOMPLETE");
    expect(incomplete.missing.length).toBe(
      LIVE_TASKS.length * LIVE_RUNS_PER_TASK - 1,
    );

    const duplicate = validateLiveRuns([base, { ...base }]);
    expect(duplicate.status).toBe("INVALID");
    expect(duplicate.duplicates).toHaveLength(1);

    for (const bad of [
      { ...base, taskId: "unknown-task" },
      { ...base, model: " " },
      { ...base, run: 0 },
      { ...base, run: LIVE_RUNS_PER_TASK + 1 },
      { ...base, tokensIn: -1 },
      { ...base, wallMs: Number.NaN },
      { ...base, wallMs: Number.POSITIVE_INFINITY },
      { ...base, success: true, answerMatchesVerifiedState: false },
      { ...base, discoveryCalls: 99 },
      { ...base, toolCalls: 1.5 },
    ]) {
      expect(validateLiveRuns([bad]).status).toBe("INVALID");
    }

    const complete: LiveRunResult[] = [];
    for (const task of LIVE_TASKS) {
      for (let run = 1; run <= LIVE_RUNS_PER_TASK; run++) {
        complete.push({ ...base, taskId: task.id, run });
      }
    }
    const validated = validateLiveRuns(complete);
    expect(validated.status).toBe("COMPLETE");
    expect(validated.errors).toEqual([]);
    expect(validated.missing).toEqual([]);
    // Removing one run makes the same dataset incomplete, not complete.
    expect(validateLiveRuns(complete.slice(1)).status).toBe("INCOMPLETE");
  });

  it("terminal trace records start and completion, never text or output", async () => {
    clearToolingTrace();
    const extras = {
      ide: {
        getIdeInfo: async () => ({ remoteName: "local" }),
        getWorkspaceDirs: async () => ["file:///tmp"],
      },
      toolCallId: "trace-test",
    } as any;
    await runTerminalCommandImpl(
      { command: "echo trace-secret-output", waitForCompletion: true },
      extras,
    );
    await runTerminalCommandImpl(
      { command: "exit 3", waitForCompletion: true },
      extras,
    );
    const events = listToolingTrace().filter(
      (event) => event.kind === "terminal_command",
    );
    expect(events.map((event) => event.resultClass)).toEqual([
      "local_started",
      "local_completed",
      "local_started",
      "local_failed",
    ]);
    expect(events[1].exitCode).toBe(0);
    expect(events[1].durationMs).toBeGreaterThanOrEqual(0);
    expect(events[3].exitCode).toBe(3);
    expect(JSON.stringify(events)).not.toContain("trace-secret-output");
    expect(JSON.stringify(events)).not.toContain("echo");
  });
});
