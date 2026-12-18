"""Offline tests for config, ports, PID ownership, 0600 Gemini vault, and HybridModelRouter."""

from __future__ import annotations

import os
import stat
from pathlib import Path

import pytest
from google.adk.models.google_llm import Gemini
from google.adk.models.lite_llm import LiteLlm

from voicenotetaker import config
from voicenotetaker.models.router import HybridModelRouter, LocalNetworkViolationError


@pytest.fixture()
def isolated_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    data_dir = tmp_path / "data"
    pids_dir = tmp_path / ".pids"
    models_dir = tmp_path / "models"
    data_dir.mkdir()
    pids_dir.mkdir()
    models_dir.mkdir()
    monkeypatch.setenv("VOICENOTE_DATA_DIR", str(data_dir))
    monkeypatch.setenv("VOICENOTE_PIDS_DIR", str(pids_dir))
    monkeypatch.setenv("VOICENOTE_MODELS_DIR", str(models_dir))
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    monkeypatch.delenv("GOOGLE_API_KEY", raising=False)
    return tmp_path


def test_ports_and_default_model_catalog(isolated_env: Path) -> None:
    assert config.APP_PORT == 8810
    assert config.LLAMA_DEFAULT_PORT == 8080
    assert config.LLAMA_FALLBACK_PORT == 18080
    assert config.WHISPER_SAFE_PORT == 18081
    assert config.TELEPROMPTER_WHISPER_PORT == 18082
    assert config.DEFAULT_LOCAL_LLM_ID == "qwen3.5-9b-q6_k"

    ids = [m.id for m in config.LOCAL_LLM_CATALOG]
    assert ids == [
        "qwen3.5-4b-q6_k",
        "qwen3.5-9b-q4_k_m",
        "qwen3.5-9b-q6_k",
        "qwen3.5-27b-q4_k_m",
        "qwen3.5-35b-a3b-q4_k_m",
    ]
    default_spec = next(m for m in config.LOCAL_LLM_CATALOG if m.id == "qwen3.5-9b-q6_k")
    assert default_spec.recommended is True
    assert default_spec.filename == "Qwen3.5-9B-Q6_K.gguf"


def test_pid_ownership_helpers(isolated_env: Path) -> None:
    assert config.read_owned_pid("llama") is None
    pid_file = config.write_owned_pid("llama", os.getpid())
    assert pid_file.is_file()
    assert config.read_owned_pid("llama") == os.getpid()
    assert config.is_pid_alive(os.getpid()) is True
    config.clear_owned_pid("llama")
    assert config.read_owned_pid("llama") is None


def test_gemini_key_0600_vault_and_masking(isolated_env: Path) -> None:
    status_empty = config.get_gemini_key_status()
    assert status_empty == {"configured": False, "mask": None, "source": "none"}

    fake_key = "AIzaSyTestKey1234567890ABCD"
    saved = config.save_gemini_api_key(fake_key)
    assert saved["configured"] is True
    assert saved["source"] == "saved"
    assert saved["mask"] == "AIza••••ABCD"

    key_path = config.get_gemini_key_path()
    assert key_path.is_file()
    mode = stat.S_IMODE(key_path.stat().st_mode)
    assert mode == 0o600
    assert config.get_gemini_api_key() == fake_key

    cleared = config.clear_gemini_api_key()
    assert cleared["configured"] is False
    assert not key_path.exists()


def test_no_openai_provider_allowed(isolated_env: Path) -> None:
    with pytest.raises(ValueError, match="Unsupported provider 'openai'"):
        config.save_settings(
            {
                "ai_mode": "hybrid",
                "task_routing": {
                    "cleanup": {"provider": "openai", "model": "gpt-4o"},
                },
            }
        )


def test_hybrid_router_local_cloud_and_mixed(isolated_env: Path) -> None:
    router = HybridModelRouter()

    # 1. Local Mode: returns LiteLlm with enable_thinking=False, temperature=0.2, blocks cloud calls
    local_model = router.get_adk_model("cleanup")
    assert isinstance(local_model, LiteLlm)
    assert local_model.model == "openai/qwen3.5-9b-q6_k"
    assert local_model._additional_args.get("temperature") == 0.2
    assert local_model._additional_args.get("extra_body") == {
        "chat_template_kwargs": {"enable_thinking": False}
    }

    with pytest.raises(LocalNetworkViolationError):
        router.ensure_cloud_allowed("cleanup")

    # 2. Hybrid Mode: local transcription + Gemini structuring
    config.save_gemini_api_key("AIzaSyHybridTestKey1234567890")
    config.save_settings(
        {
            "ai_mode": "hybrid",
            "task_routing": {
                "transcription": {"provider": "local", "model": "whisper-large-v3-turbo"},
                "cleanup": {"provider": "local", "model": "qwen3.5-9b-q6_k"},
                "structuring": {"provider": "gemini", "model": "gemini-4-hydrogen"},
                "wiki_ingest": {"provider": "gemini", "model": "gemini-3.1-flash-lite"},
                "ask_wiki": {"provider": "gemini", "model": "gemini-4-hydrogen"},
                "teleprompter": {"provider": "local", "model": "whisper-tiny"},
            },
        }
    )

    assert router.resolve_route("transcription").provider == "local"
    assert router.resolve_route("cleanup").provider == "local"
    assert isinstance(router.get_adk_model("cleanup"), LiteLlm)

    structuring_model = router.get_adk_model("structuring")
    assert isinstance(structuring_model, Gemini)
    assert structuring_model.model == "gemini-4-hydrogen"

    # Local task still blocks external cloud calls
    with pytest.raises(LocalNetworkViolationError):
        router.ensure_cloud_allowed("transcription")
