---
name: hit-miss-pick
description: >-
  Hit and miss: pick items at random until one passes a check, such as a
  PDF page that shows a drawing and not only text. Looks at each
  candidate, skips misses and never checks an item twice.
license: MIT
metadata:
  preload: "true"
---

# Hit-and-miss pick

Use this when the user wants any item that meets a condition, such as
a page with a drawing or a photo of a person, and does not say which
one.

1. Write the check as one short sentence before you pick, for example
   "the page shows a drawing or figure, not only text".
2. Draw up to 8 different candidates at once with the random-pick
   skill, for example `shuf -i 1-N -n 8`. Keep their order. Never
   check items in the order they are listed: that is not random.
3. Check the candidates one at a time, in that order. Look at the
   content with the tool that shows it: `read_image` for an image or a
   PDF page (with `page`), `read_file` for text. Decide from what the
   tool showed, never from a file name, page number or caption.
4. A miss: say it in one line, for example "page 12: miss, text only",
   and go to the next candidate. Never check the same item twice.
5. A hit: stop checking, say which item matched and why, and go on with
   the user's task using that item.
6. If all candidates miss, draw 8 new ones that were not checked yet.
   After 3 rounds without a hit, report how many items you checked and
   ask the user how to go on. Never use a miss as if it were a hit.

Example: "pick any drawing in book.pdf".

1. `read_image` with `{"filepath": "book.pdf"}`: the error says the
   PDF has 374 pages.
2. `run_terminal_command` with `{"command": "shuf -i 1-374 -n 8"}`:
   prints 41, 7, 300 and five more.
3. `read_image` with `{"filepath": "book.pdf", "page": 41}`: only
   text, so "page 41: miss, text only".
4. `read_image` with `{"filepath": "book.pdf", "page": 7}`: shows a
   drawing, so "page 7: hit, a drawing of a cube in three views".
