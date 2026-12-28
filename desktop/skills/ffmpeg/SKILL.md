---
name: ffmpeg
description: >-
  Edit audio and video with the FFmpeg MCP server (ffmpeg-skill):
  cut, join, resize, convert, extract audio, captions, loudness,
  silence removal, GIF and vertical shorts, with verified output.
license: MIT
metadata:
  preload: "true"
---

# FFmpeg through MCP

Use this when the user asks to cut, trim, join, convert, resize,
compress, caption or otherwise process a local audio or video file,
extract audio or frames, make a GIF or a vertical short, fix
loudness, remove silence, or inspect media properties.

## 1. Find the tools

The FFmpeg MCP server exposes exactly four tools:

- `edit`: the main tool. One call carries every wish for one file.
- `make_short`: a talking-person clip turned into a vertical short.
- `look`: visual inspection of frames from a clip.
- `tool`: dispatcher for detailed operations, called as
  `tool {name, args}`. Names include `probe`, `check`, `cut`,
  `join`, `fit`, `export`, `audio`, `caption`, `loudness`,
  `silence` and `verify`.

- If these tools are among your tools, call them directly.
- Otherwise call `search_mcp_tools` with `ffmpeg video edit`, then
  `call_mcp_tool` with the exact `server_id`, `tool_name` and
  `arguments` it returns.

If none exist, the server is not connected: stop and tell the user
to add and enable the FFmpeg preset in Settings, MCP servers, and
pass workspace trust. Never claim a media file was processed when
no tool ran. Use the shell fallback in section 5 only when the user
agrees or the operation is not exposed by the server.

## 2. Rules for every call

- Use absolute paths for input and output files.
- Never overwrite the input file, and never overwrite an existing
  output, unless the user explicitly asks for that. Only then pass
  the overwrite wish the tool describes.
- Combine all wishes for one file into a single `edit` call (for
  example cut plus resize plus captions) instead of chaining calls
  that each re-encode.
- Use `make_short` only for a clip of a person talking that should
  become a vertical short. For everything else use `edit`.
- Use `look` when the result depends on what is visible in frames.
- For a detailed operation use `tool` with the operation name. When
  unsure about its arguments, ask for its help first (the `tool`
  dispatcher describes how) instead of guessing argument names.
- Relay every warning the server returns to the user, in plain
  words. Warnings often mean a wish was adjusted or dropped.
- Captions from speech need extra setup on the machine (a speech
  model). If the server says it is missing, report that; do not
  invent captions.

### Exact call shapes, copy these

Small models: do not invent wish names. `edit` takes only
`inputs`, `output` and `wishes`. A 3 second vertical cut starting
at 1.5 seconds, 720x1280, audio kept, text at the bottom is one
call (absolute paths in real use):

```json
{
  "inputs": ["/abs/input.mp4"],
  "output": "/abs/output-vertical.mp4",
  "wishes": {
    "only": "0:01.5-0:04.5",
    "frame": "9:16",
    "width": 720,
    "text": ["Akho FFmpeg test"],
    "text_at": "bottom"
  }
}
```

`only` is start-end, `frame` plus `width` sets the exact size,
`text` burns words into the picture (`captions` is a subtitle
file or speech, not burned text). Audio stays unless
`wishes.mute` is true. Extract audio by naming an `.mp3` output
with empty wishes. Inspect with `tool`:
`{"name": "probe", "args": ["/abs/output-vertical.mp4"]}` or
`{"name": "check", "args": ["/abs/output-vertical.mp4"]}`.
Never answer with a text copy of a tool call: call the tool.

## 3. Verify before claiming success

- After a writing call, confirm the output file exists.
- Probe or check the output (`tool` with name `probe` or `check`)
  and compare duration and streams with what was asked for.
- Report the output path, duration and any warnings. If a check
  fails, say so and show the failing check; never report success
  from the call returning alone.

## 4. When the server or ffmpeg is broken

Not every ffmpeg build works. The server needs FFmpeg 6.1 or newer
with common encoders (libx264, libmp3lame, libvpx-vp9, libopus,
zscale). A minimal or old build, or a broken build earlier on PATH
shadowing a good one, makes calls fail.

Tell the user to run, in a terminal:

```bash
npx -y ffmpeg-skill@5.5.0 doctor
```

Doctor names what is missing. Fixes are: install a full FFmpeg 6.1
or newer build, or put the good build first on PATH so `ffmpeg` and
`ffprobe` resolve to it. Do not keep retrying the same failing call.

## 5. Shell fallback (bounded)

Only when the MCP server is unavailable or the operation is not
exposed, and only on local files the user named. Quote every path.
Never fetch arbitrary URLs. Keep commands small and check the
output afterwards with ffprobe.

Probe a file:

```bash
ffprobe -hide_banner -i "input.mp4"
```

Decide stream copy versus re-encode: copy (`-c copy`) is fast and
lossless but only works when the container accepts the existing
codecs and cuts land on keyframes. Re-encode when changing codec,
size, frame rate, or cutting frame-accurately.

Web MP4 (H.264 plus AAC, faststart):

```bash
ffmpeg -i "input.mov" -c:v libx264 -pix_fmt yuv420p -c:a aac -movflags +faststart "output.mp4"
```

Extract audio:

```bash
ffmpeg -i "input.mp4" -vn -c:a libmp3lame -q:a 2 "output.mp3"
```

Join files with the same codecs (list file, one `file 'path'` line
per input):

```bash
ffmpeg -f concat -safe 0 -i "list.txt" -c copy "joined.mp4"
```

GIF from a short segment:

```bash
ffmpeg -ss 2 -t 3 -i "input.mp4" -vf "fps=12,scale=480:-1:flags=lanczos" "output.gif"
```

Resource restraint: prefer stream copy when it is correct, avoid
re-encoding long files for a small change, and do not start several
heavy encodes at once.
