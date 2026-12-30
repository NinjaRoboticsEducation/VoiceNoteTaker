#!/usr/bin/env bash
set -eo pipefail

PROJECT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PIDS_DIR="$PROJECT_ROOT/.pids"
LOGS_DIR="$PROJECT_ROOT/logs"
APP_PORT="${VOICENOTE_PORT:-8810}"
CLOUD_ONLY=0
LLAMA_WAIT_SECONDS="${VOICENOTE_LLAMA_WAIT_SECONDS:-240}"
APP_WAIT_SECONDS="${VOICENOTE_APP_WAIT_SECONDS:-180}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --port) APP_PORT="${2:-8810}"; shift 2 ;;
    --cloud-only) CLOUD_ONLY=1; shift ;;
    -h|--help)
      echo "Usage: ./start.sh [--port 8810] [--cloud-only]"
      exit 0
      ;;
    *) echo "Unknown argument: $1" >&2; exit 1 ;;
  esac
done

mkdir -p "$PIDS_DIR" "$LOGS_DIR" "$PROJECT_ROOT/data" "$PROJECT_ROOT/models"

CALLER_MODELS_DIR="${VOICENOTE_MODELS_DIR:-}"
if [[ -f "$PROJECT_ROOT/.env" ]]; then
  set -a
  # shellcheck disable=SC1091
  source "$PROJECT_ROOT/.env"
  set +a
fi
[[ -n "$CALLER_MODELS_DIR" ]] && export VOICENOTE_MODELS_DIR="$CALLER_MODELS_DIR"

LOCAL_TIER=""
if [[ -f "$PROJECT_ROOT/data/settings.json" ]]; then
  SETTINGS_INFO="$("$PROJECT_ROOT/.venv/bin/python" - "$PROJECT_ROOT/data/settings.json" "$PROJECT_ROOT" "${VOICENOTE_MODELS_DIR:-$PROJECT_ROOT/models}" <<'PY' 2>/dev/null || true
import json, os, sys
from pathlib import Path

settings_path = Path(sys.argv[1])
project_root = Path(sys.argv[2]).resolve()
models_env = Path(os.path.expandvars(os.path.expanduser(sys.argv[3]))).resolve()
echo_models = (project_root.parent / "EchoLearning" / "models").resolve()
local_models = (project_root / "models").resolve()

use_shared = None
local_tier = ""
try:
    data = json.loads(settings_path.read_text(encoding="utf-8"))
    if isinstance(data, dict):
        use_shared = data.get("use_shared_echolearning_models")
        local_tier = str(data.get("local_llm_tier") or "").strip()
except Exception:
    pass

if use_shared is False and models_env == echo_models:
    resolved_dir = local_models
elif use_shared is True and echo_models.is_dir():
    resolved_dir = echo_models
else:
    resolved_dir = models_env

print(f"{resolved_dir}\t{local_tier}")
PY
)"
  if [[ -n "$SETTINGS_INFO" ]]; then
    RESOLVED_MODELS_DIR="${SETTINGS_INFO%%$'\t'*}"
    LOCAL_TIER="${SETTINGS_INFO#*$'\t'}"
    [[ "$RESOLVED_MODELS_DIR" == "$SETTINGS_INFO" ]] && LOCAL_TIER=""
    if [[ -n "$RESOLVED_MODELS_DIR" ]]; then
      export VOICENOTE_MODELS_DIR="$RESOLVED_MODELS_DIR"
    fi
  fi
fi

LOCK="$PIDS_DIR/launcher.lock"
if ! mkdir "$LOCK" 2>/dev/null; then
  owner_pid="$(head -n 1 "$LOCK/owner" 2>/dev/null | tr -d '[:space:]' || true)"
  if [[ "$owner_pid" =~ ^[1-9][0-9]*$ ]] && kill -0 "$owner_pid" 2>/dev/null; then
    echo "VoiceNoteTaker is already running (PID $owner_pid)." >&2
    exit 1
  fi
  rm -rf "$LOCK"
  mkdir "$LOCK"
fi
printf '%s\n%s\n' "$$" "$(ps -p "$$" -o lstart= 2>/dev/null || true)" > "$LOCK/owner"

owned_pids=()
owned_pidfiles=()

terminate_with_escalation() {
  local pid="$1"
  if [[ ! "$pid" =~ ^[1-9][0-9]*$ ]] || ! kill -0 "$pid" 2>/dev/null; then
    return 0
  fi
  kill -TERM "$pid" 2>/dev/null || true
  local i
  for i in $(seq 1 25); do
    kill -0 "$pid" 2>/dev/null || { wait "$pid" 2>/dev/null || true; return 0; }
    sleep 0.2
  done
  kill -KILL "$pid" 2>/dev/null || true
  wait "$pid" 2>/dev/null || true
}

cleanup() {
  local status=$?
  trap '' INT TERM
  trap - EXIT
  local pid
  for pid in "${owned_pids[@]}"; do
    terminate_with_escalation "$pid"
  done
  local pf
  for pf in "${owned_pidfiles[@]}"; do
    if [[ -f "$pf" ]]; then
      local fpid
      fpid="$(head -n 1 "$pf" 2>/dev/null | tr -d '[:space:]' || true)"
      terminate_with_escalation "$fpid"
      rm -f "$pf"
    fi
  done
  rm -f "$LOCK/owner"
  rmdir "$LOCK" 2>/dev/null || true
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

port_listening() {
  lsof -nP -iTCP:"$1" -sTCP:LISTEN >/dev/null 2>&1
}

# Echoes one of: ready | loading | foreign | down
probe_qwen_llama() {
  "$PROJECT_ROOT/.venv/bin/python" - "$1" <<'PY' 2>/dev/null || echo "down"
import httpx, sys
port = sys.argv[1]
try:
    r = httpx.get(f"http://127.0.0.1:{port}/v1/models", timeout=2.5)
except Exception:
    print("down")
    sys.exit(0)
if r.status_code == 503:
    print("loading")
    sys.exit(0)
body_lower = (r.text or "").lower()
if "loading" in body_lower and "model" in body_lower:
    print("loading")
    sys.exit(0)
if r.status_code == 200:
    try:
        ids = [str(m.get("id", "")).lower() for m in (r.json().get("data") or [])]
        if any("qwen3.5" in i or "qwen" in i for i in ids):
            print("ready")
            sys.exit(0)
    except Exception:
        pass
print("foreign")
PY
}

wait_for_loading_llama() {
  local port="$1"
  local max_wait="$LLAMA_WAIT_SECONDS"
  local elapsed=0
  echo "⏳ Waiting for llama-server on :${port} to finish loading model (up to ${max_wait}s)..." >&2
  while [[ "$elapsed" -lt "$max_wait" ]]; do
    local st
    st="$(probe_qwen_llama "$port")"
    if [[ "$st" == "ready" ]]; then
      echo "ready"
      return 0
    fi
    if [[ "$st" == "foreign" || "$st" == "down" ]]; then
      echo "$st"
      return 1
    fi
    sleep 2
    elapsed=$((elapsed + 2))
  done
  echo "loading"
  return 1
}

check_whisper() {
  "$PROJECT_ROOT/.venv/bin/python" - "$1" <<'PY' 2>/dev/null || echo "down"
import httpx, sys
port = sys.argv[1]
try:
    r = httpx.get(f"http://127.0.0.1:{port}/", timeout=2.0)
except Exception:
    print("down")
    sys.exit(0)
if r.status_code == 503:
    print("loading")
elif r.status_code < 500:
    print("ready")
else:
    print("down")
PY
}

has_local_qwen_gguf() {
  local dir="${VOICENOTE_MODELS_DIR:-$PROJECT_ROOT/models}"
  [[ -n "$(find "$dir" -maxdepth 1 -name 'Qwen3.5-*.gguf' -type f 2>/dev/null | head -n 1)" ]]
}

launch_llama() {
  local port="$1"
  local args=("--port" "$port")
  if [[ -n "$LOCAL_TIER" ]]; then
    args+=("--model" "$LOCAL_TIER")
  fi
  "$PROJECT_ROOT/scripts/start_llama.sh" "${args[@]}" > "$LOGS_DIR/llama.log" 2>&1 &
  lpid=$!
  echo "$lpid" > "$PIDS_DIR/llama.pid"
  owned_pids+=("$lpid")
  owned_pidfiles+=("$PIDS_DIR/llama.pid")
}

if port_listening "$APP_PORT"; then
  echo "❌ Port $APP_PORT is already in use. Stop the existing listener or pass --port." >&2
  exit 1
fi

LLAMA_PORT=8080
LLAMA_SHARED=false
LLAMA_SHOULD_LAUNCH=false
LLAMA_LAUNCHED=false
LLAMA_PID=""
WHISPER_PORT=18081
WHISPER_SHARED=false
WHISPER_SHOULD_LAUNCH=false
WHISPER_LAUNCHED=false
WHISPER_PID=""

if [[ "$CLOUD_ONLY" -eq 0 ]]; then
  # 1. Qwen3.5 llama-server coexistence on :8080 (with loading wait & :18080 reuse/fallback)
  reused_llama=false
  if port_listening 8080; then
    st8080="$(probe_qwen_llama 8080)"
    if [[ "$st8080" == "loading" ]]; then
      st8080="$(wait_for_loading_llama 8080 || true)"
    fi
    if [[ "$st8080" == "ready" ]]; then
      LLAMA_PORT=8080
      LLAMA_SHARED=true
      export LLAMA_SERVER_URL="http://127.0.0.1:8080/v1"
      echo "✓ Reusing healthy Qwen3.5 llama-server on http://127.0.0.1:8080 (read-only)."
      reused_llama=true
    else
      echo "ℹ️  Port 8080 is busy ($st8080); checking fallback port 18080..."
    fi
  fi

  if [[ "$reused_llama" = false ]] && port_listening 18080; then
    st18080="$(probe_qwen_llama 18080)"
    if [[ "$st18080" == "loading" ]]; then
      st18080="$(wait_for_loading_llama 18080 || true)"
    fi
    if [[ "$st18080" == "ready" ]]; then
      LLAMA_PORT=18080
      LLAMA_SHARED=true
      export LLAMA_SERVER_URL="http://127.0.0.1:18080/v1"
      echo "✓ Reusing healthy Qwen3.5 llama-server on http://127.0.0.1:18080 (read-only)."
      reused_llama=true
    fi
  fi

  if [[ "$reused_llama" = false ]]; then
    if ! port_listening 8080; then
      LLAMA_PORT=8080
    elif ! port_listening 18080; then
      LLAMA_PORT=18080
    fi
    export LLAMA_SERVER_URL="http://127.0.0.1:${LLAMA_PORT}/v1"
    if ! port_listening "$LLAMA_PORT" && has_local_qwen_gguf; then
      # Defer spawning llama-server until after Uvicorn binds /api/health/live
      LLAMA_SHOULD_LAUNCH=true
    fi
  fi

  # 2. Whisper coexistence: reuse :8081 read-only if running, else launch safe :18081 after Uvicorn
  if port_listening 8081 && [[ "$(check_whisper 8081)" == "ready" ]]; then
    WHISPER_PORT=8081
    WHISPER_SHARED=true
    export WHISPER_SERVER_URL="http://127.0.0.1:8081"
    echo "✓ Reusing healthy whisper-server on http://127.0.0.1:8081 (read-only)."
  else
    export WHISPER_SERVER_URL="http://127.0.0.1:18081"
    if ! port_listening 18081 && [[ -f "${VOICENOTE_MODELS_DIR:-$PROJECT_ROOT/models}/ggml-large-v3-turbo.bin" ]]; then
      WHISPER_SHOULD_LAUNCH=true
    fi
  fi
fi

export VOICENOTE_PORT="$APP_PORT"
cd "$PROJECT_ROOT"
"$PROJECT_ROOT/.venv/bin/python" -u -m uvicorn voicenotetaker.main:app --host 127.0.0.1 --port "$APP_PORT" > "$LOGS_DIR/app.log" 2>&1 &
apid=$!
echo "$apid" > "$PIDS_DIR/app.pid"
owned_pids+=("$apid")
owned_pidfiles+=("$PIDS_DIR/app.pid")

echo "Waiting for VoiceNoteTaker at http://127.0.0.1:${APP_PORT}/api/health/live (up to ${APP_WAIT_SECONDS}s) ..."
app_ready=false
has_curl=false
command -v curl >/dev/null 2>&1 && has_curl=true
max_polls=$(( APP_WAIT_SECONDS * 2 ))
for i in $(seq 1 "$max_polls"); do
  if ! kill -0 "$apid" 2>/dev/null; then
    echo "❌ VoiceNoteTaker server stopped unexpectedly. See $LOGS_DIR/app.log" >&2
    tail -n 20 "$LOGS_DIR/app.log" >&2 || true
    exit 1
  fi
  if [[ "$has_curl" = true ]]; then
    health_body="$(curl -fsS --max-time 3 "http://127.0.0.1:${APP_PORT}/api/health/live" 2>/dev/null || true)"
    if [[ "$health_body" == *'"ready":true'* || "$health_body" == *'"ready": true'* ]]; then
      app_ready=true
      break
    fi
  elif "$PROJECT_ROOT/.venv/bin/python" -c "import httpx,sys; r=httpx.get('http://127.0.0.1:${APP_PORT}/api/health/live',timeout=3.0); sys.exit(0 if r.status_code==200 and r.json().get('ready') else 1)" 2>/dev/null; then
    app_ready=true
    break
  fi
  if (( i % 30 == 0 )); then
    elapsed=$(( i / 2 ))
    echo "⏳ Still starting VoiceNoteTaker API (${elapsed}s / ${APP_WAIT_SECONDS}s)..."
  fi
  sleep 0.5
done

if [[ "$app_ready" = false ]]; then
  echo "❌ VoiceNoteTaker API failed to become ready in time (${APP_WAIT_SECONDS}s). See $LOGS_DIR/app.log" >&2
  tail -n 20 "$LOGS_DIR/app.log" >&2 || true
  exit 1
fi

# Launch heavy local model servers AFTER Uvicorn is ready so USB/disk I/O doesn't starve startup
if [[ "$LLAMA_SHOULD_LAUNCH" = true ]]; then
  launch_llama "$LLAMA_PORT"
  LLAMA_LAUNCHED=true
  LLAMA_PID="$(head -n 1 "$PIDS_DIR/llama.pid" 2>/dev/null || true)"
fi
if [[ "$WHISPER_SHOULD_LAUNCH" = true ]]; then
  if [[ "$LLAMA_LAUNCHED" = true ]]; then
    sleep 1
  fi
  "$PROJECT_ROOT/scripts/start_whisper.sh" --port 18081 > "$LOGS_DIR/whisper.log" 2>&1 &
  wpid=$!
  echo "$wpid" > "$PIDS_DIR/whisper.pid"
  owned_pids+=("$wpid")
  owned_pidfiles+=("$PIDS_DIR/whisper.pid")
  WHISPER_LAUNCHED=true
  WHISPER_PID="$wpid"
fi

# Verify spawned child processes didn't exit early and report accurate status
LLAMA_STATUS="not started"
if [[ "$LLAMA_SHARED" = true ]]; then
  LLAMA_STATUS="ready (reused)"
elif [[ "$LLAMA_LAUNCHED" = true ]]; then
  if [[ -n "$LLAMA_PID" ]] && ! kill -0 "$LLAMA_PID" 2>/dev/null; then
    LLAMA_STATUS="failed (see logs/llama.log)"
    echo "⚠️  llama-server exited early. Tail of $LOGS_DIR/llama.log:" >&2
    tail -n 10 "$LOGS_DIR/llama.log" >&2 || true
  else
    lstate="$(probe_qwen_llama "$LLAMA_PORT")"
    if [[ "$lstate" == "ready" ]]; then
      LLAMA_STATUS="ready"
    elif [[ "$lstate" == "loading" || "$lstate" == "down" ]]; then
      LLAMA_STATUS="loading (background)"
    else
      LLAMA_STATUS="$lstate"
    fi
  fi
fi

WHISPER_STATUS="not started"
if [[ "$WHISPER_SHARED" = true ]]; then
  WHISPER_STATUS="ready (reused)"
elif [[ "$WHISPER_LAUNCHED" = true ]]; then
  if [[ -n "$WHISPER_PID" ]] && ! kill -0 "$WHISPER_PID" 2>/dev/null; then
    WHISPER_STATUS="failed (see logs/whisper.log)"
    echo "⚠️  whisper-server exited early. Tail of $LOGS_DIR/whisper.log:" >&2
    tail -n 10 "$LOGS_DIR/whisper.log" >&2 || true
  else
    wstate="$(check_whisper "$WHISPER_PORT")"
    if [[ "$wstate" == "ready" ]]; then
      WHISPER_STATUS="ready"
    elif [[ "$wstate" == "loading" || "$wstate" == "down" ]]; then
      WHISPER_STATUS="loading (background)"
    else
      WHISPER_STATUS="$wstate"
    fi
  fi
fi

echo ""
echo "================================================================================"
echo "  VoiceNoteTaker is READY!"
echo "  • Web App & API : http://127.0.0.1:${APP_PORT}"
echo "  • Models Dir    : ${VOICENOTE_MODELS_DIR:-$PROJECT_ROOT/models}"
echo "  • Local LLM     : ${LLAMA_SERVER_URL:-not started} · status=${LLAMA_STATUS} (tier=${LOCAL_TIER:-default})"
echo "  • Whisper STT   : ${WHISPER_SERVER_URL:-not started} · status=${WHISPER_STATUS}"
echo "  • Stop          : Press Ctrl+C or run ./stop.sh"
echo "================================================================================"

if command -v open >/dev/null 2>&1; then
  open "http://127.0.0.1:${APP_PORT}" || true
elif command -v xdg-open >/dev/null 2>&1; then
  xdg-open "http://127.0.0.1:${APP_PORT}" || true
fi

wait "$apid"
