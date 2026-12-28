---
name: penpot
description: >-
  Design in Penpot through the Penpot MCP server: inspect, create and
  edit frames, components, tokens and styles in the open Penpot file,
  recreate a GUI precisely from screenshots and measured layout dumps,
  export shapes for verification, and translate designs to code.
license: MIT
metadata:
  preload: "true"
---

# Penpot design through MCP

Use this when the user asks for anything in Penpot: creating or
editing a design file, recreating an app GUI as Penpot frames,
auditing tokens, components or layers, or turning a Penpot design
into code.

## 1. Find the Penpot tools

Penpot tools come from a Penpot MCP server. Their names are
`execute_code`, `high_level_overview`, `penpot_api_info` and
`export_shape`, plus `import_image` on a local MCP server only
(remote and self-hosted servers cannot read local file paths).

- If they are among your tools, call them directly.
- Otherwise call `search_mcp_tools` with a query such as
  `penpot design`, then call the tools it returns with
  `call_mcp_tool`, passing the exact `server_id`, `tool_name` and
  `arguments`.

If there are no Penpot tools and `search_mcp_tools` finds none,
Penpot is not connected: stop and tell the user to add and enable
the Penpot preset in Settings, MCP servers, then in Penpot open
the design file and choose File, MCP Server, Connect. Do not
pretend a design was created or changed.

MCP acts on the currently focused page of the one Penpot browser
tab that owns the connection. Keep that tab open and awake for the
whole task. If a call reports that no plugin is connected or the
tab is suspended, ask the user to focus the Penpot tab, reconnect
from File, MCP Server, Connect, and retry. Never switch pages
silently: say which page you are about to change.

## 2. Read before writing

1. Call `high_level_overview` first: pages, frames, components,
   tokens and styles that already exist.
2. Call `penpot_api_info` before writing `execute_code` calls you
   are unsure about, instead of guessing the Penpot plugin API.
3. Never delete, rename or replace existing frames, components or
   tokens unless the user asked for it. Put new work on a new page
   or in new frames when the file already has content.
4. Describe intended write changes before a large batch, then work
   in small reversible steps: one frame, component or token set
   per `execute_code` call, reading each result before the next.
5. On an error, fix the specific problem and retry that step at
   most once. Report what failed instead of looping.

Every Penpot call asks the user for approval. Keep each call
focused so the user can see what it does.

## 3. Recreating a GUI precisely

When the goal is a faithful copy of an existing GUI, measured
evidence beats eyeballing a screenshot:

1. Get the evidence first: screenshots plus, when available, a
   layout dump with element rectangles, computed colors and font
   sizes at a known viewport size. See images with `read_image`;
   text tools do not show drawings.
2. Extract design tokens before drawing: background, surface,
   border, text and accent colors, font family and sizes, corner
   radii, spacing steps. Create them as Penpot tokens or styles
   and reuse them; do not hardcode a slightly different hex value
   per shape.
3. One frame per screen or state, at the exact measured viewport
   size, named after the screen. Place elements at their measured
   x, y, width and height. Use flex or grid layout inside a frame
   only where the real GUI reflows; fixed chrome (rail, header,
   status bar) keeps fixed sizes.
4. Text is text: exact labels, font size and weight from the
   dump, never a traced image of text. Icons are simple shapes or
   an icon font glyph at the measured size, not screenshots.
5. Build one frame end to end and verify it before scaling to
   the remaining screens. A batch of unverified frames multiplies
   the same mistake.

## 4. Verify by export, not by claim

1. After each frame or batch, call `export_shape` for the frame
   and compare the image with the reference screenshot side by
   side: layout, spacing, colors, text, alignment.
2. Fix clear mismatches (wrong size, color, missing element,
   clipped text) and export again. Stop when the remaining
   differences are named and accepted, not hidden.
3. If export is unavailable, say verification was NOT RUN and
   report exactly what was created. Never claim a design matches
   without having seen the export.

## 5. Design to code and audits

- For code generation, read tokens and component structure first
  and map them to the codebase conventions (CSS variables, theme
  tokens, component names) instead of emitting raw pixel soup.
- For audits, report findings grouped by kind (naming, tokens,
  spacing, contrast) with the page and layer names, and change
  nothing until the user picks what to fix.
- The MCP key in the server URL is a credential: never print it,
  paste it into a design, or write it into code or docs.
