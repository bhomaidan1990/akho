# Bundled skills

Akho ships markdown skills in `desktop/skills/<name>/SKILL.md`. On
startup they install into the user skills folder with a content marker,
so updated bundled skills refresh on upgrade while a user-edited copy
whose marker was removed is left untouched. The model discovers them
under the hood through `search_skills` and reads one with `read_skill`;
there is no Skills tab and no launch UI. Companion files beside
`SKILL.md` are listed by `read_skill` and read on demand through its
`resourcePath` argument. Scripts are read as text only and are never
executed by skill loading, and no skill grants tool permissions.

Skills without `metadata.preload: "true"` cost no context until the
model searches for one. Only small always-relevant skills preload.

## Ponytail and Matt Pocock set (29)

Added 2026-12-27 at Belal direction. Sources, both MIT:
[DietrichGebert/ponytail](https://github.com/DietrichGebert/ponytail)
at c01848810e995f356b91dfcf5d1d24fa8c5dda67 and
[mattpocock/skills](https://github.com/mattpocock/skills) at
688f28b1fffc493a91d0d92f4a41ec1a8a853194. Each `SKILL.md` carries its
source and license footer. Adapted generic for Akho: no Skill tool or
Claude Code assumptions, no disable-model-invocation, tracker setup
replaced by repo docs plus GitHub Issues, grill-me inlines grilling,
grill-with-docs inlines grilling plus domain-modeling with the ADR and
glossary format files. The installer copies top-level files only, so
diagnosing-bugs ships its HITL loop template flattened beside
`SKILL.md`.

Ponytail (7): `ponytail` smallest-change discipline with lite, full
and ultra levels; `ponytail-audit` whole repo quality audit;
`ponytail-debt` shortcut comment ledger; `ponytail-gain` benchmark
savings display; `ponytail-help` quick reference; `ponytail-review`
change quality review; `ponytail-task-to-pr` task to PR with review
rounds, user-called only, draft until tested, never merge without
explicit user direction.

Matt Pocock (22): `grill-me`, `grilling` and `grill-with-docs`
relentless plan interviews, the last writing ADRs and a glossary;
`domain-modeling` domain model and terminology; `diagnosing-bugs`
hard bug diagnosis loop; `tdd` red-green-refactor; `code-review`
Standards and Spec two-axis review; `codebase-design` deep module
vocabulary; `improve-codebase-architecture` deepening scan with HTML
report; `prototype` throwaway design prototypes; `research` primary
source investigation captured as Markdown; `to-spec` conversation to
spec; `to-tickets` tracer-bullet tickets with blocking edges;
`implement` and `implement-spec` spec and ticket implementation;
`triage` issue triage to agent-ready briefs; `wayfinder` huge work as
a map of decision tickets; `wizard` interactive bash wizard generator;
`retro` session retrospective; `pr` PR body writing; `handoff`
conversation handoff document; `writing-for-agents` skills and agent
instruction writing.

Skipped on purpose: ask-matt router (routing is `search_skills`
here), setup-matt-pocock-skills (repo docs plus GitHub Issues
instead), teach, to-questionnaire, wait-what (not coding workflow),
all in-progress (unstable), all misc (Claude Code specific or niche),
deprecated.

## Earlier bundled skills

`chrome-devtools`, `ffmpeg` (see [ffmpeg-skill.md](ffmpeg-skill.md)),
`hit-miss-pick`, `lfm3`, `multi-step-plan`, `penpot`, `random-pick`.
