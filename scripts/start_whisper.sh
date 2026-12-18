#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
MODELS_DIR="${VOICENOTE_MODELS_DIR:-${SHARED_MODELS_DIR:-$PROJECT_ROOT/models}}"

if [[ -f "$PROJECT_ROOT/.env" ]]; then
  set -a
  # shellcheck disable=SC1091
  source "$PROJECT_ROOT/.env"
  set +a
  MODELS_DIR="${VOICENOTE_MODELS_DIR:-${SHARED_MODELS_DIR:-$MODELS_DIR}}"
fi

WHISPER_PORT="${VOICENOTE_WHISPER_PORT:-18081}"
MODEL_NAME="ggml-large-v3-turbo.bin"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --port) WHISPER_PORT="${2:-18081}"; shift 2 ;;
    --tiny) MODEL_NAME="ggml-tiny.bin"; WHISPER_PORT="${VOICENOTE_TELEPROMPTER_PORT:-18082}"; shift ;;
    --model) MODEL_NAME="${2:-ggml-large-v3-turbo.bin}"; shift 2 ;;
    *) echo "Unknown argument: $1" >&2; exit 1 ;;
  esac
done

MODEL_PATH="${WHISPER_MODEL_PATH:-$MODELS_DIR/$MODEL_NAME}"
if [[ ! -f "$MODEL_PATH" ]]; then
  echo "Error: Local Whisper model not found at $MODEL_PATH" >&2
  exit 1
fi

WHISPER_BIN="${WHISPER_SERVER_BIN:-$(command -v whisper-server 2>/dev/null || true)}"
[[ -z "$WHISPER_BIN" && -x "/opt/homebrew/bin/whisper-server" ]] && WHISPER_BIN="/opt/homebrew/bin/whisper-server"
[[ -z "$WHISPER_BIN" && -x "/usr/local/bin/whisper-server" ]] && WHISPER_BIN="/usr/local/bin/whisper-server"

if [[ -z "$WHISPER_BIN" || ! -x "$WHISPER_BIN" ]]; then
  echo "Error: whisper-server executable not found." >&2
  exit 1
fi

if [[ "$(uname -s)" == "Darwin" ]]; then
  THREADS="$(sysctl -n hw.physicalcpu 2>/dev/null || echo 6)"
else
  THREADS="$(nproc 2>/dev/null || echo 6)"
fi

echo "Starting VoiceNoteTaker whisper-server on http://127.0.0.1:${WHISPER_PORT} ($MODEL_NAME)..."
exec "$WHISPER_BIN" \
  --model "$MODEL_PATH" \
  --host 127.0.0.1 \
  --port "$WHISPER_PORT" \
  --inference-path "/v1/audio/transcriptions" \
  --threads "$THREADS" \
  --max-context 0 \
  --entropy-thold 2.20 \
  --suppress-nst
