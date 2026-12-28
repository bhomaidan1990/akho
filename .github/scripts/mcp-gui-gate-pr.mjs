#!/usr/bin/env node
// Deterministic PR compliance for the live small-model MCP GUI gate
// (issue #441, docs/quality/MCP_GUI_GATE.md). CI never runs Ollama or a
// GUI: this only checks that an applicable PR carries the label, declares
// the gate honestly for its exact head, and records complete A/B/C
// evidence. A FAIL, SKIPPED, or NOT RUN result passes only in draft.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

// Changed paths that touch MCP discovery, tool argument validation,
// failure classification or guidance, loop or session recovery, or MCP
// capability policy, per docs/quality/MCP_GUI_GATE.md. Gate tooling
// itself (this checker, its workflow, the template, the gate document)
// is deliberately not applicable.
const APPLICABLE_PATTERNS = [
  /^backend\/context\/mcp\//,
  /^backend\/commands\/slash\/mcpSlashCommand(\.|$)/,
  /^backend\/config\/yaml-schema\/schemas\/mcp\//,
  /^backend\/tools\/callTool(\.|$)/,
  /^backend\/tools\/implementations\/searchMcpTools(\.|$)/,
  /^backend\/tools\/mcpToolName(\.|$)/,
  /^backend\/diagnostics\/(mcpFailureLedger|failureLedger)(\.|$)/,
  /^frontend\/chat\/src\/redux\/thunks\/evaluateToolPolicies(\.|$)/,
  /^frontend\/chat\/src\/redux\/thunks\/callToolById(\.|$)/,
  /^frontend\/chat\/src\/redux\/util\/mcpModelCapability(\.|$)/,
  /^shared\/context\/mcp\//,
  /^shared\/contracts\/mcp(\.|$)/,
  /^shared\/tools\/(mcpArgumentValidation|mcpToolName)(\.|$)/,
  /^shared\/tools\/definitions\/(callMcpTool|searchMcpTools)(\.|$)/,
  /^shared\/config\/yaml-schema\/schemas\/mcp\//,
  /^shared\/test\/mcp[^/]*$/,
];

const SECRET_PATTERNS = [
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\bsk-(?:ant-)?[A-Za-z0-9_-]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
  /\bBearer\s+[A-Za-z0-9._-]{20,}\b/,
  /\b(?:api[_-]?key|access[_-]?token|password|secret)\s*[:=]\s*\S{8,}/i,
];

const PLACEHOLDER = /^(?:tbd|todo|n\/?a|none|pending|-+|\?+)$/i;

export function applicableMcpFiles(changedFiles = []) {
  return changedFiles
    .map((file) => String(file).trim().replace(/^\.\//, ""))
    .filter((file) =>
      APPLICABLE_PATTERNS.some((pattern) => pattern.test(file)),
    );
}

function gateSection(body) {
  const match = body.match(/^##\s+MCP live GUI gate declaration\s*$/m);
  if (!match) {
    return null;
  }
  const rest = body.slice(match.index + match[0].length);
  const next = rest.search(/^##\s+/m);
  return next === -1 ? rest : rest.slice(0, next);
}

function labelNames(labels) {
  return (labels ?? []).map((label) =>
    typeof label === "string" ? label : label?.name,
  );
}

function parseInteger(value) {
  const cleaned = String(value).replaceAll(",", "").trim();
  return /^\d+$/.test(cleaned) ? Number(cleaned) : null;
}

function parseRows(section, errors) {
  const rows = new Map();
  const lines = section
    .split("\n")
    .filter((line) => line.trim().startsWith("|"));
  const header = lines.find((line) => /\bScenario\b/i.test(line));
  const expectedColumns = [
    "Model",
    "Context",
    "Server",
    "Tool",
    "Attempts",
    "Seconds",
    "Approval count",
    "Result",
    "Evidence",
  ];
  if (
    !header ||
    expectedColumns.some(
      (column) => !new RegExp(`\\b${column}\\b`, "i").test(header),
    )
  ) {
    errors.push(
      "evidence table header must be: Scenario | Model | Context | Server | Tool | Attempts | Seconds | Approval count | Result | Evidence",
    );
  }
  for (const line of lines) {
    const cells = line
      .trim()
      .replace(/^\|/, "")
      .replace(/\|$/, "")
      .split("|")
      .map((cell) => cell.trim());
    const scenario = cells[0]?.match(/^([ABC])\b/)?.[1];
    if (!scenario) {
      continue;
    }
    if (rows.has(scenario)) {
      errors.push(`scenario ${scenario}: duplicate evidence row`);
      continue;
    }
    if (cells.length < 10) {
      errors.push(
        `scenario ${scenario}: evidence row has ${cells.length} cells, expected 10 (scenario, model, context, server, tool, attempts, seconds, approval count, result, evidence)`,
      );
      continue;
    }
    const [
      ,
      model,
      context,
      server,
      tool,
      attempts,
      seconds,
      approvals,
      result,
      ...evidenceParts
    ] = cells;
    rows.set(scenario, {
      model,
      context,
      server,
      tool,
      attempts,
      seconds,
      approvals,
      result,
      evidence: evidenceParts.join(" | "),
    });
  }
  return rows;
}

function checkRow(scenario, row, errors) {
  const prefix = `scenario ${scenario}:`;
  for (const field of ["model", "server", "tool", "evidence"]) {
    if (!row[field] || PLACEHOLDER.test(row[field])) {
      errors.push(`${prefix} ${field} is missing or a placeholder`);
    }
  }
  const context = parseInteger(row.context);
  if (context === null || context <= 0) {
    errors.push(
      `${prefix} context must be a positive integer, got "${row.context}"`,
    );
  }
  const attempts = parseInteger(row.attempts);
  if (attempts === null || attempts > 5) {
    errors.push(
      `${prefix} attempts must be an integer from 0 to 5, got "${row.attempts}"`,
    );
  }
  const seconds = /^\d+(?:\.\d+)?$/.test(row.seconds.trim())
    ? Number(row.seconds)
    : null;
  if (seconds === null || seconds > 300) {
    errors.push(
      `${prefix} seconds must be a number from 0 to 300, got "${row.seconds}"`,
    );
  }
  const approvals = parseInteger(row.approvals);
  if (approvals === null) {
    errors.push(
      `${prefix} approval count must be a non-negative integer, got "${row.approvals}"`,
    );
  }

  const rawResult = row.result.trim().toUpperCase();
  let result = null;
  if (rawResult === "PASS") {
    result = "PASS";
  } else if (/^FAIL\s*[\(:-]?\s*(MODEL|APP)\b/.test(rawResult)) {
    result = "FAIL";
  } else if (rawResult.startsWith("FAIL")) {
    result = "FAIL";
    errors.push(
      `${prefix} FAIL must name the qualifier, FAIL (model) or FAIL (app)`,
    );
  } else if (rawResult === "SKIPPED" || rawResult === "NOT RUN") {
    result = rawResult;
    if (!/blocker:\s*\S.{2,}/i.test(row.evidence)) {
      errors.push(
        `${prefix} ${result} evidence must state "blocker: <reason>"`,
      );
    }
  } else {
    errors.push(
      `${prefix} result must be PASS, FAIL (model), FAIL (app), SKIPPED, or NOT RUN, got "${row.result}"`,
    );
  }

  if (scenario === "A" && result === "PASS") {
    const shapes = row.evidence.match(/\bshapes\s*=\s*(\d+)/i);
    const connectors = row.evidence.match(/\bconnectors\s*=\s*(\d+)/i);
    if (!shapes || Number(shapes[1]) < 2) {
      errors.push(
        `${prefix} PASS evidence must record shapes=<count> with at least 2 shapes counted from the saved file`,
      );
    }
    if (!connectors || Number(connectors[1]) < 1) {
      errors.push(
        `${prefix} PASS evidence must record connectors=<count> with at least 1 connector counted from the saved file`,
      );
    }
  }
  if (scenario === "B" && result === "PASS" && approvals !== 0) {
    errors.push(
      `${prefix} PASS requires approval count 0, the invalid call must be blocked before approval`,
    );
  }
  return result;
}

export function checkMcpGuiGatePr({
  body = "",
  labels = [],
  draft = false,
  headSha = "",
  changedFiles = [],
} = {}) {
  const applicableFiles = applicableMcpFiles(changedFiles);
  const applicable = applicableFiles.length > 0;
  const errors = [];
  const text = String(body ?? "");
  const section = gateSection(text);

  const secretTarget = section ?? (applicable ? text : "");
  if (SECRET_PATTERNS.some((pattern) => pattern.test(secretTarget))) {
    errors.push(
      "secret-shaped token in the gate declaration: remove it, rotate the credential, and record field names only",
    );
  }

  if (!applicable) {
    return { ok: errors.length === 0, applicable, applicableFiles, errors };
  }

  if (!labelNames(labels).includes("mcp-live-gate")) {
    errors.push(
      `applicable MCP change (${applicableFiles.join(", ")}) must carry the mcp-live-gate label`,
    );
  }
  if (section === null) {
    errors.push(
      'missing "## MCP live GUI gate declaration" section from the PR template',
    );
    return { ok: false, applicable, applicableFiles, errors };
  }

  const checked = [...section.matchAll(/^\s*[-*]\s*\[([xX])\]\s*(.*)$/gm)].map(
    (match) => match[2],
  );
  if (checked.length !== 1) {
    errors.push(
      `exactly one gate declaration checkbox must be checked, found ${checked.length}`,
    );
  } else if (/does not (?:touch|apply)/i.test(checked[0])) {
    errors.push(
      "declaration says the gate does not apply, but changed MCP paths make it applicable",
    );
  } else if (!/touches/i.test(checked[0])) {
    errors.push(
      "the checked declaration must be the one stating this PR touches an MCP gate area",
    );
  }

  const gateHeads = [
    ...section.matchAll(/^\s*Gate head:\s*`?([0-9a-fA-F]*)`?\s*$/gm),
  ];
  if (gateHeads.length !== 1) {
    errors.push(
      `exactly one "Gate head: <sha>" line is required, found ${gateHeads.length}`,
    );
  } else {
    const declared = gateHeads[0][1].toLowerCase();
    const head = String(headSha).trim().toLowerCase();
    if (declared.length < 7 || declared.length > 40) {
      errors.push(
        "Gate head must be a 7 to 40 character hex SHA prefix of the PR head",
      );
    } else if (!head.startsWith(declared)) {
      errors.push(
        `Gate head ${declared} does not match PR head ${head || "(unknown)"}: rerun or redeclare the gate on the exact head`,
      );
    }
  }

  const rows = parseRows(section, errors);
  const results = [];
  for (const scenario of ["A", "B", "C"]) {
    const row = rows.get(scenario);
    if (!row) {
      errors.push(`scenario ${scenario}: evidence row missing`);
      continue;
    }
    results.push(checkRow(scenario, row, errors));
  }
  const waiver = section.match(
    /^\s*Owner waiver:\s*approver=(\S+)\s+date=(\d{4}-\d{2}-\d{2})\s+scenarios=([ABC](?:,[ABC])*)\s+reason=(.+)$/m,
  );
  const waived = new Set(waiver ? waiver[3].split(",") : []);
  const unwaivedNonPass = ["A", "B", "C"].some(
    (scenario, index) =>
      results[index] !== null &&
      results[index] !== "PASS" &&
      !waived.has(scenario),
  );
  if (!draft && unwaivedNonPass) {
    errors.push(
      "non-PASS gate result keeps this PR in draft: mark it draft, rerun the gate to PASS on the exact head, or add an Owner waiver line with approver, date, scenarios, and reason before ready for review",
    );
  }

  return { ok: errors.length === 0, applicable, applicableFiles, errors };
}

function main(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 2) {
    args[argv[index]] = argv[index + 1];
  }
  if (!args["--event"] || !args["--changed-files"]) {
    console.error(
      "usage: mcp-gui-gate-pr.mjs --event <github-event.json> --changed-files <file>",
    );
    process.exit(2);
  }
  const event = JSON.parse(readFileSync(args["--event"], "utf8"));
  const pullRequest = event.pull_request ?? {};
  const changedFiles = readFileSync(args["--changed-files"], "utf8")
    .split("\n")
    .filter(Boolean);
  const result = checkMcpGuiGatePr({
    body: pullRequest.body ?? "",
    labels: pullRequest.labels ?? [],
    draft: Boolean(pullRequest.draft),
    headSha: pullRequest.head?.sha ?? "",
    changedFiles,
  });
  if (!result.ok) {
    console.error("MCP GUI gate PR check failed:");
    for (const error of result.errors) {
      console.error(`- ${error}`);
    }
    process.exit(1);
  }
  console.log(
    result.applicable
      ? "MCP GUI gate PR check passed: applicable PR declaration and evidence complete for the exact head."
      : "MCP GUI gate PR check passed: no applicable MCP paths changed.",
  );
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main(process.argv.slice(2));
}
