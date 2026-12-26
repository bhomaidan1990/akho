#!/usr/bin/env bash
# Verify the FFmpeg skill and the pinned ffmpeg-skill MCP package.
# Fails honestly: a doctor that is not ready is a failure, not a warning.
set -euo pipefail

echo "==> Checking ffmpeg / ffprobe"
command -v ffmpeg >/dev/null || { echo "FAIL: ffmpeg not on PATH"; exit 1; }
command -v ffprobe >/dev/null || { echo "FAIL: ffprobe not on PATH"; exit 1; }
ffmpeg -version | head -1
ffprobe -version | head -1

echo "==> Checking bundled skill file"
SKILL="${1:-desktop/skills/ffmpeg/SKILL.md}"
if [[ -f "$SKILL" ]]; then
  echo "OK: $SKILL"
else
  echo "FAIL: missing $SKILL"
  exit 1
fi

echo "==> Checking npx + ffmpeg-skill doctor (pinned, needs network on first run)"
command -v npx >/dev/null || { echo "FAIL: npx not on PATH"; exit 1; }
if npx -y ffmpeg-skill@5.5.0 doctor; then
  echo "OK: doctor ready"
else
  echo "FAIL: ffmpeg-skill doctor is not ready (see output above)."
  echo "Common causes: FFmpeg older than 6.1, missing encoders"
  echo "(libx264, libmp3lame, libvpx-vp9, libopus, zscale), or a broken"
  echo "ffmpeg earlier on PATH shadowing a good build."
  exit 1
fi

echo "All checks passed."
