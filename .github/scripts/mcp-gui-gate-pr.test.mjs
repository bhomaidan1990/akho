import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { checkMcpGuiGatePr } from "./mcp-gui-gate-pr.mjs";

const HEAD = "0123456789abcdef0123456789abcdef01234567";
const MCP_FILE = "backend/context/mcp/mcpLoopRecovery.ts";

function row(scenario, overrides = {}) {
  const cells = {
    scenario,
    model: "LFM-3 Coder Claude Distill F16",
    context: "32768",
    server: "drawio",
    tool: "create_diagram",
    attempts: "2",
    seconds: "42",
    approvals: "1",
    result: "PASS",
    evidence: "diagram.drawio shapes=2 connectors=1 screenshot-a.png",
    ...overrides,
  };
  return `| ${cells.scenario} | ${cells.model} | ${cells.context} | ${cells.server} | ${cells.tool} | ${cells.attempts} | ${cells.seconds} | ${cells.approvals} | ${cells.result} | ${cells.evidence} |`;
}

function body(overrides = {}) {
  const {
    declaration = "- [x] This PR touches one of those areas and carries the `mcp-live-gate` label.",
    gateHead = `Gate head: ${HEAD}`,
    rows = [
      row("A: Draw.io success"),
      row("B: Draw.io invalid call", {
        tool: "start_session",
        attempts: "1",
        seconds: "20",
        approvals: "0",
        evidence: "blocked before approval screenshot-b.png",
      }),
      row("C: non-Draw.io MCP call", {
        server: "code-review-graph",
        tool: "get_graph_stats",
        attempts: "1",
        seconds: "10",
        approvals: "0",
        evidence: "nodes and edges reported screenshot-c.png",
      }),
    ],
  } = overrides;
  return [
    "## Summary",
    "",
    "Fixture.",
    "",
    "## MCP live GUI gate declaration",
    "",
    "- [ ] This PR does not touch MCP discovery, validation, classification,",
    "      guidance, recovery, or capability policy. The gate does not apply.",
    declaration,
    "",
    gateHead,
    "",
    "| Scenario | Model | Context | Server | Tool | Attempts | Seconds | Approval count | Result | Evidence |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ...rows,
    "",
  ].join("\n");
}

function check(overrides = {}) {
  return checkMcpGuiGatePr({
    body: body(),
    labels: ["mcp-live-gate"],
    draft: false,
    headSha: HEAD,
    changedFiles: [MCP_FILE],
    ...overrides,
  });
}

function errorsText(result) {
  return result.errors.join("\n");
}

describe("MCP GUI gate PR compliance", () => {
  it("passes a ready PR with all scenarios PASS", () => {
    const result = check();
    assert.equal(result.applicable, true);
    assert.deepEqual(result.errors, []);
    assert.equal(result.ok, true);
  });

  it("passes a non-applicable PR with no label and no declaration", () => {
    const result = check({
      body: "## Summary\n\nDocs only.\n",
      labels: [],
      changedFiles: ["docs/quality/MCP_GUI_GATE.md", "README.md"],
    });
    assert.equal(result.applicable, false);
    assert.equal(result.ok, true);
  });

  it("classifies the gate areas as applicable and gate tooling as not", () => {
    for (const file of [
      "backend/context/mcp/mcpValidationLoopGuard.ts",
      "backend/tools/callTool.ts",
      "backend/tools/implementations/searchMcpTools.ts",
      "frontend/chat/src/redux/thunks/evaluateToolPolicies.ts",
      "shared/context/mcp/mcpPresets.ts",
      "shared/tools/mcpArgumentValidation.ts",
      "backend/diagnostics/mcpFailureLedger.ts",
    ]) {
      assert.equal(
        check({ body: "", labels: [], changedFiles: [file] }).applicable,
        true,
        file,
      );
    }
    for (const file of [
      ".github/scripts/mcp-gui-gate-pr.mjs",
      ".github/workflows/mcp-gui-gate.yml",
      ".github/pull_request_template.md",
      "backend/tools/implementations/readFile.ts",
    ]) {
      assert.equal(
        check({ body: "", labels: [], changedFiles: [file] }).applicable,
        false,
        file,
      );
    }
  });

  it("fails an applicable PR without the mcp-live-gate label", () => {
    const result = check({ labels: [] });
    assert.equal(result.ok, false);
    assert.match(errorsText(result), /mcp-live-gate/);
  });

  it("requires exactly one declaration, the applies one", () => {
    const none = check({
      body: body({
        declaration:
          "- [ ] This PR touches one of those areas and carries the `mcp-live-gate` label.",
      }),
    });
    assert.equal(none.ok, false);
    assert.match(errorsText(none), /exactly one/);

    const wrong = check({
      body: body({
        declaration:
          "- [ ] This PR touches one of those areas and carries the `mcp-live-gate` label.",
      }).replace(
        "- [ ] This PR does not touch",
        "- [x] This PR does not touch",
      ),
    });
    assert.equal(wrong.ok, false);
    assert.match(errorsText(wrong), /does not apply/);

    const both = check({
      body: body().replace(
        "- [ ] This PR does not touch",
        "- [x] This PR does not touch",
      ),
    });
    assert.equal(both.ok, false);
    assert.match(errorsText(both), /exactly one/);
  });

  it("requires Gate head to match the PR head, prefix of 7 or more", () => {
    assert.equal(
      check({ body: body({ gateHead: "Gate head: 0123456" }) }).ok,
      true,
    );
    for (const gateHead of [
      "Gate head: 012345",
      "Gate head: ffffffffffffffffffffffffffffffffffffffff",
      "Gate head:",
      "",
    ]) {
      const result = check({ body: body({ gateHead }) });
      assert.equal(result.ok, false, gateHead);
      assert.match(errorsText(result), /Gate head/);
    }
  });

  it("requires complete A, B, and C evidence rows", () => {
    const incomplete = check({
      body: body({
        rows: [
          row("A: Draw.io success", { tool: "" }),
          row("B: Draw.io invalid call", { approvals: "0" }),
        ],
      }),
    });
    assert.equal(incomplete.ok, false);
    assert.match(errorsText(incomplete), /scenario A.*tool/i);
    assert.match(errorsText(incomplete), /scenario C.*missing/i);
  });

  it("enforces attempt, second, and approval bounds", () => {
    for (const overrides of [
      { attempts: "6" },
      { attempts: "-1" },
      { seconds: "301" },
      { seconds: "-5" },
      { approvals: "-1" },
      { approvals: "1.5" },
      { context: "0" },
    ]) {
      const result = check({
        body: body({ rows: [row("A: Draw.io success", overrides)] }),
      });
      assert.equal(result.ok, false, JSON.stringify(overrides));
    }
  });

  it("requires scenario A PASS shapes and connectors from the file", () => {
    for (const evidence of [
      "diagram.drawio shapes=1 connectors=1 screenshot-a.png",
      "diagram.drawio shapes=2 connectors=0 screenshot-a.png",
      "diagram.drawio screenshot-a.png",
    ]) {
      const result = check({
        body: body({ rows: [row("A: Draw.io success", { evidence })] }),
      });
      assert.equal(result.ok, false, evidence);
      assert.match(errorsText(result), /shapes|connectors/);
    }
  });

  it("requires scenario B PASS with zero approvals", () => {
    const result = check({
      body: body({
        rows: [
          row("A: Draw.io success"),
          row("B: Draw.io invalid call", { approvals: "1" }),
          row("C: non-Draw.io MCP call", { approvals: "0" }),
        ],
      }),
    });
    assert.equal(result.ok, false);
    assert.match(errorsText(result), /scenario B.*approval/i);
  });

  it("requires a model or app qualifier on FAIL, draft only", () => {
    const unqualified = check({
      draft: true,
      body: body({
        rows: [
          row("A: Draw.io success", {
            result: "FAIL",
            evidence: "diagram.drawio shapes=2 connectors=0 screenshot-a.png",
          }),
        ],
      }),
    });
    assert.equal(unqualified.ok, false);
    assert.match(errorsText(unqualified), /FAIL.*model.*app/);

    const draftFail = check({
      draft: true,
      body: body({
        rows: [
          row("A: Draw.io success", {
            result: "FAIL (model)",
            evidence: "diagram.drawio shapes=2 connectors=0 screenshot-a.png",
          }),
          row("B: Draw.io invalid call", { approvals: "0" }),
          row("C: non-Draw.io MCP call", {
            result: "FAIL (app)",
            approvals: "0",
          }),
        ],
      }),
    });
    assert.equal(draftFail.ok, true, errorsText(draftFail));

    const readyFail = check({ body: draftFailBody() });
    assert.equal(readyFail.ok, false);
    assert.match(errorsText(readyFail), /draft/);

    function draftFailBody() {
      return body({
        rows: [
          row("A: Draw.io success", {
            result: "FAIL (model)",
            evidence: "diagram.drawio shapes=2 connectors=0 screenshot-a.png",
          }),
          row("B: Draw.io invalid call", { approvals: "0" }),
          row("C: non-Draw.io MCP call", { approvals: "0" }),
        ],
      });
    }
  });

  it("requires a blocker for SKIPPED and NOT RUN, draft only", () => {
    const noBlocker = check({
      draft: true,
      body: body({
        rows: [
          row("A: Draw.io success", {
            attempts: "0",
            seconds: "0",
            approvals: "0",
            result: "NOT RUN",
            evidence: "not attempted",
          }),
        ],
      }),
    });
    assert.equal(noBlocker.ok, false);
    assert.match(errorsText(noBlocker), /blocker/);

    const notRunRows = [
      row("A: Draw.io success", {
        attempts: "0",
        seconds: "0",
        approvals: "0",
        result: "NOT RUN",
        evidence: "blocker: Alienware unavailable",
      }),
      row("B: Draw.io invalid call", {
        attempts: "0",
        seconds: "0",
        approvals: "0",
        result: "SKIPPED",
        evidence: "blocker: depends on scenario A setup",
      }),
      row("C: non-Draw.io MCP call", { approvals: "0" }),
    ];
    assert.equal(
      check({ draft: true, body: body({ rows: notRunRows }) }).ok,
      true,
    );
    const ready = check({ body: body({ rows: notRunRows }) });
    assert.equal(ready.ok, false);
    assert.match(errorsText(ready), /draft/);
    const waived = check({
      body:
        body({ rows: notRunRows }) +
        "\nOwner waiver: approver=Owner date=2026-12-26 scenarios=A,B reason=owner tested himself looks good\n",
    });
    assert.equal(waived.ok, true, errorsText(waived));
  });

  it("rejects secret-shaped tokens without echoing them", () => {
    const secret = "ghp_" + "A".repeat(36);
    const result = check({
      body: body({
        rows: [
          row("A: Draw.io success", {
            evidence: `diagram.drawio shapes=2 connectors=1 ${secret}`,
          }),
        ],
      }),
    });
    assert.equal(result.ok, false);
    assert.match(errorsText(result), /secret/i);
    assert.ok(!errorsText(result).includes(secret));
  });

  it("runs from a GitHub event payload and changed-files list", () => {
    const root = mkdtempSync(join(tmpdir(), "continue-mcp-gate-pr-"));
    try {
      const eventPath = join(root, "event.json");
      const filesPath = join(root, "changed.txt");
      writeFileSync(
        eventPath,
        JSON.stringify({
          pull_request: {
            body: body(),
            labels: [{ name: "mcp-live-gate" }],
            draft: false,
            head: { sha: HEAD },
          },
        }),
      );
      writeFileSync(filesPath, `${MCP_FILE}\n`);
      const script = join(import.meta.dirname, "mcp-gui-gate-pr.mjs");
      const result = spawnSync(
        process.execPath,
        [script, "--event", eventPath, "--changed-files", filesPath],
        { encoding: "utf8" },
      );
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.match(result.stdout, /MCP GUI gate PR check passed/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps the workflow read-only, label-aware, and free of installs", () => {
    const workflow = readFileSync(
      join(import.meta.dirname, "..", "workflows", "mcp-gui-gate.yml"),
      "utf8",
    );
    for (const type of [
      "opened",
      "synchronize",
      "reopened",
      "labeled",
      "unlabeled",
      "edited",
      "ready_for_review",
      "converted_to_draft",
    ]) {
      assert.ok(workflow.includes(type), type);
    }
    assert.doesNotMatch(workflow.split("jobs:")[0], /^\s+branches:/m);
    assert.match(workflow, /contents: read/);
    assert.match(workflow, /pull-requests: read/);
    assert.match(workflow, /timeout-minutes: 5/);
    assert.match(workflow, /mcp-gui-gate-pr\.mjs/);
    assert.doesNotMatch(workflow, /npm ci|ollama (?:serve|run|pull)/i);
  });
});
