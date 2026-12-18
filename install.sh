#!/usr/bin/env bash
set -euo pipefail

PROJECT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
NON_INTERACTIVE=0
SKIP_MODELS=0
MODELS_ARG=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --non-interactive|--default) NON_INTERACTIVE=1; shift ;;
    --skip-models|--cloud-only) SKIP_MODELS=1; shift ;;
    --models) MODELS_ARG="${2:-}"; shift 2 ;;
    -h|--help)
      cat <<'EOF'
VoiceNoteTaker Automated Installer (macOS / Linux)

Usage:
  ./install.sh [OPTIONS]

Options:
  --non-interactive, --default  Use default/recommended model (Qwen3.5-9B-Q6_K) without prompting
  --models <list>               Comma-separated model IDs (e.g. "qwen3.5-9b-q6_k")
  --skip-models, --cloud-only   Skip local GGUF/Whisper model downloads (Cloud Gemini BYOK mode)
  -h, --help                    Show this help message
EOF
      exit 0
      ;;
    *) echo "Unknown option: $1" >&2; exit 1 ;;
  esac
done

echo "================================================================================"
echo "  VoiceNoteTaker — One-Command Installer (Google ADK 2.x Local-First Studio)"
echo "================================================================================"

OS="$(uname -s)"
if [[ "$OS" == "Darwin" ]]; then
  if ! command -v brew >/dev/null 2>&1; then
    echo "❌ Homebrew is required on macOS. Install it from https://brew.sh/ and re-run." >&2
    exit 1
  fi
  command -v ffmpeg >/dev/null 2>&1 || brew install ffmpeg
  command -v node >/dev/null 2>&1 || brew install node
  command -v uv >/dev/null 2>&1 || brew install uv
  if ! command -v llama-server >/dev/null 2>&1 && [[ ! -x /opt/homebrew/bin/llama-server && ! -x /usr/local/bin/llama-server ]]; then
    brew install llama.cpp
  fi
  if ! command -v whisper-server >/dev/null 2>&1 && [[ ! -x /opt/homebrew/bin/whisper-server && ! -x /usr/local/bin/whisper-server ]]; then
    brew install whisper-cpp
  fi
else
  for tool in ffmpeg node uv; do
    if ! command -v "$tool" >/dev/null 2>&1; then
      echo "⚠️  Missing '$tool'. Please install '$tool' using your system package manager." >&2
    fi
  done
fi

cd "$PROJECT_ROOT"
mkdir -p .pids logs data models

echo "Syncing Python environment with uv..."
uv sync --extra dev

if [[ -f "$PROJECT_ROOT/frontend/package.json" ]]; then
  echo "Installing & building frontend bundle..."
  (cd "$PROJECT_ROOT/frontend" && npm ci && npm run build)
fi

chmod +x "$PROJECT_ROOT/install.sh" "$PROJECT_ROOT/start.sh" "$PROJECT_ROOT/stop.sh" "$PROJECT_ROOT/scripts/"*.sh

ECHO_MODELS_DIR="$(cd "$PROJECT_ROOT/.." && pwd)/EchoLearning/models"
if [[ "$SKIP_MODELS" -eq 0 ]]; then
  if [[ -d "$ECHO_MODELS_DIR" ]] && compgen -G "$ECHO_MODELS_DIR/Qwen3.5-*.gguf" >/dev/null 2>&1 && [[ -s "$ECHO_MODELS_DIR/ggml-large-v3-turbo.bin" ]]; then
    reuse_echo="n"
    if [[ "$NON_INTERACTIVE" -eq 1 ]]; then
      reuse_echo="y"
    elif ( : < /dev/tty ) 2>/dev/null; then
      printf "Found verified Qwen 3.5 & Whisper models in EchoLearning — reuse them read-only to save ~8.5 GB? [Y/n]: "
      read -r ans < /dev/tty || ans="y"
      [[ -z "$ans" || "$ans" =~ ^[Yy]$ ]] && reuse_echo="y"
    fi
    if [[ "$reuse_echo" == "y" ]]; then
      printf 'VOICENOTE_MODELS_DIR=%s\n' "$ECHO_MODELS_DIR" > "$PROJECT_ROOT/.env"
      echo "✓ Configured read-only reuse of EchoLearning models at $ECHO_MODELS_DIR"
      if [[ ! -s "$ECHO_MODELS_DIR/ggml-tiny.bin" && ! -s "$PROJECT_ROOT/models/ggml-tiny.bin" ]]; then
        echo "Downloading lightweight ggml-tiny.bin (~75 MiB) into VoiceNoteTaker/models for teleprompter..."
        curl -C - --fail --location --retry 5 --output "$PROJECT_ROOT/models/ggml-tiny.bin" \
          "https://huggingface.co/ggerganov/whisper.cpp/resolve/6034871ec87c84e342efab769d4c5c06cd126db3/ggml-tiny.bin" || true
      fi
    else
      dl_args=()
      [[ "$NON_INTERACTIVE" -eq 1 ]] && dl_args+=("--non-interactive")
      [[ -n "$MODELS_ARG" ]] && dl_args+=("--models" "$MODELS_ARG")
      "$PROJECT_ROOT/scripts/download_models.sh" ${dl_args[@]+"${dl_args[@]}"}
    fi
  else
    dl_args=()
    [[ "$NON_INTERACTIVE" -eq 1 ]] && dl_args+=("--non-interactive")
    [[ -n "$MODELS_ARG" ]] && dl_args+=("--models" "$MODELS_ARG")
    "$PROJECT_ROOT/scripts/download_models.sh" ${dl_args[@]+"${dl_args[@]}"}
  fi
fi

echo ""
echo "================================================================================"
echo "✓ VoiceNoteTaker installation complete!"
echo "  Run ./start.sh to launch http://127.0.0.1:8810"
echo "================================================================================"
