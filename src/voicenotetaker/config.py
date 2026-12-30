"""Configuration, model catalog, hardware detection, and 0600 secret storage."""

from __future__ import annotations

import ctypes
import json
import os
import platform
import re
import shutil
import socket
import subprocess
import uuid
from dataclasses import asdict, dataclass
from functools import lru_cache
from pathlib import Path
from typing import Any, Literal

from dotenv import load_dotenv

PACKAGE_DIR = Path(__file__).resolve().parent
SRC_DIR = PACKAGE_DIR.parent
PROJECT_ROOT = SRC_DIR.parent

load_dotenv(PROJECT_ROOT / ".env")

SUPPORTED_LANGUAGES = ("en", "ja", "zh-Hant", "zh-Hans")
LanguageCode = Literal["en", "ja", "zh-Hant", "zh-Hans"]
AIMode = Literal["local", "cloud", "hybrid"]
TaskName = Literal[
    "transcription",
    "cleanup",
    "structuring",
    "wiki_ingest",
    "ask_wiki",
    "teleprompter",
    "summary",
]

VALID_GEMINI_MODEL_RE = re.compile(r"^gemini-[a-z0-9._-]{3,64}$", re.IGNORECASE)

APP_HOST = "127.0.0.1"
APP_PORT = int(os.getenv("VOICENOTE_PORT", "8810"))
LLAMA_DEFAULT_PORT = int(os.getenv("VOICENOTE_LLAMA_PORT", "8080"))
LLAMA_FALLBACK_PORT = int(os.getenv("VOICENOTE_LLAMA_FALLBACK_PORT", "18080"))
WHISPER_SAFE_PORT = int(os.getenv("VOICENOTE_WHISPER_PORT", "18081"))
WHISPER_SHARED_PORT = 8081
TELEPROMPTER_WHISPER_PORT = int(os.getenv("VOICENOTE_TELEPROMPTER_PORT", "18082"))

LLAMA_SERVER_URL = os.getenv("LLAMA_SERVER_URL", f"http://127.0.0.1:{LLAMA_DEFAULT_PORT}/v1")
WHISPER_SERVER_URL = os.getenv("WHISPER_SERVER_URL", f"http://127.0.0.1:{WHISPER_SAFE_PORT}")
TELEPROMPTER_WHISPER_URL = os.getenv(
    "TELEPROMPTER_WHISPER_URL",
    f"http://127.0.0.1:{TELEPROMPTER_WHISPER_PORT}",
)
LLAMA_MODEL_NAME = os.getenv("LLAMA_MODEL_NAME", "qwen3.5-9b-q6_k")

DEFAULT_LOCAL_LLM_ID = "qwen3.5-9b-q6_k"

# Verified Gemini-only cloud model defaults (NO OpenAI)
GEMINI_HYDROGEN_MODEL = "gemini-4-hydrogen"
GEMINI_FLASH_LITE_MODEL = "gemini-3.1-flash-lite"
GEMINI_TRANSCRIBE_MODEL = "gemini-3.5-transcribe"
GEMINI_LIVE_MODEL = "gemini-transcribe-live-1"

AVAILABLE_GEMINI_MODELS: dict[str, list[str]] = {
    "transcription": ["gemini-3.5-transcribe", "gemini-3.5-flash"],
    "cleanup": ["gemini-4-hydrogen", "gemini-3.8-flash", "gemini-3.5-flash"],
    "structuring": ["gemini-4-hydrogen", "gemini-3.8-flash", "gemini-3.5-flash"],
    "wiki_ingest": ["gemini-4-hydrogen", "gemini-3.8-flash", "gemini-3.5-flash"],
    "ask_wiki": ["gemini-4-hydrogen", "gemini-3.8-flash", "gemini-3.5-flash"],
    "teleprompter": ["gemini-transcribe-live-1", "gemini-3.5-transcribe-live"],
    "summary": ["gemini-4-hydrogen", "gemini-3.8-flash", "gemini-3.5-flash"],
}

GeminiPlanTier = Literal["free", "paid"]
DEFAULT_FREE_TIER_RECORDING_LIMIT_SECONDS = 300
AUDIO_TOKENS_PER_SECOND = 32


@dataclass(frozen=True)
class LocalModelSpec:
    """Catalog metadata for a verified local GGUF or Whisper model."""

    id: str
    filename: str
    sha256: str | None
    url: str
    size_gib: float
    ram_gb: float
    min_ram_gb: int
    kind: Literal["llm", "whisper"]
    recommended: bool = False


@dataclass(frozen=True)
class LocalArchiveModelSpec:
    """Catalog metadata for a verified local model archive extracted into a directory."""

    id: str
    archive_filename: str
    sha256: str
    url: str
    extract_dir: str
    required_files: tuple[str, ...]
    size_gib: float
    ram_gb: float
    min_ram_gb: int
    kind: Literal["live_stt"] = "live_stt"
    recommended: bool = True


SENSEVOICE_MODEL_DIR_NAME = "sensevoice-small-int8"

SENSEVOICE_SPEC = LocalArchiveModelSpec(
    id="sensevoice-small-int8",
    archive_filename="sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17.tar.bz2",
    sha256="7d1efa2138a65b0b488df37f8b89e3d91a60676e416f515b952358d83dfd347e",
    url="https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17.tar.bz2",
    extract_dir=SENSEVOICE_MODEL_DIR_NAME,
    required_files=("model.int8.onnx", "tokens.txt"),
    size_gib=0.223,
    ram_gb=0.55,
    min_ram_gb=4,
    kind="live_stt",
    recommended=True,
)


# Exact 5-tier GGUF catalog + Whisper models matching EchoLearning
LOCAL_LLM_CATALOG: tuple[LocalModelSpec, ...] = (
    LocalModelSpec(
        id="qwen3.5-4b-q6_k",
        filename="Qwen3.5-4B-Q6_K.gguf",
        sha256="fdedd781c9ce676ab66b018ca247ff78e8a33c98098a822c1e2d5075e7718f66",
        url="https://huggingface.co/unsloth/Qwen3.5-4B-GGUF/resolve/e87f176/Qwen3.5-4B-Q6_K.gguf",
        size_gib=3.28,
        ram_gb=4.2,
        min_ram_gb=8,
        kind="llm",
    ),
    LocalModelSpec(
        id="qwen3.5-9b-q4_k_m",
        filename="Qwen3.5-9B-Q4_K_M.gguf",
        sha256="03b74727a860a56338e042c4420bb3f04b2fec5734175f4cb9fa853daf52b7e8",
        url="https://huggingface.co/unsloth/Qwen3.5-9B-GGUF/resolve/3885219/Qwen3.5-9B-Q4_K_M.gguf",
        size_gib=5.29,
        ram_gb=6.2,
        min_ram_gb=16,
        kind="llm",
    ),
    LocalModelSpec(
        id="qwen3.5-9b-q6_k",
        filename="Qwen3.5-9B-Q6_K.gguf",
        sha256="91898433cf5ce0a8f45516a4cc3e9343b6e01d052d01f684309098c66a326c59",
        url="https://huggingface.co/unsloth/Qwen3.5-9B-GGUF/resolve/46c7e1d/Qwen3.5-9B-Q6_K.gguf",
        size_gib=6.95,
        ram_gb=7.8,
        min_ram_gb=16,
        kind="llm",
        recommended=True,
    ),
    LocalModelSpec(
        id="qwen3.5-27b-q4_k_m",
        filename="Qwen3.5-27B-Q4_K_M.gguf",
        sha256="84b5f7f112156d63836a01a69dc3f11a6ba63b10a23b8ca7a7efaf52d5a2d806",
        url="https://huggingface.co/unsloth/Qwen3.5-27B-GGUF/resolve/3221f17/Qwen3.5-27B-Q4_K_M.gguf",
        size_gib=15.59,
        ram_gb=17.2,
        min_ram_gb=32,
        kind="llm",
    ),
    LocalModelSpec(
        id="qwen3.5-35b-a3b-q4_k_m",
        filename="Qwen3.5-35B-A3B-Q4_K_M.gguf",
        sha256="3b46d1066bc91cc2d613e3bc22ce691dd77e6f0d33c9060690d24ce6de494375",
        url="https://huggingface.co/unsloth/Qwen3.5-35B-A3B-GGUF/resolve/bc014a1/Qwen3.5-35B-A3B-Q4_K_M.gguf",
        size_gib=20.50,
        ram_gb=22.0,
        min_ram_gb=32,
        kind="llm",
    ),
)

WHISPER_CATALOG: tuple[LocalModelSpec, ...] = (
    LocalModelSpec(
        id="whisper-large-v3-turbo",
        filename="ggml-large-v3-turbo.bin",
        sha256="1fc70f774d38eb169993ac391eea357ef47c88757ef72ee5943879b7e8e2bc69",
        url="https://huggingface.co/ggerganov/whisper.cpp/resolve/6034871ec87c84e342efab769d4c5c06cd126db3/ggml-large-v3-turbo.bin",
        size_gib=1.51,
        ram_gb=2.0,
        min_ram_gb=8,
        kind="whisper",
        recommended=True,
    ),
    LocalModelSpec(
        id="whisper-tiny",
        filename="ggml-tiny.bin",
        sha256=None,
        url="https://huggingface.co/ggerganov/whisper.cpp/resolve/6034871ec87c84e342efab769d4c5c06cd126db3/ggml-tiny.bin",
        size_gib=0.075,
        ram_gb=0.2,
        min_ram_gb=4,
        kind="whisper",
        recommended=True,
    ),
)


def sanitize_gemini_model_id(raw: str | None, fallback: str) -> str:
    """Validates a Gemini model ID override, rejecting unknown/non-Gemini strings."""
    trimmed = (raw or "").strip()
    if not trimmed or not VALID_GEMINI_MODEL_RE.fullmatch(trimmed):
        return fallback
    return trimmed


def resolve_project_path(raw_path: str | Path, default_base: Path = PROJECT_ROOT) -> Path:
    """Resolves a relative path against PROJECT_ROOT safely."""
    p = Path(raw_path)
    return p if p.is_absolute() else (default_base / p).resolve()


def get_data_dir() -> Path:
    """Returns the durable data directory (overrideable via VOICENOTE_DATA_DIR)."""
    raw = os.getenv("VOICENOTE_DATA_DIR")
    if raw:
        return resolve_project_path(raw)
    return PROJECT_ROOT / "data"


def get_secrets_dir() -> Path:
    return get_data_dir() / ".secrets"


def get_gemini_key_path() -> Path:
    return get_secrets_dir() / ".gemini_api_key"


def get_settings_path() -> Path:
    return get_data_dir() / "settings.json"


def get_sessions_db_path() -> Path:
    raw = os.getenv("VOICENOTE_SESSIONS_DB")
    if raw:
        return resolve_project_path(raw)
    return get_data_dir() / "sessions.db"


def get_notes_wiki_dir() -> Path:
    raw = os.getenv("VOICENOTE_WIKI_DIR")
    if raw:
        return resolve_project_path(raw)
    return get_data_dir() / "notes_wiki"


def get_note_summaries_dir() -> Path:
    return get_data_dir() / "note_summaries"


def get_temp_audio_dir() -> Path:
    return get_data_dir() / ".tmp_audio"


def get_pids_dir() -> Path:
    raw = os.getenv("VOICENOTE_PIDS_DIR")
    if raw:
        return resolve_project_path(raw)
    return PROJECT_ROOT / ".pids"


def get_logs_dir() -> Path:
    raw = os.getenv("VOICENOTE_LOGS_DIR")
    if raw:
        return resolve_project_path(raw)
    return PROJECT_ROOT / "logs"


def get_echolearning_models_dir() -> Path | None:
    """Detects sibling EchoLearning/models read-only if present on the same machine."""
    candidate = PROJECT_ROOT.parent / "EchoLearning" / "models"
    if candidate.is_dir():
        return candidate
    return None


def get_models_dir(use_shared_override: bool | None = None) -> Path:
    """Resolves active models directory honoring reuse_echolearning choice first."""
    use_shared = (
        use_shared_override
        if use_shared_override is not None
        else bool(load_settings(include_model_status=False).get("use_shared_echolearning_models", False))
    )
    echo_dir = get_echolearning_models_dir()
    if use_shared:
        return echo_dir if echo_dir is not None else (PROJECT_ROOT / "models")

    explicit = os.getenv("VOICENOTE_MODELS_DIR") or os.getenv("SHARED_MODELS_DIR")
    if explicit:
        resolved = resolve_project_path(explicit)
        if echo_dir is None or resolved != echo_dir.resolve():
            return resolved
    return PROJECT_ROOT / "models"


def get_wiki_template_source() -> Path | None:
    """Finds the WikiTemplate source directory inside ADKApplications or bundled fallback."""
    candidates = (
        PROJECT_ROOT.parent / "DevelopmentDoc" / "WikiTemplate",
        PROJECT_ROOT / "templates" / "WikiTemplate",
        PACKAGE_DIR / "wiki_template",
    )
    for candidate in candidates:
        if (candidate / "llmwiki.yaml").is_file() and (candidate / "schemas").is_dir():
            return candidate
    return None


# --- Gemini BYOK 0600 Vault ---


def _read_saved_gemini_key() -> str:
    key_path = get_gemini_key_path()
    if key_path.is_file():
        try:
            content = key_path.read_text(encoding="utf-8").strip()
            if content:
                return content.splitlines()[0].strip()
        except OSError:
            return ""
    return ""


def get_gemini_api_key() -> str:
    """Resolves Gemini API key from 0600 vault first, then environment variable."""
    saved = _read_saved_gemini_key()
    if saved:
        return saved
    return (os.getenv("GEMINI_API_KEY") or os.getenv("GOOGLE_API_KEY") or "").strip()


def is_gemini_configured() -> bool:
    return bool(get_gemini_api_key())


def mask_gemini_api_key(key: str | None) -> str | None:
    clean = (key or "").strip()
    if not clean:
        return None
    if len(clean) >= 10:
        return f"{clean[:4]}••••{clean[-4:]}"
    return "••••"


def save_gemini_api_key(key: str) -> dict[str, Any]:
    """Validates and atomically writes the Gemini API key with chmod 0o600."""
    clean = (key or "").strip()
    if not clean:
        raise ValueError("Gemini API key cannot be empty.")
    if not clean.isascii() or any(ch.isspace() for ch in clean):
        raise ValueError("Gemini API key must contain only non-whitespace ASCII characters.")
    if len(clean) < 20 or len(clean) > 256:
        raise ValueError("Gemini API key length must be between 20 and 256 characters.")

    key_path = get_gemini_key_path()
    key_path.parent.mkdir(parents=True, exist_ok=True)
    if platform.system() != "Windows":
        try:
            os.chmod(key_path.parent, 0o700)
        except OSError:
            pass
    tmp_path = key_path.parent / f".gemini_api_key.{uuid.uuid4().hex[:8]}.tmp"
    fd = os.open(str(tmp_path), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(clean + "\n")
    except Exception:
        tmp_path.unlink(missing_ok=True)
        raise
    os.chmod(tmp_path, 0o600)
    os.replace(tmp_path, key_path)
    os.chmod(key_path, 0o600)
    _ensure_gemini_tier_default()
    return get_gemini_key_status()


def clear_gemini_api_key() -> dict[str, Any]:
    get_gemini_key_path().unlink(missing_ok=True)
    return get_gemini_key_status()


def get_gemini_key_status() -> dict[str, Any]:
    saved = _read_saved_gemini_key()
    if saved:
        return {
            "configured": True,
            "mask": mask_gemini_api_key(saved),
            "source": "saved",
        }
    env_key = (os.getenv("GEMINI_API_KEY") or os.getenv("GOOGLE_API_KEY") or "").strip()
    if env_key:
        return {
            "configured": True,
            "mask": mask_gemini_api_key(env_key),
            "source": "env",
        }
    return {
        "configured": False,
        "mask": None,
        "source": "none",
    }


# --- Settings Persistence & 6-Task Routing ---


def default_task_routing(ai_mode: AIMode = "local", local_llm_tier: str = DEFAULT_LOCAL_LLM_ID) -> dict[str, dict[str, str]]:
    if ai_mode == "cloud":
        return {
            "transcription": {"provider": "gemini", "model": GEMINI_TRANSCRIBE_MODEL},
            "cleanup": {"provider": "gemini", "model": GEMINI_HYDROGEN_MODEL},
            "structuring": {"provider": "gemini", "model": GEMINI_HYDROGEN_MODEL},
            "wiki_ingest": {"provider": "gemini", "model": GEMINI_HYDROGEN_MODEL},
            "ask_wiki": {"provider": "gemini", "model": GEMINI_HYDROGEN_MODEL},
            "teleprompter": {"provider": "gemini", "model": GEMINI_LIVE_MODEL},
            "summary": {"provider": "gemini", "model": GEMINI_HYDROGEN_MODEL},
        }
    return {
        "transcription": {"provider": "local", "model": "whisper-large-v3-turbo"},
        "cleanup": {"provider": "local", "model": local_llm_tier},
        "structuring": {"provider": "local", "model": local_llm_tier},
        "wiki_ingest": {"provider": "local", "model": local_llm_tier},
        "ask_wiki": {"provider": "local", "model": local_llm_tier},
        "teleprompter": {"provider": "local", "model": "sensevoice-small-int8"},
        "summary": {"provider": "local", "model": local_llm_tier},
    }


def _default_settings() -> dict[str, Any]:
    return {
        "onboarding_completed": False,
        "ui_language": "en",
        "speaking_language": "en",
        "ai_mode": "local",
        "low_memory_saver": False,
        "use_shared_echolearning_models": False,
        "local_llm_tier": DEFAULT_LOCAL_LLM_ID,
        "gemini_plan_tier": "free",
        "auto_fallback_to_local": True,
        "gemini_quota_profile": None,
        "task_routing": default_task_routing("local", DEFAULT_LOCAL_LLM_ID),
    }


def _normalize_quota_profile(raw: Any) -> dict[str, Any] | None:
    if not isinstance(raw, dict):
        return None
    tier = str(raw.get("detected_tier") or "free").strip().lower()
    if tier not in {"free", "paid"}:
        tier = "free"
    tpm_raw = raw.get("detected_stt_tpm")
    detected_stt_tpm: int | None = None
    if isinstance(tpm_raw, (int, float)) and not isinstance(tpm_raw, bool) and tpm_raw > 0:
        detected_stt_tpm = int(tpm_raw)
    last_event_raw = raw.get("last_quota_event_at")
    last_event = str(last_event_raw) if last_event_raw else None
    return {
        "detected_tier": tier,
        "detected_stt_tpm": detected_stt_tpm,
        "last_quota_event_at": last_event,
    }


def compute_cloud_recording_limit_seconds(settings: dict[str, Any]) -> int | None:
    """Computes safe single-clip duration cap when active STT is Gemini Free Tier."""
    ai_mode = str(settings.get("ai_mode") or "local").lower()
    if ai_mode == "local":
        return None
    routing = settings.get("task_routing") or {}
    transcription_cfg = routing.get("transcription") or {}
    active_stt_provider = str(transcription_cfg.get("provider") or "local").lower()
    if active_stt_provider != "gemini":
        return None

    quota_profile = _normalize_quota_profile(settings.get("gemini_quota_profile"))
    configured_tier = str(settings.get("gemini_plan_tier") or "free").strip().lower()
    if configured_tier not in {"free", "paid"}:
        configured_tier = "free"

    detected_tier = quota_profile["detected_tier"] if quota_profile else None
    effective_tier = "free" if detected_tier == "free" else configured_tier
    if effective_tier == "paid":
        return None

    tpm = quota_profile.get("detected_stt_tpm") if quota_profile else None
    if isinstance(tpm, int) and tpm > 0:
        return min(
            DEFAULT_FREE_TIER_RECORDING_LIMIT_SECONDS,
            max(60, int(tpm * 0.96 // AUDIO_TOKENS_PER_SECOND)),
        )
    return DEFAULT_FREE_TIER_RECORDING_LIMIT_SECONDS


def _write_settings_atomic(settings: dict[str, Any]) -> None:
    settings_path = get_settings_path()
    settings_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = settings_path.with_suffix(".json.tmp")
    tmp_path.write_text(json.dumps(settings, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    os.replace(tmp_path, settings_path)


def _ensure_gemini_tier_default() -> None:
    """Persists gemini_plan_tier='free' if unset when saving a Gemini API key."""
    path = get_settings_path()
    raw_loaded: dict[str, Any] = {}
    if path.is_file():
        try:
            loaded = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                raw_loaded = loaded
        except (OSError, json.JSONDecodeError):
            raw_loaded = {}
    if raw_loaded.get("gemini_plan_tier") in {"free", "paid"}:
        return
    current = load_settings(include_model_status=False)
    current["gemini_plan_tier"] = "free"
    current.pop("cloud_recording_limit_seconds", None)
    _write_settings_atomic(current)


def record_gemini_quota_event(
    *,
    detected_tier: str = "free",
    detected_stt_tpm: int | None = None,
    at: str | None = None,
) -> dict[str, Any]:
    """Persists reactive Gemini quota-tier telemetry from 429 QuotaFailure payloads."""
    from datetime import UTC, datetime

    tier = detected_tier.strip().lower()
    if tier not in {"free", "paid"}:
        tier = "free"
    timestamp = at or datetime.now(UTC).replace(microsecond=0).isoformat().replace("+00:00", "Z")
    current = load_settings(include_model_status=False)
    existing = _normalize_quota_profile(current.get("gemini_quota_profile"))
    effective_tpm = detected_stt_tpm
    if effective_tpm is None and existing is not None:
        effective_tpm = existing.get("detected_stt_tpm")
    profile = {
        "detected_tier": tier,
        "detected_stt_tpm": int(effective_tpm) if effective_tpm and effective_tpm > 0 else None,
        "last_quota_event_at": timestamp,
    }
    current["gemini_quota_profile"] = profile
    current.pop("cloud_recording_limit_seconds", None)
    _write_settings_atomic(current)
    return profile


def _validate_task_routing(raw_routing: Any, fallback: dict[str, dict[str, str]]) -> dict[str, dict[str, str]]:
    if not isinstance(raw_routing, dict):
        return fallback
    result: dict[str, dict[str, str]] = {}
    for task, default_cfg in fallback.items():
        entry = raw_routing.get(task)
        if not isinstance(entry, dict):
            result[task] = dict(default_cfg)
            continue
        provider = str(entry.get("provider") or default_cfg["provider"]).strip().lower()
        if provider not in {"local", "gemini"}:
            raise ValueError(
                f"Unsupported provider '{provider}' for task '{task}'. Only 'local' and 'gemini' are supported."
            )
        model = str(entry.get("model") or default_cfg["model"]).strip()
        if provider == "gemini":
            model = sanitize_gemini_model_id(model, AVAILABLE_GEMINI_MODELS[task][0])
        result[task] = {"provider": provider, "model": model}
    return result


def _is_nonempty_file(path: Path | None) -> bool:
    return bool(path is not None and path.is_file() and path.stat().st_size > 0)


def _is_sensevoice_dir_ready(target_dir: Path | None) -> bool:
    if target_dir is None or not target_dir.is_dir():
        return False
    return all(_is_nonempty_file(target_dir / fname) for fname in SENSEVOICE_SPEC.required_files)


def get_sensevoice_model_dir(use_shared_override: bool | None = None) -> Path:
    """Resolves the SenseVoice-Small (INT8) directory honoring shared/explicit model dirs."""
    primary = get_models_dir(use_shared_override=use_shared_override) / SENSEVOICE_MODEL_DIR_NAME
    if _is_sensevoice_dir_ready(primary):
        return primary
    explicit = os.getenv("VOICENOTE_MODELS_DIR") or os.getenv("SHARED_MODELS_DIR")
    if use_shared_override is None and not explicit:
        local_fallback = PROJECT_ROOT / "models" / SENSEVOICE_MODEL_DIR_NAME
        if _is_sensevoice_dir_ready(local_fallback):
            return local_fallback
    return primary


def is_sensevoice_installed(models_dir: Path | None = None) -> bool:
    """Checks whether SenseVoice-Small (INT8) required files are installed and non-empty."""
    if models_dir is not None:
        return _is_sensevoice_dir_ready(models_dir / SENSEVOICE_MODEL_DIR_NAME)
    return _is_sensevoice_dir_ready(get_sensevoice_model_dir())


def get_whisper_models_status() -> dict[str, dict[str, bool]]:
    """Reports Whisper and SenseVoice-Small installation across local and EchoLearning dirs."""
    local_dir = PROJECT_ROOT / "models"
    echo_dir = get_echolearning_models_dir()
    return {
        "local": {
            "large_installed": _is_nonempty_file(local_dir / "ggml-large-v3-turbo.bin"),
            "tiny_installed": _is_nonempty_file(local_dir / "ggml-tiny.bin"),
            "sensevoice_installed": _is_sensevoice_dir_ready(local_dir / SENSEVOICE_MODEL_DIR_NAME),
        },
        "echo": {
            "large_installed": _is_nonempty_file(echo_dir / "ggml-large-v3-turbo.bin") if echo_dir else False,
            "tiny_installed": _is_nonempty_file(echo_dir / "ggml-tiny.bin") if echo_dir else False,
            "sensevoice_installed": _is_sensevoice_dir_ready(echo_dir / SENSEVOICE_MODEL_DIR_NAME)
            if echo_dir
            else False,
        },
    }


def get_available_local_models_status(models_dir: Path | None = None) -> list[dict[str, Any]]:
    target_dir = models_dir or get_models_dir()
    local_dir = PROJECT_ROOT / "models"
    echo_dir = get_echolearning_models_dir()
    items: list[dict[str, Any]] = []
    for spec in LOCAL_LLM_CATALOG:
        data = asdict(spec)
        data["installed"] = _is_nonempty_file(target_dir / spec.filename)
        data["installed_local"] = _is_nonempty_file(local_dir / spec.filename)
        data["installed_echo"] = _is_nonempty_file(echo_dir / spec.filename) if echo_dir else False
        items.append(data)
    return items


def load_settings(*, include_model_status: bool = True) -> dict[str, Any]:
    path = get_settings_path()
    settings = _default_settings()
    if path.is_file():
        try:
            loaded = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                settings.update(loaded)
        except (OSError, json.JSONDecodeError):
            pass

    if settings.get("ui_language") not in SUPPORTED_LANGUAGES:
        settings["ui_language"] = "en"
    if settings.get("speaking_language") not in SUPPORTED_LANGUAGES:
        settings["speaking_language"] = "en"
    if settings.get("ai_mode") not in {"local", "cloud", "hybrid"}:
        settings["ai_mode"] = "local"

    tier = str(settings.get("local_llm_tier") or DEFAULT_LOCAL_LLM_ID)
    valid_tiers = {m.id for m in LOCAL_LLM_CATALOG}
    if tier not in valid_tiers:
        tier = DEFAULT_LOCAL_LLM_ID
    settings["local_llm_tier"] = tier

    plan_tier = str(settings.get("gemini_plan_tier") or "free").strip().lower()
    settings["gemini_plan_tier"] = plan_tier if plan_tier in {"free", "paid"} else "free"
    settings["auto_fallback_to_local"] = bool(settings.get("auto_fallback_to_local", True))
    settings["gemini_quota_profile"] = _normalize_quota_profile(settings.get("gemini_quota_profile"))

    settings["task_routing"] = _validate_task_routing(
        settings.get("task_routing"),
        default_task_routing(settings["ai_mode"], tier),
    )
    settings["cloud_recording_limit_seconds"] = compute_cloud_recording_limit_seconds(settings)

    if include_model_status:
        settings["gemini_key"] = get_gemini_key_status()
        settings["available_local_models"] = get_available_local_models_status()
        settings["whisper_models_status"] = get_whisper_models_status()
        settings["available_gemini_models"] = AVAILABLE_GEMINI_MODELS
    return settings


def save_settings(patch: dict[str, Any]) -> dict[str, Any]:
    current = load_settings(include_model_status=False)
    current.pop("cloud_recording_limit_seconds", None)
    for key in (
        "onboarding_completed",
        "ui_language",
        "speaking_language",
        "ai_mode",
        "low_memory_saver",
        "use_shared_echolearning_models",
        "local_llm_tier",
        "gemini_plan_tier",
        "auto_fallback_to_local",
    ):
        if key in patch and patch[key] is not None:
            current[key] = patch[key]

    if "gemini_quota_profile" in patch:
        current["gemini_quota_profile"] = _normalize_quota_profile(patch["gemini_quota_profile"])

    if current["ui_language"] not in SUPPORTED_LANGUAGES:
        raise ValueError(f"Unsupported ui_language: {current['ui_language']}")
    if current["speaking_language"] not in SUPPORTED_LANGUAGES:
        raise ValueError(f"Unsupported speaking_language: {current['speaking_language']}")
    if current["ai_mode"] not in {"local", "cloud", "hybrid"}:
        raise ValueError(f"Unsupported ai_mode: {current['ai_mode']}")
    if current["gemini_plan_tier"] not in {"free", "paid"}:
        raise ValueError(f"Unsupported gemini_plan_tier: {current['gemini_plan_tier']}")
    current["auto_fallback_to_local"] = bool(current["auto_fallback_to_local"])

    valid_tiers = {m.id for m in LOCAL_LLM_CATALOG}
    if current["local_llm_tier"] not in valid_tiers:
        raise ValueError(f"Unsupported local_llm_tier: {current['local_llm_tier']}")

    if "ai_mode" in patch and "task_routing" not in patch:
        if patch["ai_mode"] in {"local", "cloud"}:
            current["task_routing"] = default_task_routing(
                patch["ai_mode"],
                current["local_llm_tier"],
            )
    if "local_llm_tier" in patch and "task_routing" not in patch:
        new_tier = current["local_llm_tier"]
        for task_name in ("cleanup", "structuring", "wiki_ingest", "ask_wiki", "summary"):
            entry = current["task_routing"].get(task_name)
            if isinstance(entry, dict) and entry.get("provider") == "local":
                entry["model"] = new_tier
    if "task_routing" in patch and patch["task_routing"] is not None:
        current["task_routing"] = _validate_task_routing(
            patch["task_routing"],
            current["task_routing"],
        )

    _write_settings_atomic(current)
    return load_settings(include_model_status=True)


# --- Hardware, Port, and Owned PID Helpers ---


@lru_cache(maxsize=1)
def _detect_ram_gb() -> int:
    system = platform.system()
    if system == "Darwin":
        try:
            out = subprocess.check_output(["sysctl", "-n", "hw.memsize"], text=True, timeout=2)
            return max(1, int(out.strip()) // (1024**3))
        except (OSError, ValueError, subprocess.SubprocessError):
            return 16
    if system == "Linux":
        try:
            for line in Path("/proc/meminfo").read_text(encoding="utf-8").splitlines():
                if line.startswith("MemTotal:"):
                    kb = int(line.split()[1])
                    return max(1, kb // (1024**2))
        except (OSError, ValueError):
            return 16
    if system == "Windows":
        try:
            class MEMORYSTATUSEX(ctypes.Structure):
                _fields_ = [
                    ("dwLength", ctypes.c_ulong),
                    ("dwMemoryLoad", ctypes.c_ulong),
                    ("ullTotalPhys", ctypes.c_ulonglong),
                    ("ullAvailPhys", ctypes.c_ulonglong),
                    ("ullTotalPageFile", ctypes.c_ulonglong),
                    ("ullAvailPageFile", ctypes.c_ulonglong),
                    ("ullTotalVirtual", ctypes.c_ulonglong),
                    ("ullAvailVirtual", ctypes.c_ulonglong),
                    ("ullAvailExtendedVirtual", ctypes.c_ulonglong),
                ]

            stat = MEMORYSTATUSEX()
            stat.dwLength = ctypes.sizeof(MEMORYSTATUSEX)
            ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(stat))  # type: ignore[attr-defined]
            return max(1, int(stat.ullTotalPhys) // (1024**3))
        except Exception:
            return 16
    return 16


@lru_cache(maxsize=1)
def _detect_cpu_brand() -> str:
    if platform.system() == "Darwin":
        try:
            out = subprocess.check_output(
                ["sysctl", "-n", "machdep.cpu.brand_string"], text=True, timeout=2
            ).strip()
            if out:
                return out
        except (OSError, subprocess.SubprocessError):
            pass
    return platform.processor() or platform.machine() or "CPU"


@lru_cache(maxsize=1)
def _detect_physical_cores() -> int:
    if platform.system() == "Darwin":
        try:
            out = subprocess.check_output(["sysctl", "-n", "hw.physicalcpu"], text=True, timeout=2)
            cores = int(out.strip())
            if cores > 0:
                return cores
        except (OSError, ValueError, subprocess.SubprocessError):
            pass
    return max(1, (os.cpu_count() or 4) // 2)


def detect_hardware() -> dict[str, Any]:
    ram_gb = _detect_ram_gb()
    arch = platform.machine()
    free_disk_gb = int(shutil.disk_usage(PROJECT_ROOT).free // (1024**3))
    if arch == "arm64":
        recommended_ctx_size = 8192 if ram_gb <= 20 else (16384 if ram_gb < 32 else 65536)
    else:
        # CPU-only x86_64: keep KV cache RAM & cold-load time lean
        recommended_ctx_size = 8192 if ram_gb <= 20 else 16384
    recommended_parallel = 2 if ram_gb >= 20 else 1
    echo_dir = get_echolearning_models_dir()
    echo_found = False
    if echo_dir is not None:
        echo_found = any(echo_dir.glob("Qwen3.5-*.gguf")) or (
            echo_dir / "ggml-large-v3-turbo.bin"
        ).is_file()
    return {
        "arch": arch,
        "os": platform.system(),
        "cpu_brand": _detect_cpu_brand(),
        "physical_cores": _detect_physical_cores(),
        "ram_gb": ram_gb,
        "free_disk_gb": free_disk_gb,
        "recommended_model": DEFAULT_LOCAL_LLM_ID,
        "recommended_ctx_size": recommended_ctx_size,
        "recommended_parallel": recommended_parallel,
        "echolearning_models_found": echo_found,
        "echolearning_models_dir": str(echo_dir) if echo_dir else None,
    }


def is_port_in_use(port: int, host: str = APP_HOST) -> bool:
    """Checks whether a TCP port is currently accepting connections on host."""
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.settimeout(0.5)
        return sock.connect_ex((host, port)) == 0


def read_owned_pid(service_name: str) -> int | None:
    """Reads an owned process ID from .pids/<service_name>.pid if valid."""
    pid_file = get_pids_dir() / f"{service_name}.pid"
    if not pid_file.is_file():
        return None
    try:
        raw = pid_file.read_text(encoding="utf-8").strip().splitlines()[0].strip()
        pid = int(raw)
        return pid if pid > 0 else None
    except (OSError, ValueError, IndexError):
        return None


def write_owned_pid(service_name: str, pid: int) -> Path:
    pids_dir = get_pids_dir()
    pids_dir.mkdir(parents=True, exist_ok=True)
    pid_file = pids_dir / f"{service_name}.pid"
    pid_file.write_text(f"{pid}\n", encoding="utf-8")
    return pid_file


def clear_owned_pid(service_name: str) -> None:
    (get_pids_dir() / f"{service_name}.pid").unlink(missing_ok=True)


def is_pid_alive(pid: int) -> bool:
    if pid <= 0:
        return False
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


def _read_pid_command(pid: int) -> str:
    """Returns the full command line for a PID on POSIX systems, or empty string on error."""
    if pid <= 0 or platform.system() == "Windows":
        return ""
    try:
        return subprocess.check_output(
            ["ps", "-ww", "-p", str(pid), "-o", "command="],
            text=True,
            timeout=2,
            stderr=subprocess.DEVNULL,
        ).strip()
    except (OSError, subprocess.SubprocessError):
        return ""


def verify_owned_pid_command(pid: int, service_name: str) -> bool:
    """Verifies a PID belongs to VoiceNoteTaker or its managed local AI binaries."""
    if pid <= 0 or not is_pid_alive(pid):
        return False
    cmd = _read_pid_command(pid)
    if not cmd:
        return False
    lower = cmd.lower()
    svc = (service_name or "").strip().lower()
    if svc == "llama":
        return "llama-server" in lower
    if svc == "whisper":
        return "whisper-server" in lower
    if svc in {"live_stt", "whisper_tiny"}:
        return "sensevoice_worker" in lower or "whisper-server" in lower
    if svc == "launcher":
        return "start.sh" in lower
    markers = (
        str(PROJECT_ROOT).lower(),
        "voicenotetaker",
        "llama-server",
        "whisper-server",
        "sensevoice_worker",
        "start.sh",
    )
    return any(marker in lower for marker in markers)


def stop_owned_launcher_lock() -> bool:
    """Stops a verified owned start.sh launcher recorded in .pids/launcher.lock/owner."""
    import signal
    import time

    lock_dir = get_pids_dir() / "launcher.lock"
    owner_file = lock_dir / "owner"
    if not lock_dir.exists():
        return False

    stopped = False
    pid: int | None = None
    if owner_file.is_file():
        try:
            raw = owner_file.read_text(encoding="utf-8").strip().splitlines()[0].strip()
            parsed = int(raw)
            if parsed > 0:
                pid = parsed
        except (OSError, ValueError, IndexError):
            pid = None

    if pid is not None and is_pid_alive(pid):
        cmd = _read_pid_command(pid).lower()
        if "start.sh" in cmd:
            try:
                os.kill(pid, signal.SIGTERM)
                stopped = True
            except OSError:
                stopped = False
            if stopped:
                deadline = time.monotonic() + 5.0
                while time.monotonic() < deadline and is_pid_alive(pid):
                    time.sleep(0.15)
                if is_pid_alive(pid):
                    try:
                        os.kill(pid, signal.SIGKILL)
                    except OSError:
                        pass

    owner_file.unlink(missing_ok=True)
    shutil.rmtree(lock_dir, ignore_errors=True)
    return stopped
