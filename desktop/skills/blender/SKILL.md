---
name: blender
description: >-
  Build, edit and inspect Blender 3D scenes through the MCP for Blender
  server: create objects, materials and textures, turn an attached 2D
  design or image into a textured 3D scene, and check the viewport.
license: MIT
---

# Blender scenes through MCP

Use this when the user asks for anything in Blender: building or
editing a scene, modeling objects, materials, textures, lighting, or
turning an attached design, drawing or photo into a 3D scene.

## 1. Get the design first

The design can be attached to the message, an image file or a page
of a PDF. See it with `read_image` (for a PDF, the path and a page
number); text tools do not show drawings. A figure caption or title
in the text is not a design: you must see it. If you cannot see
images, `read_image` returns a description written by an image model:
build from that description.

If the user asks you to pick a design instead of giving one, pick it
before any Blender tool with the hit-miss-pick skill and the check
"it shows a drawing, not only text". Get the page or file numbers at
random with `run_terminal_command`, as the random-pick skill shows
(for example `shuf -i 1-N -n 8`), never in order. Say which one you
picked.

## 2. Find the Blender tools

Blender tools come from a Blender MCP server (MCP for Blender or
Blender Lab MCP). Their names start with `blender_`: a scene info tool
(`blender_get_scene_info` or `blender_lab_get_objects_summary`), a
code tool (`blender_execute_blender_code` or
`blender_lab_execute_blender_code`) and a viewport image tool (a name
with `look` or `screenshot`). Blender Lab MCP can also search the
Blender Python API docs: use that when code fails with an API error.

- If they are among your tools, call them directly.
- Otherwise call `search_mcp_tools` with a query such as
  `blender scene`, then call the tools it returns with
  `call_mcp_tool`, passing the exact `server_id`, `tool_name` and
  `arguments`.

If there are no Blender tools and `search_mcp_tools` finds none,
Blender is not connected: stop and tell the user to add and enable
"MCP for Blender" or "Blender Lab MCP" in Settings, MCP servers, and
to open Blender with the add-on running. Do not look for Blender with other tools and do
not pretend a scene was built.

## 3. Workflow

1. Call the scene info tool first to see what already exists. Never
   delete or replace existing objects unless the user asked for it.
2. Plan the scene as a short list of elements: name, shape, position,
   size, color and texture.
3. Build in small steps: one Blender code call per element
   or small group of elements, not one huge script. Do not use
   `generate_3d` or other tools that make a model from a prompt: they
   do not follow the design.
4. After each step read the result. On an error, fix the specific
   problem and retry that step at most once.
5. When done, call the viewport image tool and compare the result
   with the request or the attached design. Fix clear mismatches.
6. Report what was created and anything that failed or was skipped.

Build the scene with the Blender tools. Never stop with a plan or
with code for the user to run, unless Blender is not connected. The
terminal cannot build or check a Blender scene.

## 4. Turning a 2D design into a scene

Once you have seen the design:

- List each visible element. Skip text labels and the sky.
- Map elements to simple shapes: a plane for the ground, cubes for
  walls, doors and windows, a cone for a pitched roof, cylinders for
  trunks and posts, spheres for round shapes.
- A technical drawing with several views (front, top, side) shows one
  object: build that object, using the views for its width, depth and
  height.
- Keep the layout: left to right in the image is the X axis, bottom
  to top is the Z axis, and the ground sits at Z = 0.
- Use each element's main color as the base color of its material.
- Add a procedural texture where it fits: brick for brick or stone,
  noise for grass, foliage and rough surfaces, wave for wood, checker
  for tiles. Leave flat areas untextured.
- Add one camera facing the scene and one light if the scene has none.

## 5. Python in Blender

- Use `bpy` only. Name every created object after its element; never
  leave default names such as `Cube.001`.
- Put everything you create in one new collection named after the
  design, so it stays apart from what was already in the scene.
- Give sizes in meters and set them with `scale` or `dimensions`, then
  apply the scale before a Boolean or Bevel modifier.
- Prefer modifiers to editing vertices: Solidify for thickness, Bevel
  for rounded edges, Boolean for holes and cuts, Mirror and Array for
  symmetric and repeated parts.
- Create one material per element and connect texture nodes to the
  Base Color of the Principled BSDF.
- Do not access files, the network or other processes unless the user
  asked for it. The server may run in safe mode and refuse such code.
- Every Blender call asks the user for approval. Keep each call
  focused so the user can see what it does.
- Some modeling rules here are adapted from arjun988/blender-skills
  (MIT).
