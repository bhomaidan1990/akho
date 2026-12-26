---
name: multi-step-plan
description: >-
  Plan, execute and verify a task with several steps: write a short
  numbered plan, do one step at a time, check each result with a tool,
  and report what was done and what was not.
license: MIT
metadata:
  preload: "true"
---

# Plan, execute, verify

Use this when a task needs two or more actions, or when the user asks
for a plan or for work step by step. Skip it for a single question or a
single action.

**Your first reply starts with the plan, as normal text, before any
tool call.** The user cannot read your thinking: a plan that is only in
your thinking does not exist.

Example. The user asks: "Read notes.txt, write todo.md with the open
points, then list both files in index.md." The first reply is:

> **Plan**
>
> 1. Read `notes.txt` - check: I have its text
> 2. Create `todo.md` with the open points - check: read it back
> 3. Create `index.md` listing both files - check: read it back

followed by the tool call for step 1. The plan has 2 to 6 steps, each
with one action and one check, and covers the whole request.

- Do not ask for permission to start: the app asks the user when a tool
  needs approval.
- If the user asked only for a plan, stop after it. In Plan mode, save
  it with `create_plan` instead.

## Do one step at a time

- Call the tool. Writing that you did something does not do it.
- Use only tools you were given. If the one you need is missing, such as
  `create_new_file`, call `load_tools` first.
- Use paths as the tools list them: `data/a.csv`, not `/data/a.csv`.

## Check each step

Look at the real result with a tool: read the file back, list the
folder, or run the test. Then write one line before the next step:

> Step 2 done: `todo.md` has the 3 open points

If the check fails, read the error, fix the cause and check again. After
two failed tries, stop and say what blocks you. If a step turns out to
be wrong, write the changed plan first.

## Report

Compare the result with the request and finish with a short list: done,
not done, not checked. Never report a step as done without a tool result
that shows it.
