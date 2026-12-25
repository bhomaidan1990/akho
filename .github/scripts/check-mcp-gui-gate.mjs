#!/usr/bin/env node
// Deterministic guard for the live small-model MCP GUI gate (issue #441).
// CI never runs Ollama or a GUI; this only proves the
// PR template declaration stays complete so the manual evidence cannot
// silently disappear.
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = process.argv[2] ?? process.cwd();

const required = [
  [
    ".github/pull_request_template.md",
    [
      "MCP live GUI gate declaration",
      "mcp-live-gate",
      "Scenario",
      "Approval count",
      "PASS, FAIL, SKIPPED, or NOT RUN",
      "keeps this PR in draft",
      "Gate head:",
      "shapes=<count>",
      "connectors=<count>",
      "blocker: <reason>",
      "FAIL (model)",
    ],
  ],
];

const missing = [];
for (const [path, markers] of required) {
  let content;
  try {
    content = readFileSync(join(root, path), "utf8");
  } catch {
    missing.push(`${path}: file missing`);
    continue;
  }
  for (const marker of markers) {
    if (!content.includes(marker)) {
      missing.push(`${path}: missing "${marker}"`);
    }
  }
  if (content.includes("\u2014")) {
    missing.push(`${path}: contains the em dash character`);
  }
}

if (missing.length > 0) {
  console.error("MCP GUI gate check failed:");
  for (const line of missing) {
    console.error(`- ${line}`);
  }
  process.exit(1);
}

console.log("MCP GUI gate check passed: PR template declaration complete.");
