"""Regression tests for downloader isolation, Gemini v1beta STT, and SSE streaming."""

from __future__ import annotations

import hashlib
import io
import json
import wave
from collections.abc import AsyncGenerator
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient
from google.adk.models.base_llm import BaseLlm
from google.adk.models.llm_request import LlmRequest
from google.adk.models.llm_response import LlmResponse
from google.genai import types

from voicenotetaker import config
from voicenotetaker.agents.polishing_workflow import PolishingWorkflowService
from voicenotetaker.audio.clips import save_uploaded_clip
from voicenotetaker.audio.stt import transcribe_audio_file
from voicenotetaker.main import create_app
from voicenotetaker.models.downloader import ModelDownloadManager
from voicenotetaker.models.router import HybridModelRouter
from voicenotetaker.wiki.service import PersonalWikiService


class _FakeLlm(BaseLlm):
    model: str = "fake-qwen3.5-9b-q6_k"
    canned_prefix: str = ""

    async def generate_content_async(
        self, llm_request: LlmRequest, stream: bool = False
    ) -> AsyncGenerator[LlmResponse, None]:
        yield LlmResponse(
            content=types.Content(
                role="model",
                parts=[types.Part(text=f"{self.canned_prefix}Hello world from test clip.")],
            )
        )


def _wav_bytes() -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(16000)
        wf.writeframes(b"\x00\x00" * 1600)
    return buf.getvalue()


@pytest.mark.asyncio
async def test_downloader_targets_local_dir_saves_default_and_starts_servers(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    data_dir = tmp_path / "data"
    local_models_dir = tmp_path / "local_models"
    echo_dir = tmp_path / "echo_models"
    data_dir.mkdir()
    local_models_dir.mkdir()
    echo_dir.mkdir()

    monkeypatch.setenv("VOICENOTE_DATA_DIR", str(data_dir))
    monkeypatch.setattr(config, "PROJECT_ROOT", tmp_path)
    # Place local models under tmp_path / "models"
    real_local_models = tmp_path / "models"
    real_local_models.mkdir()
    monkeypatch.delenv("VOICENOTE_MODELS_DIR", raising=False)
    monkeypatch.setattr(config, "get_echolearning_models_dir", lambda: echo_dir)

    # Pre-seed EchoLearning with dummy files to verify reuse=False ignores them
    (echo_dir / "Qwen3.5-9B-Q6_K.gguf").write_bytes(b"echo-only")
    (echo_dir / "ggml-large-v3-turbo.bin").write_bytes(b"echo-only")

    # Serve deterministic small payloads from mocked httpx
    file_payloads = {
        "ggml-large-v3-turbo.bin": b"whisper-large-bytes",
        "ggml-tiny.bin": b"whisper-tiny-bytes",
        "Qwen3.5-4B-Q6_K.gguf": b"qwen-4b-bytes",
    }
    shas = {k: hashlib.sha256(v).hexdigest() for k, v in file_payloads.items()}
    patched_llm = tuple(
        config.LocalModelSpec(
            id=m.id,
            filename=m.filename,
            sha256=shas.get(m.filename, m.sha256),
            url=f"https://example.test/{m.filename}",
            size_gib=m.size_gib,
            ram_gb=m.ram_gb,
            min_ram_gb=m.min_ram_gb,
            kind=m.kind,
            recommended=m.recommended,
        )
        for m in config.LOCAL_LLM_CATALOG
    )
    patched_whisper = tuple(
        config.LocalModelSpec(
            id=m.id,
            filename=m.filename,
            sha256=shas.get(m.filename),
            url=f"https://example.test/{m.filename}",
            size_gib=m.size_gib,
            ram_gb=m.ram_gb,
            min_ram_gb=m.min_ram_gb,
            kind=m.kind,
            recommended=m.recommended,
        )
        for m in config.WHISPER_CATALOG
    )
    monkeypatch.setattr(config, "LOCAL_LLM_CATALOG", patched_llm)
    monkeypatch.setattr(config, "WHISPER_CATALOG", patched_whisper)

    def handler(request: httpx.Request) -> httpx.Response:
        fname = request.url.path.rsplit("/", 1)[-1]
        return httpx.Response(200, content=file_payloads[fname])

    transport = httpx.MockTransport(handler)
    orig_async_client = httpx.AsyncClient

    def mock_client(*args: Any, **kwargs: Any) -> httpx.AsyncClient:
        kwargs["transport"] = transport
        return orig_async_client(*args, **kwargs)

    monkeypatch.setattr("voicenotetaker.models.downloader.httpx.AsyncClient", mock_client)

    started_calls: list[tuple[str, Path]] = []

    async def fake_server_starter(model_id: str, models_dir: Path) -> dict[str, Any]:
        started_calls.append((model_id, models_dir))
        return {"llama": {"status": "started"}, "whisper": {"status": "started"}}

    mgr = ModelDownloadManager(server_starter=fake_server_starter)
    job = mgr.start_download(
        ["qwen3.5-4b-q6_k", "whisper-large-v3-turbo"],
        include_whisper_tiny=True,
        include_sensevoice=False,
        reuse_echolearning=False,
    )
    await mgr._tasks[job.job_id]

    final_job = mgr.get_job(job.job_id)
    assert final_job is not None
    assert final_job.status == "completed"
    assert final_job.stage == "completed"
    assert final_job.progress_pct == 100.0
    assert (real_local_models / "Qwen3.5-4B-Q6_K.gguf").read_bytes() == b"qwen-4b-bytes"
    assert (real_local_models / "ggml-large-v3-turbo.bin").read_bytes() == b"whisper-large-bytes"
    assert (real_local_models / "ggml-tiny.bin").read_bytes() == b"whisper-tiny-bytes"
    assert started_calls == [("qwen3.5-4b-q6_k", real_local_models)]

    saved_settings = config.load_settings(include_model_status=True)
    assert saved_settings["local_llm_tier"] == "qwen3.5-4b-q6_k"
    assert saved_settings["use_shared_echolearning_models"] is False
    assert saved_settings["ai_mode"] == "local"
    assert saved_settings["whisper_models_status"]["local"]["large_installed"] is True
    assert saved_settings["whisper_models_status"]["local"]["tiny_installed"] is True


@pytest.mark.asyncio
async def test_gemini_stt_uses_v1beta_and_extracts_text(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    data_dir = tmp_path / "data"
    data_dir.mkdir()
    monkeypatch.setenv("VOICENOTE_DATA_DIR", str(data_dir))
    config.save_gemini_api_key("AIzaSyV1BetaTestKey1234567890")
    config.save_settings({"ai_mode": "cloud"})

    clip_path = tmp_path / "sample.wav"
    clip_path.write_bytes(_wav_bytes())

    captured: dict[str, Any] = {}

    class FakeModels:
        async def generate_content(self, *, model: str, contents: Any, config: Any) -> Any:
            captured["model"] = model
            return SimpleNamespace(
                candidates=[
                    SimpleNamespace(
                        content=SimpleNamespace(parts=[SimpleNamespace(text="Hello from Gemini v1beta.")])
                    )
                ],
                text="Hello from Gemini v1beta.",
            )

    class FakeClient:
        def __init__(self, *, api_key: str, http_options: Any = None) -> None:
            captured["api_key"] = api_key
            captured["api_version"] = getattr(http_options, "api_version", None)
            self.aio = SimpleNamespace(models=FakeModels())

    monkeypatch.setattr("voicenotetaker.audio.stt.genai.Client", FakeClient)
    router = HybridModelRouter()
    transcript = await transcribe_audio_file(clip_path, "en", router)

    assert captured["api_version"] == "v1beta"
    assert captured["model"] == "gemini-3.5-transcribe"
    assert transcript == "Hello from Gemini v1beta."


def test_sse_refine_and_structure_emit_standard_events_and_errors(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    data_dir = tmp_path / "data"
    data_dir.mkdir()
    monkeypatch.setenv("VOICENOTE_DATA_DIR", str(data_dir))

    async def fake_transcribe(audio_path: Path, language: str, router: Any, prompt_hint: str = "") -> str:
        return "Hello world from test clip."

    monkeypatch.setattr("voicenotetaker.agents.polishing_workflow.transcribe_audio_file", fake_transcribe)

    router = HybridModelRouter()
    wiki = PersonalWikiService(wiki_dir=data_dir / "notes_wiki")
    wiki.ensure_initialized()
    polishing = PolishingWorkflowService(
        router,
        wiki,
        db_path=data_dir / "sessions.db",
        cleanup_model=_FakeLlm(canned_prefix="[CLEANED] "),
        structure_model=_FakeLlm(canned_prefix="## Hook\n[STRUCTURED] "),
    )
    app = create_app(router=router, wiki_service=wiki, polishing_service=polishing)
    client = TestClient(app)

    created = client.post("/api/drafts", json={"speaking_language": "en"}).json()
    draft_id = created["draft_id"]
    save_info = save_uploaded_clip(draft_id, _wav_bytes(), "clip1.wav")
    # Register clip via upload endpoint
    resp_up = client.post(
        f"/api/drafts/{draft_id}/clips",
        files={"file": ("clip1.wav", _wav_bytes(), "audio/wav")},
    )
    assert resp_up.status_code == 200
    assert save_info["clip_id"]

    with client.stream("POST", f"/api/drafts/{draft_id}/refine/stream", json={"speaking_language": "en"}) as resp:
        assert resp.status_code == 200
        raw_sse = resp.read().decode("utf-8")

    assert "event: progress" in raw_sse
    assert "event: token" in raw_sse
    assert "event: paused" in raw_sse
    assert "[CLEANED]" in raw_sse

    # Also verify error stream format when draft does not exist
    with client.stream("POST", "/api/drafts/missing-id/refine/stream", json={}) as err_resp:
        err_sse = err_resp.read().decode("utf-8")
    assert "event: error" in err_sse
    payload_line = [ln for ln in err_sse.splitlines() if ln.startswith("data:")][1]
    assert "not found" in json.loads(payload_line[5:])["detail"].lower()
