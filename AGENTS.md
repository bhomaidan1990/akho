# AGENTS.md

Instructions for any agent working on Akho. This file lives in git so the rules survive machine and VM restarts.

## Plugin packages

Use [Agent Plugins 1.1.0](https://agent-plugins.org/specification) for MCP integrations: root `plugin.json` and `mcp.json`, with standard `skills/<name>/SKILL.md` when included. Keep Akho-only settings under `com.akho.desktop` and credentials in the secret store; validate against the 1.1.0 schemas locally, never by fetching them at runtime.

## Skill gate

- Failure that created this gate, 2026-12-27: a computer-control task acted on an assumed model, machine, app path and proof format. Skills existed but no trigger fired before delegation, worker briefs omitted skill paths, and vague completion criteria accepted a screenshot slideshow as a recording.
- Before any multi-step, ambiguous, bug, design or implementation task: name the skill, read its SKILL.md in full, state its completion criterion in the checklist, and put the skill path plus criterion in every worker brief. No skill read, no delegation.
- Grill skills: facts are the agent job, decisions are the user job. Ask only frontier decisions that change the work, one round, a recommended answer is a proposal, the user yes or no decides. Never ask facts the agent can look up, never re-ask settled decisions, never act before shared understanding when the user invoked grilling. When the user did not invoke grilling, use the design tree internally to expose assumptions and surface only blocking decisions.
- Diagnosing bugs: no hypothesis before a tight red-capable feedback loop exists. Report the loop command and red result before the fix.
- Proof gate: exact artifact type the user named, verified by inspecting the artifact itself. A substitute format is FAIL, report it as FAIL, never present it as done.
- Worker return gate: reject reports without skill criterion evidence, PASS/FAIL/NOT RUN per component, and exact artifact verification. Send back for completion instead of relaying.
- Ponytail is the default skill for every code change, plus the task skill (diagnosing-bugs, tdd, code-review, penpot_design, prototype, research as applicable), read in full before editing or delegating. Worker briefs carry the skill path, completion criterion, and declared diff budget; returns without that evidence are rejected.
- Declare the diff budget (files and added lines) before editing, state it in the PR Diff discipline section with skill used, completion criterion, and lean review at 0 removable, and add no docstrings, JSDoc, block comments, comment runs, or additional documentation unless Belal explicitly asks (single-line why or shortcut comments allowed). CI enforces this in `.github/scripts/check-new-files.mjs`.

## No over-generated files

- Every new file must earn its place. Before adding one, name its consumer: an import, test discovery, a build or packaging step, a tool that reads the config, or a user-facing surface that links it. Also name why an existing file is not enough. Prefer editing an existing file.
- No `docs/` folder, at any level. No summary, migration, design, or status document that duplicates the PR body, the issue, or a `SKILL.md`. Put that content in the PR body, the issue, the skill, or an existing `README.md` or `AGENTS.md`.
- No verify script that duplicates a test. No new folder for a single file. No placeholder, sample, or future-proofing file.
- Allowed markdown: `README.md` beside code, root `AGENTS.md`, `desktop/skills/<name>/*.md`, and GitHub templates. Any other new markdown file needs a named consumer like any other file.
- When a consumer is removed, remove its files in the same change. No orphan files left behind.
- The PR body must list every added file in the "New files" table with its consumer and why an existing file is not enough, or write None when no file is added. CI enforces this in `.github/scripts/check-new-files.mjs`: an added file under `docs/` always fails, and an unlisted added file fails. Only colocated tests, snapshots, and lockfiles are exempt from the listing, because their consumer is mechanical from the path alone.
- Failure that created this gate, 2026-12-25 to 26: a `docs/` folder was created with `context-providers-removed.md` in PR #43 and `ffmpeg-skill.md` in PR #68. Both duplicated the PR and the skill, nothing consumed them, and they were removed in PR #123.

## Issue and PR linking

- Find or create the issue before opening the PR. Start the PR body with Closes #N for every issue the PR fully solves, one closing keyword per issue. GitHub links it under Development and autocloses it on merge to devel, the default branch.
- Partial work: Refs #N plus "Issue stays open because:" with a real reason, and a progress comment on the issue. Truly issueless: "No issue:" plus reason. A bare #N mention is not a link and closes nothing. After opening the PR, verify with `gh pr view <number> --json closingIssuesReferences`, empty means fix the body before asking for review.
- Sub-issues each get their own PR with Closes, the parent stays open until they close or the owner directs otherwise, and a merged PR leaves its issue closed by autoclose or explicitly commented why it stays open. Bot PRs are exempt from the Diff discipline and Issue link fields.
- Failure that created this section, 2026-12-27: the linking rule lived only in one agent memory, other agents merged PRs with Refs or bare mentions, and solved issues stayed open with no Development link.
