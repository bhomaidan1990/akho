#!/bin/sh
# Sourced by up.sh and down.sh. Stops only a host process whose command
# line verifies as the legacy ollama-forwarder. A reused, foreign, dead,
# or invalid pid is never killed; the stale files are removed and the
# exact state is reported.
stop_stale_forwarder_pid() {
  [ -f .akho-ollama-forwarder.pid ] || return 0
  forwarder_pid=$(cat .akho-ollama-forwarder.pid 2>/dev/null || true)
  case "$forwarder_pid" in
    ''|*[!0-9]*)
      echo "warning: ignoring invalid legacy ollama-forwarder pid file, not killing any process" >&2
      ;;
    *)
      forwarder_cmdline=$(tr '\0' ' ' < "/proc/$forwarder_pid/cmdline" 2>/dev/null || true)
      case "$forwarder_cmdline" in
        *ollama-forwarder*)
          kill "$forwarder_pid" 2>/dev/null || true
          echo "stopped verified legacy ollama-forwarder host process $forwarder_pid"
          ;;
        *)
          if kill -0 "$forwarder_pid" 2>/dev/null; then
            echo "warning: legacy ollama-forwarder pid $forwarder_pid is not a verified ollama-forwarder process, not killing it" >&2
          else
            echo "removed stale legacy ollama-forwarder pid file for dead process $forwarder_pid"
          fi
          ;;
      esac
      ;;
  esac
  rm -f .akho-ollama-forwarder.pid .akho-ollama-forwarder.log
}
