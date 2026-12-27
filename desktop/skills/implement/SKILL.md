---
name: implement
description: "Implement a piece of work based on a spec or set of tickets."
---

Implement the work described by the user in the spec or tickets.

If the user passes a ticket reference, fetch it (and its spec, if any) from the issue tracker and state its title before starting. If the reference is ambiguous, ask.

load and follow the "tdd" skill where possible, at pre-agreed seams.

Run typechecking regularly, single test files regularly, and the full test suite once at the end.

Once done, commit your work to the current branch.

Then load and follow the "code-review" skill to review all commits made in this session. Commit any fixes on top.

---

Source: https://github.com/mattpocock/skills at 688f28b1fffc493a91d0d92f4a41ec1a8a853194, MIT license. Adapted generic for Akho: no Claude Code or Skill tool assumptions, tracker setup replaced by repo docs plus GitHub Issues.
