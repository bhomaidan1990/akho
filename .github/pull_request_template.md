Closes #<issue number>
<!-- Partial: Refs #N, Issue stays open because: <reason>. Issueless: No issue: <reason>. Bots exempt. -->

## Summary

<!-- What changed and why. Link the issue. -->

## New files

<!-- Every added file must earn its place: name its consumer and why an
existing file is not enough. No docs/ folder, no document that duplicates
this PR body, the issue, or a SKILL.md. CI checks this table against the
added files. Write None below the table when no file is added. Colocated
tests, snapshots, and lockfiles do not need a row. -->

| File | Consumer | Why an existing file is not enough |
| ---- | -------- | ---------------------------------- |

None, or delete this line and fill the table.

## Diff discipline

- Skill used: <name plus path>
- Completion criterion: <checkable done condition>
- Diff budget: <files and added lines declared before editing>
- Lean review: <lines removable, must be 0>
- Documentation requested by Belal: <yes or no>
- Budget exceeded reason: <only when over budget, else None>

## Verification

<!-- Exact commands with PASS, FAIL, SKIPPED, or NOT RUN per check. -->

- [ ] Focused tests:
- [ ] Impacted suites:
- [ ] Typecheck, boundaries, inventory, quarantine, format:
- [ ] CI on the exact head:

## MCP live GUI gate declaration

Required for changes to MCP discovery, tool argument validation, failure
classification, failure guidance, loop recovery, session recovery, or MCP
capability policy. Deterministic CI does
not run Ollama or a live GUI; this declaration is the manual evidence, and
`.github/workflows/mcp-gui-gate.yml` checks it against the changed files.
Check exactly one box. Result is one of PASS, FAIL, SKIPPED, or NOT RUN:
FAIL must be written `FAIL (model)` or `FAIL (app)`, and SKIPPED or NOT RUN
evidence must state `blocker: <reason>`. Scenario A PASS evidence records
`shapes=<count>` and `connectors=<count>` from the saved file. Scenario B
PASS requires approval count 0. Any FAIL, SKIPPED, or NOT RUN
keeps this PR in draft. Never paste argument values, secrets, or session identifiers.

- [ ] This PR does not touch MCP discovery, validation, classification,
      guidance, recovery, or capability policy. The gate does not apply.
- [ ] This PR touches one of those areas and carries the `mcp-live-gate`
      label. Gate evidence below, one complete row per scenario, model FAIL
      separated from app FAIL.

Gate head: <7 to 40 character SHA of the exact PR head the gate ran on>

| Scenario                | Model | Context | Server | Tool | Attempts | Seconds | Approval count | Result | Evidence |
| ----------------------- | ----- | ------- | ------ | ---- | -------- | ------- | -------------- | ------ | -------- |
| A: Draw.io success      |       |         |        |      |          |         |                |        |          |
| B: Draw.io invalid call |       |         |        |      |          |         |                |        |          |
| C: non-Draw.io MCP call |       |         |        |      |          |         |                |        |          |

<!-- Evidence names the inspected screenshot per scenario and, for
scenario A, the diagram file name with its shape count and connector
count. Model and settings restored, GUI closed. For NOT RUN rows, fill
the planned model, context, server, and tool with attempts, seconds, and
approval count 0, so completeness is checked even in draft. -->
