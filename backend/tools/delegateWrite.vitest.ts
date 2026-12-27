import { describe, expect, test } from "vitest";

import { classifyMcpToolFailure } from "../context/mcp/mcpErrorClassification";
import { pendingDiffCount } from "../subagents/worktree";

import {
  delegateWriteImpl,
  normalizeDelegateWriteTasks,
  phaseCWriteConcurrency,
} from "./implementations/delegateWrite";

const one = { title: "Add file", prompt: "Create hello.txt" };

describe("normalizeDelegateWriteTasks", () => {
  test.each([
    ["tasks array", { tasks: [one] }],
    ["tasks single object", { tasks: one }],
    ["task object", { task: one }],
    ["task string", { task: "Create hello.txt" }],
    ["tasks string json", { tasks: JSON.stringify([one]) }],
    [
      "tasks escaped string",
      { tasks: '[{\\"title\\":\\"Add\\",\\"prompt\\":\\"Do it\\"}]' },
    ],
    ["top level title prompt", { title: "Add", prompt: "Create hello.txt" }],
    [
      "top level title description",
      { title: "Add", description: "Create hello.txt" },
    ],
    [
      "description alias in task",
      { tasks: [{ title: "Add", description: "Create hello.txt" }] },
    ],
  ])("accepts %s as exactly one task", (_name, args) => {
    expect(normalizeDelegateWriteTasks(args)).toHaveLength(1);
  });

  test("zero and two tasks stay zero and two, never dropped", () => {
    expect(normalizeDelegateWriteTasks({})).toHaveLength(0);
    expect(normalizeDelegateWriteTasks({ tasks: [] })).toHaveLength(0);
    expect(normalizeDelegateWriteTasks({ tasks: [one, one] })).toHaveLength(2);
  });
});

describe("delegate_write validation error", () => {
  const extras = {
    config: { experimental: { enableSubagentsPhaseB: true } },
    ide: { getWorkspaceDirs: async () => ["/tmp"] },
    llm: {},
  } as never;

  test("rejects 0 and 2 tasks before any state, with example and retry guidance", async () => {
    for (const args of [{}, { tasks: [one, one] }]) {
      await expect(delegateWriteImpl(args, extras)).rejects.toThrow(
        /Invalid arguments.*exactly one task.*No worker started and no files changed.*\{"tasks":\[\{"title":"\.\.\.","prompt":"\.\.\."\}\]\}.*later separate delegate_write call/s,
      );
    }
    expect(pendingDiffCount()).toBe(0);
  });

  test("classifies as VALIDATION_FAILED with state impact none", async () => {
    let message = "";
    try {
      await delegateWriteImpl({ tasks: [one, one] }, extras);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    const classification = classifyMcpToolFailure({
      serverId: "builtin",
      toolName: "delegate_write",
      label: "Tool",
      effect: "side-effecting",
      message,
    });
    expect(classification.code).toBe("VALIDATION_FAILED");
    expect(classification.stateImpact).toBe("none");
    expect(classification.guidance).toContain("Correct the arguments");
    expect(classification.guidance).not.toContain("UNKNOWN_FAILURE");
  });
});

describe("addendum 2 shapes and classification", () => {
  test.each([
    ["double encoded", { tasks: JSON.stringify(JSON.stringify([one])) }],
    ["code fenced", { tasks: "```json\n" + JSON.stringify([one]) + "\n```" }],
    ["prompt only", { prompt: "Create hello.txt" }],
    ["description only", { description: "Create hello.txt" }],
    ["instruction only", { instruction: "Create hello.txt" }],
    ["string item", { tasks: ["Create hello.txt"] }],
    ["description no title", { tasks: [{ description: "Create hello.txt" }] }],
    ["prompt no title", { tasks: [{ prompt: "Create hello.txt" }] }],
  ])("accepts %s", (_name, args) => {
    expect(normalizeDelegateWriteTasks(args)).toHaveLength(1);
  });

  test.each([
    "Invalid arguments: the arguments for delegate_write were not valid JSON, so it was not run and no state changed.",
    "`query` argument is required and must not be empty.",
    '"README.md" is not a supported image file. Use read_file for text files.',
  ])(
    "pre-execution validation classifies VALIDATION_FAILED none: %s",
    (message) => {
      const c = classifyMcpToolFailure({
        serverId: "builtin",
        toolName: "delegate_write",
        label: "Tool",
        effect: "side-effecting",
        message,
      });
      expect(c.code).toBe("VALIDATION_FAILED");
      expect(c.stateImpact).toBe("none");
    },
  );
});

describe("delegate_write approved write plan path (issue 25)", () => {
  const writePlan = {
    schemaVersion: 1,
    objective: "Fix the thing",
    subtasks: [
      {
        id: "inspect",
        objective: "Inspect",
        acceptanceCriteria: ["evidence"],
        dependencies: [],
        requiredReadCapabilities: ["read_file"],
        risk: "low",
        budget: { contextTokens: 8000, toolCalls: 8, timeSeconds: 60 },
      },
      {
        id: "patch",
        objective: "Patch",
        acceptanceCriteria: ["patched"],
        dependencies: ["inspect"],
        requiredReadCapabilities: ["read_file"],
        kind: "write",
        mode: "write",
        writeCapabilities: ["edit_file"],
        risk: "normal",
        budget: { contextTokens: 10000, toolCalls: 10, timeSeconds: 120 },
      },
    ],
  };
  const planExtras = (toast: string, planning = true) =>
    ({
      config: {
        experimental: {
          enableSubagentsPhaseB: true,
          enableDecompositionPlanning: planning,
        },
      },
      sessionId: "s1",
      toolCallId: `t-${Math.random()}`,
      abortSignal: new AbortController().signal,
      onPartialOutput: () => undefined,
      ide: {
        getWorkspaceDirs: async () => ["/tmp"],
        showToast: async () => toast,
      },
      llm: {
        title: "Fake Local",
        model: "fake",
        providerName: "ollama",
        apiBase: "http://localhost:11434",
      },
    }) as never;

  test("accepts exactly one Plan write task but starts zero workers when approval is denied", async () => {
    const singleWritePlan = {
      ...writePlan,
      subtasks: [{ ...writePlan.subtasks[1], dependencies: [] }],
    };
    const items = await delegateWriteImpl(
      { runId: "plan-write-single-task", attempt: 1, plan: singleWritePlan },
      planExtras("Deny"),
    );
    const parsed = JSON.parse(items[0].content);

    expect(parsed.status).toBe("blocked");
    expect(parsed.workersStarted).toBe(0);
    expect(parsed.notice).toContain("approval denied");
    expect(parsed.notice).not.toContain("plan invalid");
    expect(pendingDiffCount()).toBe(0);
  });

  test("denial starts zero workers", async () => {
    const items = await delegateWriteImpl(
      { plan: writePlan },
      planExtras("Deny"),
    );
    const parsed = JSON.parse(items[0].content);
    expect(parsed.status).toBe("blocked");
    expect(parsed.workersStarted).toBe(0);
    expect(parsed.notice).toContain("denied");
    expect(pendingDiffCount()).toBe(0);
  });

  test("planning flag off starts zero workers", async () => {
    const items = await delegateWriteImpl(
      { plan: writePlan },
      planExtras("Allow", false),
    );
    const parsed = JSON.parse(items[0].content);
    expect(parsed.workersStarted).toBe(0);
    expect(parsed.notice).toContain("disabled");
  });

  test("capability escalation in plan starts zero workers", async () => {
    const escalated = {
      ...writePlan,
      subtasks: [
        writePlan.subtasks[0],
        {
          ...writePlan.subtasks[1],
          writeCapabilities: ["run_terminal_command"],
        },
      ],
    };
    const items = await delegateWriteImpl(
      { plan: escalated },
      planExtras("Allow"),
    );
    const parsed = JSON.parse(items[0].content);
    expect(parsed.workersStarted).toBe(0);
    expect(parsed.notice).toContain("invalid");
    expect(pendingDiffCount()).toBe(0);
  });
});

describe("delegate_write approved plan integration (issue 25)", () => {
  test("approved plan writes only in worktree, main unchanged, pending diff stops sequence", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const { execFileSync } = await import("node:child_process");
    const { applyPendingDiff } = await import("../subagents/worktree");
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "write-plan-"));
    const repo = path.join(tmp, "repo");
    fs.mkdirSync(repo);
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: repo, encoding: "utf8" });
    git("init", "-q");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    fs.writeFileSync(path.join(repo, "a.txt"), "alpha\n");
    git("add", ".");
    git("commit", "-qm", "init");

    const submit = (summary: string, file: string) => ({
      tool: "submit_result",
      args: {
        summary,
        findings: [
          {
            claim: summary,
            evidence: [{ path: file, line: 1, observation: "seen" }],
          },
        ],
        filesRead: [file],
        blockers: [],
      },
    });
    const turns = [
      submit("Inspected a.txt", "a.txt"),
      {
        tool: "write_file",
        args: { filepath: "hello.txt", content: "hello\n" },
      },
      submit("Created hello.txt", "hello.txt"),
    ];
    let index = 0;
    let prompts = 0;
    const extras = {
      config: {
        experimental: {
          enableSubagentsPhaseB: true,
          enableDecompositionPlanning: true,
        },
      },
      sessionId: "s1",
      toolCallId: `t-${Date.now()}`,
      abortSignal: new AbortController().signal,
      onPartialOutput: () => undefined,
      ide: {
        getWorkspaceDirs: async () => [repo],
        readFile: async () => "alpha\n",
        showToast: async () => {
          prompts++;
          return "Allow";
        },
      },
      llm: {
        title: "Fake Local",
        model: "fake",
        providerName: "ollama",
        apiBase: "http://localhost:11434",
        contextLength: 32768,
        countTokens: (text: string) => Math.ceil(text.length / 4),
        async *streamChat() {
          const turn = turns[Math.min(index++, turns.length - 1)];
          yield {
            role: "assistant",
            content: "",
            toolCalls: [
              {
                id: `call-${index}`,
                type: "function",
                function: {
                  name: turn.tool,
                  arguments: JSON.stringify(turn.args),
                },
              },
            ],
          };
          return { role: "assistant", content: "" };
        },
      },
    } as never;
    const plan = {
      schemaVersion: 1,
      objective: "Add hello",
      subtasks: [
        {
          id: "inspect",
          objective: "Inspect a.txt",
          acceptanceCriteria: ["evidence"],
          dependencies: [],
          requiredReadCapabilities: ["read_file"],
          risk: "low",
          budget: { contextTokens: 8000, toolCalls: 8, timeSeconds: 60 },
        },
        {
          id: "patch",
          objective: "Create hello.txt",
          acceptanceCriteria: ["hello exists in worktree"],
          dependencies: ["inspect"],
          requiredReadCapabilities: ["read_file"],
          kind: "write",
          mode: "write",
          writeCapabilities: ["write_file"],
          risk: "normal",
          budget: { contextTokens: 10000, toolCalls: 10, timeSeconds: 120 },
        },
      ],
    };
    try {
      const items = await delegateWriteImpl({ plan }, extras);
      const parsed = JSON.parse(items[0].content);
      expect(prompts).toBe(1);
      expect(parsed.status).toBe("pending-diff");
      expect(parsed.workersStarted).toBe(2);
      expect(parsed.records[1].status).toBe("pending-diff");
      expect(
        parsed.records[1].diff.files.map((f: { path: string }) => f.path),
      ).toContain("hello.txt");
      // Main tree byte and status identical before human Apply.
      expect(fs.existsSync(path.join(repo, "hello.txt"))).toBe(false);
      expect(git("status", "--porcelain")).toBe("");
      expect(pendingDiffCount()).toBe(1);
      // Verification evidence bound to the exact diff, issue #26.
      const writeWorker = parsed.workers.find(
        (worker: { subtaskId?: string }) => worker.subtaskId === "patch",
      );
      expect(writeWorker.verificationOutcome).toBe("PASS");
      expect(
        writeWorker.checks.map(
          (check: { id: string; outcome: string }) =>
            `${check.id}:${check.outcome}`,
        ),
      ).toContain("diff-scope:PASS");
      expect(writeWorker.applyBlockedReason).toBeUndefined();
      // Human Apply is a separate action and only now mutates main.
      const applied = await applyPendingDiff(parsed.records[1].diffRunId);
      expect(applied.applied).toBe(true);
      expect(pendingDiffCount()).toBe(0);
      expect(fs.readFileSync(path.join(repo, "hello.txt"), "utf8")).toBe(
        "hello\n",
      );
      expect(git("status", "--porcelain")).toContain("hello.txt");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("Phase C writer capacity policy", () => {
  const sshModel = {
    title: "SSH model",
    model: "model-a",
    providerName: "ollama",
    apiBase: "http://127.0.0.1:11435",
    origin: "ssh",
    originName: "remote-host",
  };
  const config = (workerCapacity?: Record<string, unknown>) =>
    ({
      experimental: {
        enableSubagentsPhaseB: true,
        enableSubagentsPhaseC: true,
        subagentsMaxWriters: 3,
        workerCapacity,
      },
    }) as never;

  test("trusted SSH host capacity bounds writers independently of forwarded loopback URL", () => {
    expect(
      phaseCWriteConcurrency(
        sshModel as never,
        config({ providerConcurrencyLimit: 2 }),
        3,
      ),
    ).toBe(2);
  });

  test("SSH origin alone does not permit parallel writers", () => {
    expect(phaseCWriteConcurrency(sshModel as never, config(), 3)).toBe(1);
  });

  test("untrusted capacity values fail closed", () => {
    expect(
      phaseCWriteConcurrency(
        sshModel as never,
        config({ providerConcurrencyLimit: 0 }),
        3,
      ),
    ).toBe(1);
  });

  test("local models remain serial unless a measured override is configured", () => {
    const localModel = {
      ...sshModel,
      apiBase: "http://[::1]:11434",
      origin: undefined,
    };
    expect(
      phaseCWriteConcurrency(
        localModel as never,
        config({ providerConcurrencyLimit: 3 }),
        3,
      ),
    ).toBe(1);
    expect(
      phaseCWriteConcurrency(
        localModel as never,
        config({
          localConcurrencyOverride: 2,
          localOverrideMeasurementRef: "measurement:local-host",
        }),
        3,
      ),
    ).toBe(2);
  });

  test("cloud capacity is explicit and bounded by configured writer cap", () => {
    const cloudModel = {
      title: "Cloud model",
      model: "model-b",
      providerName: "custom-compatible",
      apiBase: "https://api.example.test/v1",
    };
    expect(
      phaseCWriteConcurrency(
        cloudModel as never,
        config({ providerConcurrencyLimit: 4 }),
        2,
      ),
    ).toBe(2);
  });

  test("missing or malformed model origin stays serial", () => {
    for (const llm of [
      { providerName: "ollama" },
      { providerName: "ollama", apiBase: "not a URL" },
    ]) {
      expect(
        phaseCWriteConcurrency(
          llm as never,
          config({ providerConcurrencyLimit: 3 }),
          3,
        ),
      ).toBe(1);
    }
  });

  test("rejects a batch larger than trusted host capacity before starting any worker", async () => {
    const extras = {
      config: config({ providerConcurrencyLimit: 1 }),
      llm: sshModel,
    } as never;
    await expect(
      delegateWriteImpl({ tasks: [one, one] }, extras),
    ).rejects.toThrow(
      /trusted capacity for only 1 concurrent writer.*configured writer cap: 3.*Settings > Experimental/,
    );
    expect(pendingDiffCount()).toBe(0);
  });
});
