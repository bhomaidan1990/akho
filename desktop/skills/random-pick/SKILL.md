---
name: random-pick
description: >-
  Pick one item at random (a PDF page, a file, a line, a number) from a
  set whose size a tool reported, using a real random number from the
  terminal instead of a guess.
license: MIT
metadata:
  preload: "true"
---

# Random pick

Use this when the user asks you to pick, choose or select any, some or
a random item and does not say which one.

1. Find the size N of the set with a tool, never by guessing: the page
   count of a PDF (`read_file` or `read_image` on the PDF report it),
   the entries of a folder (`ls`), the lines of a file.
2. Get the number from the computer, not from yourself: a model asked
   for a random number keeps choosing the same few. Call
   `run_terminal_command` with the command for the user's system,
   replacing N with the size:
   - Linux: `shuf -i 1-N -n 1`
   - macOS: `jot -r 1 1 N`
   - Windows PowerShell: `Get-Random -Minimum 1 -Maximum (N+1)`
     To get several different numbers in random order, ask for more:
     `shuf -i 1-N -n 5`, `jot -r 5 1 N`, or
     `1..N | Get-Random -Count 5`.
3. Use the printed number exactly. Number k is page k of a PDF, or the
   k-th entry of the listing you were given.
4. Tell the user which item you picked and that it was drawn at random.

If no terminal tool is available or the command fails, say so, then
pick an item yourself and say that the pick is not random.
