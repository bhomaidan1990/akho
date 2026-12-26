# FFmpeg skill and MCP preset

Akho can edit local audio and video through the third-party
[ffmpeg-skill](https://github.com/kajisho5/ffmpeg-skill) MCP server
(MIT), guided by the bundled `ffmpeg` skill. The preset pins
`ffmpeg-skill@5.5.0`; nothing is downloaded or installed by adding
the preset, npx fetches the pinned package on first start.

## Setup

1. Install FFmpeg 6.1 or newer with the common encoders
   (libx264, libmp3lame, libvpx-vp9, libopus, zscale) and Node.js
   18 or newer with npx, on the PATH the app inherits. Python is
   not needed for ffmpeg-skill 5.x.
2. Check the machine before first use:

   ```bash
   npx -y ffmpeg-skill@5.5.0 doctor
   ```

   Doctor must report ready. Not every ffmpeg build works: an old
   build (below 6.1), a minimal build missing encoders, or a broken
   build earlier on PATH shadowing a good one all fail doctor. Fix
   PATH so `ffmpeg` and `ffprobe` resolve to the good build, or
   install a full build.

3. In Akho, open Settings, MCP servers, add the FFmpeg preset,
   enable it, and pass workspace trust. The preset starts disabled
   on purpose.
4. Captions from speech need extra setup (a speech model) on the
   machine; doctor reports whether it is present. Everything else
   works without it.

Every MCP call asks before it runs, and calls write media files to
the paths the model proposes. The bundled skill tells the model to
use absolute paths, never overwrite input or existing output unless
you explicitly ask, relay server warnings, and probe or check the
output before claiming success. There is no Akho-side tool
allowlist for this preset: workspace trust and per-call approval
are the boundary.

## Tools the model sees

The 5.5.0 server exposes exactly four MCP tools:

- `edit`: one call carries every wish for one file (cut, resize,
  captions, loudness, and so on) and encodes once.
- `make_short`: a talking-person clip turned into a vertical short.
- `look`: visual inspection of frames from a clip.
- `tool`: dispatcher for detailed operations as `tool {name, args}`,
  with names such as `probe`, `check`, `cut`, `join`, `fit`,
  `export`, `audio`, `caption`, `loudness`, `silence` and `verify`.

## Example prompts

- "Cut the first 10 seconds off /home/me/clips/intro.mp4 and save
  it as intro-short.mp4 next to it."
- "Convert /home/me/clips/screen.mov to a web MP4 at most 720p and
  check the result."
- "Extract the audio from /home/me/clips/talk.mp4 as MP3."
- "Make a vertical short from /home/me/clips/talk.mp4."
- "Probe /home/me/clips/talk.mp4 and tell me its duration, codecs
  and loudness."

## Docker note

The Docker runtime image includes `ffmpeg` so the shell fallback
recipes in the skill work there. The bookworm base ships FFmpeg
5.1, which is below the 6.1 minimum of ffmpeg-skill 5.x, so the
MCP preset doctor will fail inside Docker until the base image
moves to a release with FFmpeg 6.1 or newer. The image also has no
network guarantee for npx to fetch the pinned package. Treat the
preset as a desktop feature for now; the Docker ffmpeg is for
direct shell use. Adding ffmpeg also grows the runtime image
noticeably, which is the tradeoff for having media tools available.

## Verify a machine

```bash
scripts/verify-ffmpeg-skill.sh
```

The script checks ffmpeg and ffprobe, the bundled skill file, and
runs the pinned doctor. It exits non-zero when doctor is not
ready; a broken setup is a failure, not a warning.

Upstream: https://github.com/kajisho5/ffmpeg-skill
