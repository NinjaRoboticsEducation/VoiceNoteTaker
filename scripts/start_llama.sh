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

CLI_MODEL=""
CLI_ALIAS=""
LLAMA_PORT="${VOICENOTE_LLAMA_PORT:-8080}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --model) CLI_MODEL="${2:-}"; shift 2 ;;
    --alias) CLI_ALIAS="${2:-}"; shift 2 ;;
    --port) LLAMA_PORT="${2:-8080}"; shift 2 ;;
    *) echo "Unknown argument: $1" >&2; exit 1 ;;
  esac
done

resolve_model_from_id() {
  case "$1" in
    qwen3.5-4b-q6_k) echo "$MODELS_DIR/Qwen3.5-4B-Q6_K.gguf" ;;
    qwen3.5-9b-q4_k_m) echo "$MODELS_DIR/Qwen3.5-9B-Q4_K_M.gguf" ;;
    qwen3.5-9b-q6_k) echo "$MODELS_DIR/Qwen3.5-9B-Q6_K.gguf" ;;
    qwen3.5-27b-q4_k_m) echo "$MODELS_DIR/Qwen3.5-27B-Q4_K_M.gguf" ;;
    qwen3.5-35b-a3b-q4_k_m) echo "$MODELS_DIR/Qwen3.5-35B-A3B-Q4_K_M.gguf" ;;
    *) echo "" ;;
  esac
}

MODEL_PATH=""
MODEL_ALIAS="${CLI_ALIAS:-${LLAMA_MODEL_NAME:-qwen3.5-9b-q6_k}}"

if [[ -n "$CLI_MODEL" ]]; then
  mapped="$(resolve_model_from_id "$CLI_MODEL")"
  if [[ -n "$mapped" ]]; then
    MODEL_PATH="$mapped"
    MODEL_ALIAS="${CLI_ALIAS:-$CLI_MODEL}"
  else
    MODEL_PATH="$CLI_MODEL"
  fi
elif [[ -n "${LLAMA_MODEL_PATH:-}" ]]; then
  MODEL_PATH="$LLAMA_MODEL_PATH"
elif [[ -f "$MODELS_DIR/Qwen3.5-9B-Q6_K.gguf" ]]; then
  MODEL_PATH="$MODELS_DIR/Qwen3.5-9B-Q6_K.gguf"
else
  first_gguf="$(find "$MODELS_DIR" -maxdepth 1 -name 'Qwen3.5-*.gguf' -type f 2>/dev/null | head -n 1 || true)"
  MODEL_PATH="${first_gguf:-$MODELS_DIR/Qwen3.5-9B-Q6_K.gguf}"
fi

if [[ ! -f "$MODEL_PATH" ]]; then
  echo "Error: Local LLM model not found at $MODEL_PATH" >&2
  echo "Run ./scripts/download_models.sh to download local models." >&2
  exit 1
fi

LLAMA_BIN="${LLAMA_SERVER_BIN:-$(command -v llama-server 2>/dev/null || true)}"
[[ -z "$LLAMA_BIN" && -x "/opt/homebrew/bin/llama-server" ]] && LLAMA_BIN="/opt/homebrew/bin/llama-server"
[[ -z "$LLAMA_BIN" && -x "/usr/local/bin/llama-server" ]] && LLAMA_BIN="/usr/local/bin/llama-server"

if [[ -z "$LLAMA_BIN" || ! -x "$LLAMA_BIN" ]]; then
  echo "Error: llama-server executable not found." >&2
  exit 1
fi

ARCH="$(uname -m)"
if [[ "$ARCH" == "arm64" ]]; then
  NGL=99
  ACCEL_NOTE="Apple Silicon Metal GPU offload (-ngl 99)"
else
  NGL=0
  ACCEL_NOTE="x86_64 CPU-only (-ngl 0, prevents iGPU thrashing)"
fi

if [[ "$(uname -s)" == "Darwin" ]]; then
  RAM_BYTES="$(sysctl -n hw.memsize 2>/dev/null || echo 17179869184)"
  THREADS="$(sysctl -n hw.physicalcpu 2>/dev/null || echo 6)"
else
  RAM_KB="$(awk '/MemTotal:/ {print $2}' /proc/meminfo 2>/dev/null || echo 16777216)"
  RAM_BYTES=$(( RAM_KB * 1024 ))
  THREADS="$(nproc 2>/dev/null || echo 6)"
fi
RAM_GB=$(( RAM_BYTES / 1073741824 ))
if [[ "$RAM_GB" -le 20 ]]; then
  CTX_SIZE="${LLAMA_CTX_SIZE:-8192}"
elif [[ "$RAM_GB" -lt 32 ]]; then
  CTX_SIZE="${LLAMA_CTX_SIZE:-16384}"
else
  CTX_SIZE="${LLAMA_CTX_SIZE:-65536}"
fi

echo "Starting VoiceNoteTaker llama-server on http://127.0.0.1:${LLAMA_PORT}..."
echo "Model: $MODEL_PATH (alias: $MODEL_ALIAS) · ctx=$CTX_SIZE · threads=$THREADS · $ACCEL_NOTE"

exec "$LLAMA_BIN" \
  --model "$MODEL_PATH" \
  --alias "$MODEL_ALIAS" \
  --host 127.0.0.1 \
  --port "$LLAMA_PORT" \
  --ctx-size "$CTX_SIZE" \
  --threads "$THREADS" \
  --threads-batch "$THREADS" \
  --jinja \
  --reasoning off \
  -ngl "$NGL"
