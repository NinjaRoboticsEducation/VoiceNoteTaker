#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
CALLER_MODELS_DIR="${VOICENOTE_MODELS_DIR:-}"
CALLER_SHARED_MODELS_DIR="${SHARED_MODELS_DIR:-}"
CALLER_LLAMA_MODEL_PATH="${LLAMA_MODEL_PATH:-}"
CALLER_LLAMA_CTX_SIZE="${LLAMA_CTX_SIZE:-}"
CALLER_LLAMA_PARALLEL="${LLAMA_PARALLEL:-}"

if [[ -f "$PROJECT_ROOT/.env" ]]; then
  set -a
  # shellcheck disable=SC1091
  source "$PROJECT_ROOT/.env"
  set +a
fi

# Respect caller-exported overrides ahead of .env
[[ -n "$CALLER_MODELS_DIR" ]] && export VOICENOTE_MODELS_DIR="$CALLER_MODELS_DIR"
[[ -n "$CALLER_SHARED_MODELS_DIR" ]] && export SHARED_MODELS_DIR="$CALLER_SHARED_MODELS_DIR"
[[ -n "$CALLER_LLAMA_MODEL_PATH" ]] && export LLAMA_MODEL_PATH="$CALLER_LLAMA_MODEL_PATH"
[[ -n "$CALLER_LLAMA_CTX_SIZE" ]] && export LLAMA_CTX_SIZE="$CALLER_LLAMA_CTX_SIZE"
[[ -n "$CALLER_LLAMA_PARALLEL" ]] && export LLAMA_PARALLEL="$CALLER_LLAMA_PARALLEL"

MODELS_DIR="${VOICENOTE_MODELS_DIR:-${SHARED_MODELS_DIR:-$PROJECT_ROOT/models}}"

# Single source of truth: honor data/settings.json use_shared_echolearning_models ahead of .env
PYTHON_BIN="$PROJECT_ROOT/.venv/bin/python"
[[ ! -x "$PYTHON_BIN" ]] && PYTHON_BIN="$(command -v python3 || true)"
if [[ -n "$PYTHON_BIN" && -f "$PROJECT_ROOT/data/settings.json" ]]; then
  RESOLVED_MODELS_DIR="$("$PYTHON_BIN" - "$PROJECT_ROOT/data/settings.json" "$PROJECT_ROOT" "$MODELS_DIR" <<'PY' 2>/dev/null || true
import json, os, sys
from pathlib import Path

settings_path = Path(sys.argv[1])
project_root = Path(sys.argv[2]).resolve()
models_raw = sys.argv[3]
models_env = Path(os.path.expandvars(os.path.expanduser(models_raw))).resolve()
echo_models = (project_root.parent / "EchoLearning" / "models").resolve()
local_models = (project_root / "models").resolve()
try:
    data = json.loads(settings_path.read_text(encoding="utf-8"))
except Exception:
    print(str(models_env))
    sys.exit(0)
use_shared = data.get("use_shared_echolearning_models")
if use_shared is False and models_env == echo_models:
    print(str(local_models))
elif use_shared is True and echo_models.is_dir():
    print(str(echo_models))
else:
    print(str(models_env))
PY
)"
  if [[ -n "$RESOLVED_MODELS_DIR" ]]; then
    MODELS_DIR="$RESOLVED_MODELS_DIR"
    export VOICENOTE_MODELS_DIR="$MODELS_DIR"
  fi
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
elif [[ "$ARCH" == "arm64" && "$RAM_GB" -ge 32 ]]; then
  CTX_SIZE="${LLAMA_CTX_SIZE:-65536}"
else
  # CPU-only 32 GB x86_64 default: keep KV cache RAM & cold-load time lean
  CTX_SIZE="${LLAMA_CTX_SIZE:-16384}"
fi
if [[ "$ARCH" == "arm64" && "$RAM_GB" -ge 32 ]]; then
  PARALLEL="${LLAMA_PARALLEL:-2}"
else
  # Single-slot default on CPU-only x86_64 and <=20GB hosts doubles usable per-slot ctx
  PARALLEL="${LLAMA_PARALLEL:-1}"
fi

echo "Starting VoiceNoteTaker llama-server on http://127.0.0.1:${LLAMA_PORT}..."
echo "Model: $MODEL_PATH (alias: $MODEL_ALIAS) · ctx=$CTX_SIZE · parallel=$PARALLEL · threads=$THREADS · $ACCEL_NOTE"

exec "$LLAMA_BIN" \
  --model "$MODEL_PATH" \
  --alias "$MODEL_ALIAS" \
  --host 127.0.0.1 \
  --port "$LLAMA_PORT" \
  --ctx-size "$CTX_SIZE" \
  --parallel "$PARALLEL" \
  --threads "$THREADS" \
  --threads-batch "$THREADS" \
  --jinja \
  --reasoning off \
  -ngl "$NGL"
