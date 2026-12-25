#!/bin/sh
set -eu

HERE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
APP_ROOT=$(CDPATH= cd -- "$HERE/../.." && pwd)
ELECTRON="$APP_ROOT/continue-desktop"

if [ ! -x "$ELECTRON" ]; then
  printf '%s\n' "Continue Desktop executable is unavailable; reinstall the application." >&2
  exit 1
fi

export ELECTRON_RUN_AS_NODE=1
export CONTINUE_BROWSER_EXTENSION_ID=pjnnfabgdliijhdadaiaagbagjgehfnf
exec "$ELECTRON" "$HERE/native-host.cjs" "$@"
