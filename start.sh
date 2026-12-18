#!/usr/bin/env bash
set -eo pipefail

PROJECT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PIDS_DIR="$PROJECT_ROOT/.pids"
LOGS_DIR="$PROJECT_ROOT/logs"
APP_PORT="${VOICENOTE_PORT:-8810}"
CLOUD_ONLY=0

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

if [[ -f "$PROJECT_ROOT/.env" ]]; then
  set -a
  # shellcheck disable=SC1091
  source "$PROJECT_ROOT/.env"
  set +a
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

cleanup() {
  local status=$?
  trap '' INT TERM
  trap - EXIT
  local pid
  for pid in "${owned_pids[@]}"; do
    if [[ "$pid" =~ ^[1-9][0-9]*$ ]] && kill -0 "$pid" 2>/dev/null; then
      kill -TERM "$pid" 2>/dev/null || true
    fi
  done
  local pf
  for pf in "${owned_pidfiles[@]}"; do
    if [[ -f "$pf" ]]; then
      local fpid
      fpid="$(head -n 1 "$pf" 2>/dev/null | tr -d '[:space:]' || true)"
      if [[ "$fpid" =~ ^[1-9][0-9]*$ ]] && kill -0 "$fpid" 2>/dev/null; then
        kill -TERM "$fpid" 2>/dev/null || true
      fi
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

check_qwen_llama() {
  "$PROJECT_ROOT/.venv/bin/python" - "$1" <<'PY' >/dev/null 2>&1
import httpx, sys
port = sys.argv[1]
try:
    r = httpx.get(f"http://127.0.0.1:{port}/v1/models", timeout=1.5)
    ids = [str(m.get("id", "")).lower() for m in r.json().get("data", [])]
    sys.exit(0 if r.status_code == 200 and any("qwen3.5" in i or "qwen" in i for i in ids) else 1)
except Exception:
    sys.exit(1)
PY
}

check_whisper() {
  "$PROJECT_ROOT/.venv/bin/python" - "$1" <<'PY' >/dev/null 2>&1
import httpx, sys
port = sys.argv[1]
try:
    r = httpx.get(f"http://127.0.0.1:{port}/", timeout=1.5)
    sys.exit(0 if r.status_code < 500 else 1)
except Exception:
    sys.exit(1)
PY
}

if port_listening "$APP_PORT"; then
  echo "❌ Port $APP_PORT is already in use. Stop the existing listener or pass --port." >&2
  exit 1
fi

LLAMA_PORT=8080
LLAMA_SHARED=false
WHISPER_PORT=18081
WHISPER_SHARED=false

if [[ "$CLOUD_ONLY" -eq 0 ]]; then
  # 1. Shared Qwen3.5 llama-server coexistence on :8080 (fallback :18080)
  if port_listening 8080; then
    if check_qwen_llama 8080; then
      LLAMA_SHARED=true
      export LLAMA_SERVER_URL="http://127.0.0.1:8080/v1"
      echo "✓ Reusing healthy Qwen3.5 llama-server on http://127.0.0.1:8080 (read-only)."
    else
      LLAMA_PORT=18080
      export LLAMA_SERVER_URL="http://127.0.0.1:18080/v1"
      if ! port_listening 18080 && [[ -f "${VOICENOTE_MODELS_DIR:-$PROJECT_ROOT/models}/Qwen3.5-9B-Q6_K.gguf" || -n "$(find "${VOICENOTE_MODELS_DIR:-$PROJECT_ROOT/models}" -maxdepth 1 -name 'Qwen3.5-*.gguf' 2>/dev/null | head -n 1)" ]]; then
        "$PROJECT_ROOT/scripts/start_llama.sh" --port 18080 > "$LOGS_DIR/llama.log" 2>&1 &
        lpid=$!
        echo "$lpid" > "$PIDS_DIR/llama.pid"
        owned_pids+=("$lpid")
        owned_pidfiles+=("$PIDS_DIR/llama.pid")
      fi
    fi
  else
    export LLAMA_SERVER_URL="http://127.0.0.1:8080/v1"
    if [[ -n "$(find "${VOICENOTE_MODELS_DIR:-$PROJECT_ROOT/models}" -maxdepth 1 -name 'Qwen3.5-*.gguf' 2>/dev/null | head -n 1)" ]]; then
      "$PROJECT_ROOT/scripts/start_llama.sh" --port 8080 > "$LOGS_DIR/llama.log" 2>&1 &
      lpid=$!
      echo "$lpid" > "$PIDS_DIR/llama.pid"
      owned_pids+=("$lpid")
      owned_pidfiles+=("$PIDS_DIR/llama.pid")
    fi
  fi

  # 2. Whisper coexistence: reuse :8081 read-only if running, else launch safe :18081
  if port_listening 8081 && check_whisper 8081; then
    WHISPER_PORT=8081
    WHISPER_SHARED=true
    export WHISPER_SERVER_URL="http://127.0.0.1:8081"
    echo "✓ Reusing healthy whisper-server on http://127.0.0.1:8081 (read-only)."
  else
    export WHISPER_SERVER_URL="http://127.0.0.1:18081"
    if ! port_listening 18081 && [[ -f "${VOICENOTE_MODELS_DIR:-$PROJECT_ROOT/models}/ggml-large-v3-turbo.bin" ]]; then
      "$PROJECT_ROOT/scripts/start_whisper.sh" --port 18081 > "$LOGS_DIR/whisper.log" 2>&1 &
      wpid=$!
      echo "$wpid" > "$PIDS_DIR/whisper.pid"
      owned_pids+=("$wpid")
      owned_pidfiles+=("$PIDS_DIR/whisper.pid")
    fi
  fi
fi

export VOICENOTE_PORT="$APP_PORT"
cd "$PROJECT_ROOT"
"$PROJECT_ROOT/.venv/bin/python" -m uvicorn voicenotetaker.main:app --host 127.0.0.1 --port "$APP_PORT" > "$LOGS_DIR/app.log" 2>&1 &
apid=$!
echo "$apid" > "$PIDS_DIR/app.pid"
owned_pids+=("$apid")
owned_pidfiles+=("$PIDS_DIR/app.pid")

echo "Waiting for VoiceNoteTaker at http://127.0.0.1:${APP_PORT}/api/health ..."
for _ in $(seq 1 40); do
  if ! kill -0 "$apid" 2>/dev/null; then
    echo "❌ VoiceNoteTaker server stopped unexpectedly. See $LOGS_DIR/app.log" >&2
    tail -n 20 "$LOGS_DIR/app.log" >&2 || true
    exit 1
  fi
  if "$PROJECT_ROOT/.venv/bin/python" -c "import httpx,sys; r=httpx.get('http://127.0.0.1:${APP_PORT}/api/health',timeout=1.5); sys.exit(0 if r.status_code==200 and r.json().get('ready') else 1)" 2>/dev/null; then
    break
  fi
  sleep 0.5
done

echo ""
echo "================================================================================"
echo "  VoiceNoteTaker is READY!"
echo "  • Web App & API : http://127.0.0.1:${APP_PORT}"
echo "  • Local LLM     : ${LLAMA_SERVER_URL:-not started} (shared=${LLAMA_SHARED})"
echo "  • Whisper STT   : ${WHISPER_SERVER_URL:-not started} (shared=${WHISPER_SHARED})"
echo "  • Stop          : Press Ctrl+C or run ./stop.sh"
echo "================================================================================"

if command -v open >/dev/null 2>&1; then
  open "http://127.0.0.1:${APP_PORT}" || true
elif command -v xdg-open >/dev/null 2>&1; then
  xdg-open "http://127.0.0.1:${APP_PORT}" || true
fi

wait "$apid"
