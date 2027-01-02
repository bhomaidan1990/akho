# Sourced by up.sh and down.sh. Stops only a host process whose command
# line contains the exact ollama-forwarder.py script token. A reused,
# foreign, dead, or invalid pid is never killed; the stale files are
# removed and the exact state is reported.
forwarder_cmdline_is_verified() {
  tr '\0' '\n' < "/proc/$1/cmdline" 2>/dev/null | grep -Eq '(^|/)ollama-forwarder\.py$'
}
forwarder_is_alive() {
  kill -0 "$1" 2>/dev/null || return 1
  [ "$(awk '{print $3}' "/proc/$1/stat" 2>/dev/null)" != "Z" ]
}
stop_stale_forwarder_pid() {
  [ -f .akho-ollama-forwarder.pid ] || return 0
  forwarder_pid=$(cat .akho-ollama-forwarder.pid 2>/dev/null || true)
  case "$forwarder_pid" in
    ''|*[!0-9]*|0|1|0*)
      echo "warning: ignoring invalid legacy ollama-forwarder pid file, not killing any process" >&2
      ;;
    *)
      if forwarder_cmdline_is_verified "$forwarder_pid"; then
        kill "$forwarder_pid" 2>/dev/null || true
        forwarder_wait=0
        while forwarder_is_alive "$forwarder_pid" && [ "$forwarder_wait" -lt 50 ]; do
          sleep 0.1
          forwarder_wait=$((forwarder_wait + 1))
        done
        if forwarder_is_alive "$forwarder_pid" && forwarder_cmdline_is_verified "$forwarder_pid"; then
          kill -9 "$forwarder_pid" 2>/dev/null || true
          forwarder_wait=0
          while forwarder_is_alive "$forwarder_pid" && [ "$forwarder_wait" -lt 50 ]; do
            sleep 0.1
            forwarder_wait=$((forwarder_wait + 1))
          done
        fi
        if forwarder_is_alive "$forwarder_pid"; then
          echo "warning: verified legacy ollama-forwarder host process $forwarder_pid did not stop, keeping pid file" >&2
          return 0
        fi
        echo "stopped verified legacy ollama-forwarder host process $forwarder_pid"
      elif forwarder_is_alive "$forwarder_pid"; then
        echo "warning: legacy ollama-forwarder pid $forwarder_pid is not a verified ollama-forwarder process, not killing it" >&2
      else
        echo "removed stale legacy ollama-forwarder pid file for dead process $forwarder_pid"
      fi
      ;;
  esac
  rm -f .akho-ollama-forwarder.pid .akho-ollama-forwarder.log
}
