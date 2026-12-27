# AGENTS.md

Instructions for any agent working on Akho. This file lives in git so the rules survive machine and VM restarts.

## Skill gate

- Failure that created this gate, 2026-12-27: a computer-control task acted on an assumed model, machine, app path and proof format. Skills existed but no trigger fired before delegation, worker briefs omitted skill paths, and vague completion criteria accepted a screenshot slideshow as a recording.
- Before any multi-step, ambiguous, bug, design or implementation task: name the skill, read its SKILL.md in full, state its completion criterion in the checklist, and put the skill path plus criterion in every worker brief. No skill read, no delegation.
- Grill skills: facts are the agent job, decisions are the user job. Ask only frontier decisions that change the work, one round, a recommended answer is a proposal, the user yes or no decides. Never ask facts the agent can look up, never re-ask settled decisions, never act before shared understanding when the user invoked grilling. When the user did not invoke grilling, use the design tree internally to expose assumptions and surface only blocking decisions.
- Diagnosing bugs: no hypothesis before a tight red-capable feedback loop exists. Report the loop command and red result before the fix.
- Proof gate: exact artifact type the user named, verified by inspecting the artifact itself. A substitute format is FAIL, report it as FAIL, never present it as done.
- Worker return gate: reject reports without skill criterion evidence, PASS/FAIL/NOT RUN per component, and exact artifact verification. Send back for completion instead of relaying.

## No over-generated files

- Every new file must earn its place. Before adding one, name its consumer: an import, test discovery, a build or packaging step, a tool that reads the config, or a user-facing surface that links it. Also name why an existing file is not enough. Prefer editing an existing file.
- No `docs/` folder, at any level. No summary, migration, design, or status document that duplicates the PR body, the issue, or a `SKILL.md`. Put that content in the PR body, the issue, the skill, or an existing `README.md` or `AGENTS.md`.
- No verify script that duplicates a test. No new folder for a single file. No placeholder, sample, or future-proofing file.
- Allowed markdown: `README.md` beside code, root `AGENTS.md`, `desktop/skills/<name>/*.md`, and GitHub templates. Any other new markdown file needs a named consumer like any other file.
- When a consumer is removed, remove its files in the same change. No orphan files left behind.
- The PR body must list every added file in the "New files" table with its consumer and why an existing file is not enough, or write None when no file is added. CI enforces this in `.github/scripts/check-new-files.mjs`: an added file under `docs/` always fails, and an unlisted added file fails. Only colocated tests, snapshots, and lockfiles are exempt from the listing, because their consumer is mechanical from the path alone.
- Failure that created this gate, 2026-12-25 to 26: a `docs/` folder was created with `context-providers-removed.md` in PR #43 and `ffmpeg-skill.md` in PR #68. Both duplicated the PR and the skill, nothing consumed them, and they were removed in PR #123.
