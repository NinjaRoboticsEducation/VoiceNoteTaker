#!/usr/bin/env bash
set -euo pipefail

PROJECT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PIDS_DIR="$PROJECT_ROOT/.pids"

terminate_pid() {
  local pid="$1"
  if [[ ! "$pid" =~ ^[1-9][0-9]*$ ]] || ! kill -0 "$pid" 2>/dev/null; then
    return 0
  fi
  kill -TERM "$pid" 2>/dev/null || true
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    kill -0 "$pid" 2>/dev/null || return 0
    sleep 0.15
  done
  kill -KILL "$pid" 2>/dev/null || true
}

stopped=false
for pf in "$PIDS_DIR/app.pid" "$PIDS_DIR/live_stt.pid" "$PIDS_DIR/whisper_tiny.pid" "$PIDS_DIR/whisper.pid" "$PIDS_DIR/llama.pid"; do
  if [[ -f "$pf" ]]; then
    pid="$(head -n 1 "$pf" 2>/dev/null | tr -d '[:space:]' || true)"
    if [[ "$pid" =~ ^[1-9][0-9]*$ ]] && kill -0 "$pid" 2>/dev/null; then
      cmd="$(ps -ww -p "$pid" -o command= 2>/dev/null || true)"
      if [[ "$cmd" == *"$PROJECT_ROOT"* || "$cmd" == *voicenotetaker* || "$cmd" == *llama-server* || "$cmd" == *whisper-server* || "$cmd" == *sensevoice_worker* ]]; then
        terminate_pid "$pid"
        stopped=true
      fi
    fi
    rm -f "$pf"
  fi
done

LOCK="$PIDS_DIR/launcher.lock"
if [[ -f "$LOCK/owner" ]]; then
  owner_pid="$(head -n 1 "$LOCK/owner" 2>/dev/null | tr -d '[:space:]' || true)"
  if [[ "$owner_pid" =~ ^[1-9][0-9]*$ ]] && kill -0 "$owner_pid" 2>/dev/null; then
    owner_cmd="$(ps -ww -p "$owner_pid" -o command= 2>/dev/null || true)"
    if [[ "$owner_cmd" == *start.sh* ]]; then
      terminate_pid "$owner_pid"
      stopped=true
    fi
  fi
  rm -f "$LOCK/owner"
  rmdir "$LOCK" 2>/dev/null || true
fi

if [[ "$stopped" = true ]]; then
  echo "Stopped VoiceNoteTaker owned services."
else
  echo "No owned VoiceNoteTaker processes running; cleaned stale PID files."
fi
