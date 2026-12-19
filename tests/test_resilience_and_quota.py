"""Comprehensive offline unit & contract tests for Audit P0-P3 backend hardening."""

from __future__ import annotations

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
from google.genai import errors as genai_errors
from google.genai import types

from voicenotetaker import config
from voicenotetaker.agents.polishing_workflow import (
    PolishingWorkflowService,
    split_text_into_segments,
)
from voicenotetaker.audio.chunker import cleanup_chunks, split_audio_into_chunks
from voicenotetaker.audio.clips import probe_audio_duration, save_uploaded_clip
from voicenotetaker.audio.stt import transcribe_audio_file
from voicenotetaker.main import _stream_workflow_step, create_app
from voicenotetaker.models.router import (
    HybridModelRouter,
    LocalNetworkViolationError,
    ResilientFallbackLlm,
)
from voicenotetaker.wiki.service import PersonalWikiService


class _RaisingCloudLlm(BaseLlm):
    model: str = "gemini-4-hydrogen"
    error_to_raise: Exception

    async def generate_content_async(
        self, llm_request: LlmRequest, stream: bool = False
    ) -> AsyncGenerator[LlmResponse, None]:
        raise self.error_to_raise
        yield  # pragma: no cover


class _StubLocalLlm(BaseLlm):
    model: str = "openai/qwen3.5-9b"
    reply: str = "Local fallback reply."

    async def generate_content_async(
        self, llm_request: LlmRequest, stream: bool = False
    ) -> AsyncGenerator[LlmResponse, None]:
        yield LlmResponse(
            content=types.Content(role="model", parts=[types.Part(text=self.reply)])
        )


def _make_wav_file(path: Path, duration_sec: float, sample_rate: int = 16000) -> Path:
    n_frames = int(duration_sec * sample_rate)
    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(b"\x00\x00" * n_frames)
    return path


def _make_wav_bytes(duration_sec: float = 0.25, sample_rate: int = 16000) -> bytes:
    buf = io.BytesIO()
    n_frames = int(duration_sec * sample_rate)
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(b"\x00\x00" * n_frames)
    return buf.getvalue()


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
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    monkeypatch.delenv("GOOGLE_API_KEY", raising=False)
    return tmp_path


# --- 1. Model dir isolation (Audit 7A #1) ---


def test_model_dir_isolation_overrides_echolearning_env(
    isolated_env: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    echo_dir = isolated_env / "EchoLearning" / "models"
    echo_dir.mkdir(parents=True)
    monkeypatch.setattr(config, "PROJECT_ROOT", isolated_env)
    monkeypatch.setattr(config, "get_echolearning_models_dir", lambda: echo_dir)
    monkeypatch.setenv("VOICENOTE_MODELS_DIR", str(echo_dir))

    config.save_settings({"use_shared_echolearning_models": False})
    resolved = config.get_models_dir()
    assert resolved == isolated_env / "models"

    config.save_settings({"use_shared_echolearning_models": True})
    assert config.get_models_dir() == echo_dir


def test_deprecated_gemini_25_flash_removed() -> None:
    for models in config.AVAILABLE_GEMINI_MODELS.values():
        assert "gemini-2.5-flash" not in models
        assert "gemini-2.5-flash-live" not in models


# --- 2. One-way Cloud -> Local fallback invariant (Audit 7A #2) ---


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "exc",
    [
        genai_errors.ClientError(429, {"error": {"code": 429, "message": "RESOURCE_EXHAUSTED"}}),
        genai_errors.ServerError(503, {"error": {"code": 503, "message": "UNAVAILABLE"}}),
        httpx.ReadTimeout("timed out"),
    ],
)
async def test_resilient_fallback_llm_cloud_to_local_and_notice(
    isolated_env: Path,
    monkeypatch: pytest.MonkeyPatch,
    exc: Exception,
) -> None:
    config.save_gemini_api_key("AIzaSyFallbackTestKey1234567890")
    config.save_settings({"ai_mode": "cloud", "auto_fallback_to_local": True})

    notices: list[dict[str, Any]] = []

    async def capture_notice(payload: dict[str, Any]) -> None:
        notices.append(payload)

    router = HybridModelRouter(llama_url="http://127.0.0.1:18080/v1")

    async def fake_ensure_ready(task: str) -> dict[str, Any]:
        return {"status": "ready", "url": "http://127.0.0.1:18080/v1", "active_model": "qwen3.5-9b"}

    monkeypatch.setattr(router, "ensure_local_ready_for_fallback", fake_ensure_ready)
    monkeypatch.setattr("voicenotetaker.models.router.LiteLlm", lambda **_kwargs: _StubLocalLlm(reply="Recovered locally"))

    wrapper = ResilientFallbackLlm(
        model="gemini-4-hydrogen",
        primary=_RaisingCloudLlm(error_to_raise=exc),
        router=router,
        task="cleanup",
        notice_cb=capture_notice,
    )
    req = LlmRequest(contents=[types.Content(role="user", parts=[types.Part(text="hello")])])
    outputs = [resp async for resp in wrapper.generate_content_async(req, stream=True)]
    assert outputs[0].content is not None
    assert outputs[0].content.parts is not None
    assert outputs[0].content.parts[0].text == "Recovered locally"
    assert len(notices) == 1
    assert notices[0]["event"] == "notice"
    assert notices[0]["code"] == "cloud_fallback_local"
    assert notices[0]["task"] == "cleanup"


@pytest.mark.asyncio
async def test_stt_cloud_fallback_local_and_local_mode_never_calls_gemini(
    isolated_env: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    wav_path = _make_wav_file(isolated_env / "sample.wav", 0.3)

    # A. Cloud mode: 429 falls back to local Whisper and emits notice
    config.save_gemini_api_key("AIzaSySttFallbackKey1234567890")
    config.save_settings({"ai_mode": "cloud", "auto_fallback_to_local": True})

    notices: list[dict[str, Any]] = []

    async def on_notice(payload: dict[str, Any]) -> None:
        notices.append(payload)

    class _FailModels:
        async def generate_content(self, **_kwargs: Any) -> Any:
            raise genai_errors.ClientError(
                429,
                {
                    "error": {
                        "code": 429,
                        "message": "RESOURCE_EXHAUSTED",
                        "details": [
                            {
                                "violations": [
                                    {
                                        "quotaId": "GenerateContentInputTokensPerModelPerMinute-FreeTier",
                                        "quotaValue": "10000",
                                    }
                                ]
                            },
                            {"retryDelay": "11s"},
                        ],
                    }
                },
            )

    class _FailClient:
        def __init__(self, **_kwargs: Any) -> None:
            self.aio = SimpleNamespace(models=_FailModels())

    router = HybridModelRouter(whisper_url="http://127.0.0.1:18081")

    async def fake_ensure_ready(task: str) -> dict[str, Any]:
        return {"status": "ready", "url": "http://127.0.0.1:18081"}

    async def fake_local_whisper(audio_path: Path, language: str, _router: HybridModelRouter, *, prompt_hint: str = "") -> str:
        return "Transcribed by local whisper fallback."

    monkeypatch.setattr("voicenotetaker.audio.stt.genai.Client", _FailClient)
    monkeypatch.setattr(router, "ensure_local_ready_for_fallback", fake_ensure_ready)
    monkeypatch.setattr("voicenotetaker.audio.stt._transcribe_local_whisper", fake_local_whisper)

    text = await transcribe_audio_file(wav_path, "en", router, notice_cb=on_notice)
    assert text == "Transcribed by local whisper fallback."
    assert len(notices) == 1
    assert notices[0]["code"] == "cloud_fallback_local"
    assert notices[0]["task"] == "transcription"

    # Reactive quota calibration persisted FreeTier + 10000 TPM
    settings = config.load_settings(include_model_status=False)
    assert settings["gemini_quota_profile"]["detected_tier"] == "free"
    assert settings["gemini_quota_profile"]["detected_stt_tpm"] == 10000

    # B. Local mode: ZERO Gemini calls even if local Whisper raises an error
    config.save_settings({"ai_mode": "local"})
    gemini_called = False

    class _GuardClient:
        def __init__(self, **_kwargs: Any) -> None:
            nonlocal gemini_called
            gemini_called = True
            raise AssertionError("Gemini MUST NOT be called in Local Mode!")

    async def failing_local_whisper(*_args: Any, **_kwargs: Any) -> str:
        raise httpx.ConnectError("whisper down")

    monkeypatch.setattr("voicenotetaker.audio.stt.genai.Client", _GuardClient)
    monkeypatch.setattr("voicenotetaker.audio.stt._transcribe_local_whisper", failing_local_whisper)

    with pytest.raises(httpx.ConnectError):
        await transcribe_audio_file(wav_path, "en", router)
    assert gemini_called is False

    # provider_override="local" blocks Gemini even in Cloud Mode
    config.save_settings({"ai_mode": "cloud"})
    with pytest.raises(LocalNetworkViolationError):
        router.ensure_cloud_allowed("transcription", provider_override="local")


# --- 3. Per-clip/chunk durable transcript caching & resume (Audit 7A #3) ---


@pytest.mark.asyncio
async def test_per_clip_transcript_caching_and_resume_after_failure(
    isolated_env: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    data_dir = isolated_env / "data"
    router = HybridModelRouter()
    wiki = PersonalWikiService(wiki_dir=data_dir / "notes_wiki")
    wiki.ensure_initialized()

    polishing = PolishingWorkflowService(
        router,
        wiki,
        db_path=data_dir / "sessions.db",
        cleanup_model=_StubLocalLlm(reply="[CLEANED] All 5 clips"),
        structure_model=_StubLocalLlm(reply="## Hook\nStructured"),
    )

    draft = await polishing.create_draft(speaking_language="en", title="Five Clip Test")
    draft_id = draft["draft_id"]
    clip_ids: list[str] = []
    for i in range(5):
        info = save_uploaded_clip(draft_id, _make_wav_bytes(0.15), f"clip{i + 1}.wav")
        clip_ids.append(str(info["clip_id"]))
        await polishing.add_clip(draft_id, info)

    calls_attempt_1: list[str] = []

    async def fail_on_clip_3(audio_path: Path, language: str, _router: Any) -> str:
        stem = audio_path.stem
        calls_attempt_1.append(stem)
        if stem == clip_ids[2]:
            raise RuntimeError("Simulated STT failure on clip 3")
        return f"Transcript for {stem}"

    monkeypatch.setattr("voicenotetaker.agents.polishing_workflow.transcribe_audio_file", fail_on_clip_3)

    with pytest.raises(RuntimeError, match="clip 3"):
        await polishing.refine(draft_id)
    assert len(calls_attempt_1) == 3

    # Verify clips 1 & 2 are durably cached in sessions.db right after failure
    raw_state = await polishing.get_raw_draft_state(draft_id)
    cached = raw_state.get("chunk_transcripts") or {}
    assert len(cached) == 2

    calls_attempt_2: list[str] = []

    async def succeed_remaining(audio_path: Path, language: str, _router: Any) -> str:
        stem = audio_path.stem
        calls_attempt_2.append(stem)
        return f"Transcript for {stem}"

    monkeypatch.setattr("voicenotetaker.agents.polishing_workflow.transcribe_audio_file", succeed_remaining)

    finished = await polishing.refine(draft_id)
    assert finished["status"] == "awaiting_stage1_review"
    # Clips 1 & 2 MUST be skipped (served from cache); only clips 3-5 transcribed!
    assert calls_attempt_2 == clip_ids[2:]
    for cid in clip_ids:
        assert f"Transcript for {cid}" in finished["stage1_raw_transcript"]


# --- 4. Audio chunking TPM guard (Audit 7A #4) ---


def test_audio_chunker_splits_406s_wav_under_180s(tmp_path: Path) -> None:
    wav_path = _make_wav_file(tmp_path / "long_406s.wav", 406.0, sample_rate=8000)
    chunks = split_audio_into_chunks(wav_path, max_chunk_seconds=180.0)
    try:
        assert len(chunks) >= 3
        for ch in chunks:
            dur = probe_audio_duration(ch.path)
            assert 0.0 < dur <= 180.01
            estimated_tokens = dur * 32
            assert estimated_tokens <= 5761
    finally:
        cleanup_chunks(chunks)
    for ch in chunks:
        if ch.is_temp:
            assert not ch.path.exists()


def test_split_text_into_800_word_segments() -> None:
    # 1,900 words across paragraphs should split into 3 segments
    para = " ".join(f"word{i}" for i in range(250)) + "."
    text = "\n\n".join([para] * 7 + [" ".join(f"tail{i}" for i in range(150)) + "."])
    segs = split_text_into_segments(text, target_words=800)
    assert len(segs) == 3
    for seg in segs:
        assert len(seg.split()) <= 800


# --- 5. Lazy workflow model instantiation (Audit 7A #5) ---


@pytest.mark.asyncio
async def test_lazy_workflow_model_resolution_without_gemini_key(
    isolated_env: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Stage 1 = Local, Stage 2 = Gemini, NO Gemini API key saved!
    config.save_settings(
        {
            "ai_mode": "hybrid",
            "task_routing": {
                "transcription": {"provider": "local", "model": "whisper-large-v3-turbo"},
                "cleanup": {"provider": "local", "model": "qwen3.5-9b-q6_k"},
                "structuring": {"provider": "gemini", "model": "gemini-4-hydrogen"},
                "wiki_ingest": {"provider": "local", "model": "qwen3.5-9b-q6_k"},
                "ask_wiki": {"provider": "local", "model": "qwen3.5-9b-q6_k"},
                "teleprompter": {"provider": "local", "model": "whisper-tiny"},
            },
        }
    )
    assert config.is_gemini_configured() is False

    data_dir = isolated_env / "data"
    router = HybridModelRouter()
    wiki = PersonalWikiService(wiki_dir=data_dir / "notes_wiki")
    wiki.ensure_initialized()

    # Patch router.get_resilient_adk_model to return stub for cleanup and explode if structuring is requested
    def fake_get_resilient(task: str, **_kwargs: Any) -> BaseLlm:
        if task == "cleanup":
            return _StubLocalLlm(reply="Cleaned locally without Gemini key.")
        raise AssertionError(f"Unexpected eager model resolution for task '{task}'!")

    monkeypatch.setattr(router, "get_resilient_adk_model", fake_get_resilient)

    async def fake_transcribe(audio_path: Path, language: str, _router: Any) -> str:
        return "Local spoken content."

    monkeypatch.setattr("voicenotetaker.agents.polishing_workflow.transcribe_audio_file", fake_transcribe)

    polishing = PolishingWorkflowService(router, wiki, db_path=data_dir / "sessions.db")
    draft = await polishing.create_draft(speaking_language="en", title="Hybrid Lazy Test")
    draft_id = draft["draft_id"]
    clip = save_uploaded_clip(draft_id, _make_wav_bytes(0.15), "take.wav")
    await polishing.add_clip(draft_id, clip)

    refined = await polishing.refine(draft_id)
    assert refined["status"] == "awaiting_stage1_review"
    assert refined["stage1_cleaned_draft"] == "Cleaned locally without Gemini key."

    saved = await polishing.finalize(
        draft_id,
        title="Hybrid Lazy Test",
        final_script=refined["stage1_cleaned_draft"],
    )
    assert saved["note"]["id"]


# --- 6. list_notes() fault isolation & date sort (Audit 7A #6) ---


def test_list_notes_fault_isolation_and_date_sort(isolated_env: Path) -> None:
    data_dir = isolated_env / "data"
    wiki = PersonalWikiService(wiki_dir=data_dir / "notes_wiki")
    wiki.ensure_initialized()

    # Write valid older & newer notes manually to control exact dates + filename ordering
    older = wiki.raw_notes_dir / "z-older-note.md"
    older.write_text(
        "---\nid: z-older-note\ntitle: Older Note\ndate: 2026-12-01T09:00:00Z\nlanguage: en\n---\n\n## Final Transcript\n\nOld text.\n",
        encoding="utf-8",
    )
    newer = wiki.raw_notes_dir / "a-newer-note.md"
    newer.write_text(
        "---\nid: a-newer-note\ntitle: Newer Note\ndate: 2026-12-19T12:00:00Z\nlanguage: en\n---\n\n## Final Transcript\n\nNew text.\n",
        encoding="utf-8",
    )
    corrupt = wiki.raw_notes_dir / "2026-12-20-corrupt.md"
    corrupt.write_text(
        "---\ntitle: [unterminated yaml\nbad: : :\n---\n\nBroken frontmatter.\n",
        encoding="utf-8",
    )

    app = create_app(wiki_service=wiki)
    with TestClient(app) as client:
        resp = client.get("/api/notes")
    assert resp.status_code == 200
    notes = resp.json()
    assert [n["id"] for n in notes] == ["a-newer-note", "z-older-note"]


# --- 7. Reactive Gemini quota-tier calibration & settings contract (Audit 7A #7) ---


def test_settings_quota_tier_contract_and_limit_computation(isolated_env: Path) -> None:
    app = create_app()
    with TestClient(app) as client:
        # Saving a Gemini key defaults gemini_plan_tier to "free"
        client.post("/api/secrets/gemini", json={"api_key": "AIzaSyQuotaContractKey1234567"})
        s = client.get("/api/settings").json()
        assert s["gemini_plan_tier"] == "free"
        assert s["auto_fallback_to_local"] is True
        assert s["gemini_quota_profile"] is None
        # Still in Local Mode -> unlimited (null)
        assert s["cloud_recording_limit_seconds"] is None

        # Cloud Mode + Free Tier -> 300s cap
        s_cloud = client.patch("/api/settings", json={"ai_mode": "cloud"}).json()
        assert s_cloud["cloud_recording_limit_seconds"] == 300

        # Cloud Mode + Paid Tier (no FreeTier event yet) -> null
        s_paid = client.patch("/api/settings", json={"gemini_plan_tier": "paid"}).json()
        assert s_paid["cloud_recording_limit_seconds"] is None

        # Hybrid Mode with Local Whisper -> null even if free tier
        s_hybrid = client.patch(
            "/api/settings",
            json={
                "ai_mode": "hybrid",
                "gemini_plan_tier": "free",
                "task_routing": {
                    "transcription": {"provider": "local", "model": "whisper-large-v3-turbo"},
                    "cleanup": {"provider": "gemini", "model": "gemini-4-hydrogen"},
                    "structuring": {"provider": "gemini", "model": "gemini-4-hydrogen"},
                    "wiki_ingest": {"provider": "gemini", "model": "gemini-4-hydrogen"},
                    "ask_wiki": {"provider": "gemini", "model": "gemini-4-hydrogen"},
                    "teleprompter": {"provider": "local", "model": "whisper-tiny"},
                },
            },
        ).json()
        assert s_hybrid["cloud_recording_limit_seconds"] is None

        # Reactive 429 FreeTier overrides manual "paid" selection and clamps lower TPM
        client.patch("/api/settings", json={"ai_mode": "cloud", "gemini_plan_tier": "paid"})
        config.record_gemini_quota_event(detected_tier="free", detected_stt_tpm=6400)
        s_cal = client.get("/api/settings").json()
        assert s_cal["gemini_quota_profile"]["detected_tier"] == "free"
        assert s_cal["gemini_quota_profile"]["detected_stt_tpm"] == 6400
        assert s_cal["cloud_recording_limit_seconds"] == 192

        # Local Mode always returns null even after FreeTier event
        s_local = client.patch("/api/settings", json={"ai_mode": "local"}).json()
        assert s_local["cloud_recording_limit_seconds"] is None


# --- 8. Dynamic alias binding, HTTP 503 loading status & SSE notice forwarding ---


@pytest.mark.asyncio
async def test_check_local_llm_health_loading_and_fallback_url_binding(
    isolated_env: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    def loading_handler(request: httpx.Request) -> httpx.Response:
        if ":8080" in str(request.url):
            return httpx.Response(503, json={"error": {"message": "Loading model"}})
        raise httpx.ConnectError("not listening")

    orig_client = httpx.AsyncClient

    def mock_loading_client(*args: Any, **kwargs: Any) -> httpx.AsyncClient:
        kwargs["transport"] = httpx.MockTransport(loading_handler)
        return orig_client(*args, **kwargs)

    monkeypatch.setattr("voicenotetaker.models.router.httpx.AsyncClient", mock_loading_client)
    router = HybridModelRouter(llama_url="http://127.0.0.1:8080/v1")
    health = await router.check_local_llm_health()
    assert health["status"] == "loading"

    # Now :8080 fails and :18080 responds ready with EchoLearning alias "qwen3.5-9b"
    def fallback_ready_handler(request: httpx.Request) -> httpx.Response:
        if ":18080" in str(request.url):
            return httpx.Response(200, json={"data": [{"id": "qwen3.5-9b"}]})
        raise httpx.ConnectError("down")

    def mock_ready_client(*args: Any, **kwargs: Any) -> httpx.AsyncClient:
        kwargs["transport"] = httpx.MockTransport(fallback_ready_handler)
        return orig_client(*args, **kwargs)

    monkeypatch.setattr("voicenotetaker.models.router.httpx.AsyncClient", mock_ready_client)
    health2 = await router.check_local_llm_health()
    assert health2["status"] == "ready"
    assert health2["active_model"] == "qwen3.5-9b"
    assert router.llama_url == "http://127.0.0.1:18080/v1"


@pytest.mark.asyncio
async def test_stream_workflow_step_forwards_notice_and_resets_idle_timeout() -> None:
    async def runner_factory(cb: Any) -> dict[str, Any]:
        await cb(
            {
                "event": "notice",
                "code": "cloud_fallback_local",
                "task": "cleanup",
                "reason": "rate_limit_429",
                "message": "Switched to local AI.",
            }
        )
        await cb({"event": "token", "text": "Part 1 "})
        await cb({"event": "token", "text": "Part 2"})
        return {"stage1_cleaned_draft": "Part 1 Part 2"}

    events = [
        chunk
        async for chunk in _stream_workflow_step(
            initial_stage="preparing",
            initial_message="Starting...",
            runner_coro_factory=runner_factory,
            text_field="stage1_cleaned_draft",
            idle_timeout_seconds=10.0,
        )
    ]
    joined = "".join(events)
    assert "event: notice" in joined
    assert "cloud_fallback_local" in joined
    assert "event: token" in joined
    assert "Part 1 " in joined
    assert "event: paused" in joined
    assert json.loads(
        [ln for ln in joined.splitlines() if ln.startswith("data:") and "cloud_fallback_local" in ln][0][5:]
    )["reason"] == "rate_limit_429"
