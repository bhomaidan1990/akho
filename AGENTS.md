# AGENTS.md

Instructions for any agent working on Akho. This file lives in git so the rules survive machine and VM restarts.

## Skill gate

- Failure that created this gate, 2026-12-27: a computer-control task acted on an assumed model, machine, app path and proof format. Skills existed but no trigger fired before delegation, worker briefs omitted skill paths, and vague completion criteria accepted a screenshot slideshow as a recording.
- Before any multi-step, ambiguous, bug, design or implementation task: name the skill, read its SKILL.md in full, state its completion criterion in the checklist, and put the skill path plus criterion in every worker brief. No skill read, no delegation.
- Grill skills: facts are the agent job, decisions are the user job. Ask only frontier decisions that change the work, one round, a recommended answer is a proposal, the user yes or no decides. Never ask facts the agent can look up, never re-ask settled decisions, never act before shared understanding when the user invoked grilling. When the user did not invoke grilling, use the design tree internally to expose assumptions and surface only blocking decisions.
- Diagnosing bugs: no hypothesis before a tight red-capable feedback loop exists. Report the loop command and red result before the fix.
- Proof gate: exact artifact type the user named, verified by inspecting the artifact itself. A substitute format is FAIL, report it as FAIL, never present it as done.
- Worker return gate: reject reports without skill criterion evidence, PASS/FAIL/NOT RUN per component, and exact artifact verification. Send back for completion instead of relaying.
