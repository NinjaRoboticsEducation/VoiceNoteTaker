"""Offline tests for shared live audio core, Studio live preview WS, ref-counting, and dual-path polish."""

from __future__ import annotations

import asyncio
import io
import wave
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest
from fastapi.testclient import TestClient
from google.adk.models.base_llm import BaseLlm
from google.adk.models.llm_request import LlmRequest
from google.adk.models.llm_response import LlmResponse
from google.genai import types

from voicenotetaker import config
from voicenotetaker.agents.polishing_workflow import PolishingWorkflowService
from voicenotetaker.audio.live import (
    GeminiLiveSession,
    filter_whisper_hallucinations,
)
from voicenotetaker.main import create_app
from voicenotetaker.models.router import HybridModelRouter
from voicenotetaker.teleprompter.engine import (
    TeleprompterEngine,
    build_whisper_tiny_command,
)
from voicenotetaker.wiki.service import PersonalWikiService


def _make_wav_16k(duration_samples: int = 1600) -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(16000)
        wf.writeframes(b"\x01\x00" * duration_samples)
    return buf.getvalue()


class _StubLlm(BaseLlm):
    model: str = "stub-llm"
    reply: str = "Cleaned draft output."

    async def generate_content_async(self, llm_request: LlmRequest, stream: bool = False):
        yield LlmResponse(
            content=types.Content(role="model", parts=[types.Part(text=self.reply)]),
            partial=False,
        )


def _recv_until_type(ws: Any, target_type: str, *, max_frames: int = 10) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    seen: list[dict[str, Any]] = []
    for _ in range(max_frames):
        msg = ws.receive_json()
        seen.append(msg)
        if msg.get("type") == target_type:
            return msg, seen
    raise AssertionError(f"Did not receive frame type '{target_type}' in {seen}")


def test_filter_whisper_hallucinations_loops_and_boilerplate() -> None:
    # Exact truncated loop captured in real sessions.db
    assert (
        filter_whisper_hallucinations(
            "You can you can you can you can you can you can you can you can you"
        )
        == ""
    )
    # 1-, 3-, and 4-word loops repeating >= 3 times
    assert filter_whisper_hallucinations("yeah yeah yeah yeah") == ""
    assert filter_whisper_hallucinations("thank you very thank you very thank you very") == ""
    assert (
        filter_whisper_hallucinations(
            "we are going to we are going to we are going to we"
        )
        == ""
    )
    # Trailing loop after meaningful speech keeps clean speech
    assert (
        filter_whisper_hallucinations(
            "Today we calibrate the studio microphone. You can you can you can you"
        )
        == "Today we calibrate the studio microphone."
    )
    # CJK short character/phrase loops
    assert filter_whisper_hallucinations("謝謝謝謝謝謝") == ""
    assert filter_whisper_hallucinations("はい はい はい") == ""
    assert filter_whisper_hallucinations("今天今天今天") == ""
    # EN / JA / ZH silence boilerplate & tags
    for junk in (
        "",
        "   ",
        "... , ! ?",
        "♪ ♪",
        "[BLANK_AUDIO]",
        "[SILENCE]",
        "(music)",
        "[music]",
        "Thank you.",
        "Thanks for watching!",
        "Subtitles by Amara.org",
        "ご視聴ありがとうございました。",
        "字幕",
        "謝謝觀看",
        "谢谢观看",
    ):
        assert filter_whisper_hallucinations(junk) == "", f"Expected drop for {junk!r}"
    # Inline silence tags stripped while preserving real words
    assert filter_whisper_hallucinations("Hello [BLANK_AUDIO] world") == "Hello world"
    assert (
        filter_whisper_hallucinations("Welcome back to our recording studio.")
        == "Welcome back to our recording studio."
    )


def test_whisper_tiny_cpu_flags_for_6_core_and_4_core() -> None:
    cmd_6 = build_whisper_tiny_command("/opt/homebrew/bin/whisper-server", Path("/tmp/ggml-tiny.bin"), physical_cores=6)
    assert "--no-fallback" in cmd_6
    assert "--suppress-nst" in cmd_6
    assert cmd_6[cmd_6.index("--beam-size") + 1] == "1"
    assert cmd_6[cmd_6.index("--best-of") + 1] == "1"
    assert cmd_6[cmd_6.index("--entropy-thold") + 1] == "2.40"
    assert cmd_6[cmd_6.index("--no-speech-thold") + 1] == "0.60"
    assert cmd_6[cmd_6.index("--max-context") + 1] == "0"
    assert cmd_6[cmd_6.index("--threads") + 1] == "4"

    cmd_4 = build_whisper_tiny_command("/opt/homebrew/bin/whisper-server", Path("/tmp/ggml-tiny.bin"), physical_cores=4)
    assert cmd_4[cmd_4.index("--threads") + 1] == "2"

    cmd_12 = build_whisper_tiny_command("/opt/homebrew/bin/whisper-server", Path("/tmp/ggml-tiny.bin"), physical_cores=12)
    assert cmd_12[cmd_12.index("--threads") + 1] == "4"


def test_whisper_tiny_ref_counting_and_ownership_guard(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    data_dir = tmp_path / "data"
    data_dir.mkdir()
    monkeypatch.setenv("VOICENOTE_DATA_DIR", str(data_dir))
    monkeypatch.setenv("VOICENOTE_PIDS_DIR", str(tmp_path / ".pids"))

    router = HybridModelRouter(llama_url="http://127.0.0.1:1/v1", whisper_url="http://127.0.0.1:1")
    engine = TeleprompterEngine(router)

    started_calls = 0
    stopped_calls = 0

    monkeypatch.setattr(engine, "is_live_stt_running", lambda: started_calls > stopped_calls)

    def _fake_start(*, allow_fallback_when_cloud: bool = False) -> bool:
        nonlocal started_calls
        started_calls += 1
        return True

    def _fake_stop() -> bool:
        nonlocal stopped_calls
        stopped_calls += 1
        return True

    monkeypatch.setattr(engine, "start_live_stt", _fake_start)
    monkeypatch.setattr(engine, "_stop_live_stt_unlocked", _fake_stop)

    assert engine.acquire_whisper_tiny("studio:1") is True
    assert engine.acquire_whisper_tiny("teleprompter:1") is True
    assert engine.active_whisper_tiny_consumers() == {"studio:1", "teleprompter:1"}

    # Stopping Studio or non-forced stop MUST NOT shut down active Teleprompter
    assert engine.release_whisper_tiny("studio:1") is False
    assert engine.stop_whisper_tiny() is False
    assert stopped_calls == 0
    assert engine.active_whisper_tiny_consumers() == {"teleprompter:1"}

    # Releasing last consumer stops :18082 cleanly
    assert engine.release_whisper_tiny("teleprompter:1") is True
    assert stopped_calls == 1
    assert engine.active_whisper_tiny_consumers() == set()

    # Ownership guard refuses to kill an unverified PID
    config.write_owned_pid("whisper_tiny", 999999)
    monkeypatch.setattr(config, "is_pid_alive", lambda pid: pid == 999999)
    monkeypatch.setattr(config, "verify_owned_pid_command", lambda _pid, _svc: False)
    killed: list[int] = []
    monkeypatch.setattr("voicenotetaker.teleprompter.engine.os.kill", lambda pid, _sig: killed.append(pid))

    real_engine = TeleprompterEngine(router)
    real_engine.stop_whisper_tiny(force=True)
    assert killed == []


@pytest.mark.asyncio
async def test_gemini_live_session_multiturn_flush_lang_hint_and_separation(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    events: list[tuple[str, bool]] = []
    errors: list[Exception] = []
    sent_kwargs: list[dict[str, Any]] = []
    connect_calls: list[dict[str, Any]] = []

    turn_1 = [
        SimpleNamespace(
            go_away=None,
            server_content=SimpleNamespace(
                interim_input_transcription=SimpleNamespace(text="今天"),
                input_transcription=None,
                turn_complete=False,
            ),
        ),
        SimpleNamespace(
            go_away=None,
            server_content=SimpleNamespace(
                interim_input_transcription=SimpleNamespace(text="今天测试"),
                input_transcription=None,
                turn_complete=False,
            ),
        ),
        SimpleNamespace(
            go_away=None,
            server_content=SimpleNamespace(
                interim_input_transcription=None,
                input_transcription=SimpleNamespace(text="今天测试麦克风"),
                turn_complete=True,
            ),
        ),
    ]
    turn_2 = [
        SimpleNamespace(
            go_away=None,
            server_content=SimpleNamespace(
                interim_input_transcription=None,
                input_transcription=SimpleNamespace(text="第二段语音"),
                turn_complete=True,
            ),
        ),
    ]
    receive_done = asyncio.Event()

    class _FakeLiveSession:
        def __init__(self) -> None:
            self._turn_idx = 0

        async def send_realtime_input(self, **kwargs: Any) -> None:
            sent_kwargs.append(kwargs)

        async def receive(self):
            if self._turn_idx == 0:
                self._turn_idx += 1
                for msg in turn_1:
                    yield msg
                return
            if self._turn_idx == 1:
                self._turn_idx += 1
                for msg in turn_2:
                    yield msg
                receive_done.set()
                return
            await asyncio.sleep(10)

    class _FakeConnectCtx:
        def __init__(self, should_reject_lang: bool) -> None:
            self.should_reject_lang = should_reject_lang

        async def __aenter__(self) -> _FakeLiveSession:
            if self.should_reject_lang:
                raise RuntimeError("INVALID_ARGUMENT: unknown field language_codes")
            return _FakeLiveSession()

        async def __aexit__(self, *args: object) -> None:
            pass

    class _FakeLiveClient:
        def connect(self, *, model: str, config: types.LiveConnectConfig) -> _FakeConnectCtx:
            lang_codes = (
                config.input_audio_transcription.language_codes
                if config.input_audio_transcription
                else None
            )
            connect_calls.append({"model": model, "language_codes": lang_codes})
            # Reject first attempt with language_codes to test graceful retry without it
            return _FakeConnectCtx(should_reject_lang=bool(lang_codes))

    class _FakeClient:
        def __init__(self, **_kwargs: Any) -> None:
            self.aio = SimpleNamespace(live=_FakeLiveClient())

    monkeypatch.setattr("voicenotetaker.audio.live.genai.Client", _FakeClient)

    async def _on_transcript(text: str, is_final: bool) -> None:
        events.append((text, is_final))

    async def _on_error(exc: Exception) -> None:
        errors.append(exc)

    session = GeminiLiveSession(
        api_key="fake-key-12345678901234567890",
        model="gemini-transcribe-live-1",
        language="zh-Hant",
        on_transcript=_on_transcript,
        on_error=_on_error,
    )
    await session.connect()
    await asyncio.wait_for(receive_done.wait(), timeout=2.0)

    # Sent audio_stream_end on flush
    await session.flush_audio_stream()
    assert any(k.get("audio_stream_end") is True for k in sent_kwargs)

    # Connects cleanly without language_codes (avoids async WS 1007 INVALID_ARGUMENT on gemini-transcribe-live-1)
    assert len(connect_calls) == 1
    assert connect_calls[0]["language_codes"] is None

    # Turn 1 interim (replaced in-place), Turn 1 final, AND Turn 2 final survived turn_complete!
    assert events == [
        ("今天", False),
        ("今天測試", False),
        ("今天測試麥克風", True),
        ("第二段語音", True),
    ]
    assert errors == []

    # Verify legacy 1-arg callback compatibility
    legacy_out: list[str] = []

    async def _legacy_cb(text: str) -> None:
        legacy_out.append(text)

    legacy_session = GeminiLiveSession(
        api_key="fake-key-12345678901234567890",
        model="gemini-transcribe-live-1",
        language="auto",
        on_transcript=_legacy_cb,
    )
    assert legacy_session._cb_accepts_is_final is False
    cfg_auto = legacy_session._build_live_config(include_language_codes=True)
    assert cfg_auto.input_audio_transcription is not None
    assert cfg_auto.input_audio_transcription.language_codes is None

    await session.close()


def test_studio_live_ws_privacy_lock_backpressure_and_flush(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    data_dir = tmp_path / "data"
    data_dir.mkdir()
    monkeypatch.setenv("VOICENOTE_DATA_DIR", str(data_dir))
    monkeypatch.setenv("VOICENOTE_PIDS_DIR", str(tmp_path / ".pids"))
    monkeypatch.setenv("VOICENOTE_LIVE_STT_ENGINE", "whisper-tiny")
    config.save_settings({"ai_mode": "local", "auto_fallback_to_local": True})

    router = HybridModelRouter(llama_url="http://127.0.0.1:1/v1", whisper_url="http://127.0.0.1:1")
    engine = TeleprompterEngine(router)
    wiki_svc = PersonalWikiService(wiki_dir=data_dir / "notes_wiki")
    wiki_svc.ensure_initialized()

    cloud_called = False

    def _forbidden_cloud(**_kwargs: Any) -> Any:
        nonlocal cloud_called
        cloud_called = True
        raise AssertionError("Cloud must NEVER be called in Local Mode!")

    processed_payloads: list[int] = []
    first_started = asyncio.Event()
    release_first = asyncio.Event()

    async def _slow_local_chunk(
        audio_bytes: bytes,
        _lang: str,
        _hint: str,
        **_kwargs: Any,
    ) -> str:
        tag = int.from_bytes(audio_bytes[-2:], "little")
        processed_payloads.append(tag)
        if tag == 1:
            first_started.set()
            await release_first.wait()
        return f"Chunk {tag} spoken"

    monkeypatch.setattr(engine, "create_cloud_live_session", _forbidden_cloud)
    monkeypatch.setattr(engine, "transcribe_local_chunk", _slow_local_chunk)
    monkeypatch.setattr(engine, "acquire_live_stt", lambda _cid, **_kw: True)
    monkeypatch.setattr(engine, "release_live_stt", lambda _cid: False)
    monkeypatch.setattr(engine, "is_live_stt_running", lambda: True)

    app = create_app(router=router, wiki_service=wiki_svc, teleprompter_engine=engine)

    def _tagged_wav(tag: int) -> bytes:
        return _make_wav_16k(100)[:-2] + tag.to_bytes(2, "little")

    with TestClient(app) as client:
        health = client.get("/api/health").json()
        assert health["studio_live_ws"] is True

        with client.websocket_connect("/ws/studio/live-transcribe") as ws:
            # Privacy lock: requesting gemini while ai_mode=='local' emits error and stays strictly local!
            ws.send_json({"type": "init", "language": "en", "provider_override": "gemini"})
            err_msg, _ = _recv_until_type(ws, "error")
            assert err_msg["code"] == "privacy_lock"
            status_msg, _ = _recv_until_type(ws, "status")
            assert status_msg["engine"] == "local-whisper-tiny"
            assert status_msg["state"] == "ready"

            # Rapid burst: chunk 1 blocks worker; chunks 2,3,4,5 fill maxsize=3 queue -> oldest (2) dropped!
            ws.send_bytes(_tagged_wav(1))
            import time

            deadline = time.monotonic() + 1.0
            while not processed_payloads and time.monotonic() < deadline:
                time.sleep(0.01)

            for tag in (2, 3, 4, 5):
                ws.send_bytes(_tagged_wav(tag))

            # Unblock worker and flush
            release_first.set()
            ws.send_json({"type": "flush"})
            flushed, seen = _recv_until_type(ws, "flushed", max_frames=20)
            assert flushed["type"] == "flushed"
            transcripts = [m for m in seen if m.get("type") == "transcript"]
            assert any("Chunk 5 spoken" in m["text"] for m in transcripts)
            assert 2 not in processed_payloads
            assert processed_payloads[-1] == 5
            ws.send_json({"type": "stop"})

    assert cloud_called is False


def test_studio_live_ws_one_way_cloud_fallback_latch(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    data_dir = tmp_path / "data"
    data_dir.mkdir()
    monkeypatch.setenv("VOICENOTE_DATA_DIR", str(data_dir))
    monkeypatch.setenv("VOICENOTE_PIDS_DIR", str(tmp_path / ".pids"))
    monkeypatch.setenv("VOICENOTE_LIVE_STT_ENGINE", "whisper-tiny")
    monkeypatch.setenv("GEMINI_API_KEY", "test-fake-gemini-key-1234567890")
    config.save_settings({"ai_mode": "cloud", "auto_fallback_to_local": True})

    router = HybridModelRouter(llama_url="http://127.0.0.1:1/v1", whisper_url="http://127.0.0.1:1")
    engine = TeleprompterEngine(router)
    wiki_svc = PersonalWikiService(wiki_dir=data_dir / "notes_wiki")
    wiki_svc.ensure_initialized()

    cloud_attempts = 0
    local_attempts = 0

    class _FailingLiveSession:
        failed = False
        last_error = None

        async def connect(self) -> None:
            raise RuntimeError("429 quota exceeded")

        async def close(self) -> None:
            pass

    def _fake_create_cloud(**_kwargs: Any) -> Any:
        nonlocal cloud_attempts
        cloud_attempts += 1
        return _FailingLiveSession()

    async def _fake_local(
        _audio: bytes, _lang: str, _hint: str, **_kwargs: Any
    ) -> str:
        nonlocal local_attempts
        local_attempts += 1
        return f"Local line {local_attempts}"

    monkeypatch.setattr(engine, "create_cloud_live_session", _fake_create_cloud)
    monkeypatch.setattr(engine, "transcribe_local_chunk", _fake_local)
    monkeypatch.setattr(engine, "acquire_live_stt", lambda _cid, **_kw: True)
    monkeypatch.setattr(engine, "release_live_stt", lambda _cid: False)

    app = create_app(router=router, wiki_service=wiki_svc, teleprompter_engine=engine)
    wav = _make_wav_16k(400)

    with TestClient(app) as client:
        with client.websocket_connect("/ws/studio/live-transcribe") as ws:
            ws.send_json({"type": "init", "language": "en"})
            notice, _ = _recv_until_type(ws, "notice")
            assert notice["code"] == "cloud_fallback_local"
            status, _ = _recv_until_type(ws, "status")
            assert status["engine"] == "local-whisper-tiny"

            ws.send_bytes(wav)
            t1, _ = _recv_until_type(ws, "transcript")
            assert t1["engine"] == "local-whisper-tiny"
            assert t1["is_final"] is True

            ws.send_bytes(wav)
            t2, _ = _recv_until_type(ws, "transcript")
            assert t2["engine"] == "local-whisper-tiny"
            assert t2["segment_id"] != t1["segment_id"]
            ws.send_json({"type": "stop"})

    assert cloud_attempts == 1
    assert local_attempts == 2


@pytest.mark.asyncio
async def test_dual_path_refine_live_preview_high_accuracy_and_clip_patch(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    data_dir = tmp_path / "data"
    data_dir.mkdir()
    monkeypatch.setenv("VOICENOTE_DATA_DIR", str(data_dir))
    monkeypatch.setenv("VOICENOTE_PIDS_DIR", str(tmp_path / ".pids"))

    router = HybridModelRouter(llama_url="http://127.0.0.1:1/v1", whisper_url="http://127.0.0.1:1")
    wiki_svc = PersonalWikiService(wiki_dir=data_dir / "notes_wiki")
    wiki_svc.ensure_initialized()
    polishing = PolishingWorkflowService(
        router,
        wiki_svc,
        db_path=data_dir / "sessions.db",
        cleanup_model=_StubLlm(reply="Cleaned combined draft."),
        structure_model=_StubLlm(reply="## Hook\n\nStructured."),
    )

    transcribed_paths: list[str] = []

    async def _fake_transcribe(audio_path: Path, _lang: str, _router: HybridModelRouter) -> str:
        transcribed_paths.append(audio_path.name)
        return "Batch STT transcript for missing clip"

    monkeypatch.setattr("voicenotetaker.agents.polishing_workflow.transcribe_audio_file", _fake_transcribe)

    app = create_app(router=router, wiki_service=wiki_svc, polishing_service=polishing)
    wav = _make_wav_16k(1600)

    with TestClient(app) as client:
        draft_id = client.post("/api/drafts", json={"speaking_language": "en", "title": "Dual Path"}).json()["draft_id"]

        # Upload clip 1 with live_transcript, clip 2 without
        up1 = client.post(
            f"/api/drafts/{draft_id}/clips",
            data={"live_transcript": "First clip live preview text."},
            files={"file": ("clip1.wav", wav, "audio/wav")},
        )
        assert up1.status_code == 200
        clip1_id = up1.json()["clips"][0]["clip_id"]
        assert up1.json()["clips"][0]["live_transcript"] == "First clip live preview text."

        up2 = client.post(
            f"/api/drafts/{draft_id}/clips",
            files={"file": ("clip2.wav", wav, "audio/wav")},
        )
        assert up2.status_code == 200
        clip2_id = up2.json()["clips"][1]["clip_id"]
        assert up2.json()["clips"][1]["live_transcript"] == ""

        # Edit clip 1 live_transcript via PATCH
        patch_resp = client.patch(
            f"/api/drafts/{draft_id}/clips/{clip1_id}",
            json={"live_transcript": "Edited first clip preview."},
        )
        assert patch_resp.status_code == 200
        assert patch_resp.json()["clips"][0]["live_transcript"] == "Edited first clip preview."

        # Invalid transcription_source rejected cleanly
        bad_refine = client.post(
            f"/api/drafts/{draft_id}/refine",
            json={"transcription_source": "invalid_mode"},
        )
        assert bad_refine.status_code == 400

        # Mixed live_preview refine: skips STT for clip 1, runs batch STT ONLY for clip 2
        mixed = client.post(
            f"/api/drafts/{draft_id}/refine",
            json={"transcription_source": "live_preview"},
        )
        assert mixed.status_code == 200
        mixed_draft = mixed.json()
        assert len(transcribed_paths) == 1
        assert "Edited first clip preview." in mixed_draft["stage1_raw_transcript"]
        assert "Batch STT transcript for missing clip" in mixed_draft["stage1_raw_transcript"]

        # Patch clip 2 so both clips have live transcripts -> live_preview skips ALL batch STT
        transcribed_paths.clear()
        client.patch(
            f"/api/drafts/{draft_id}/clips/{clip2_id}",
            json={"live_transcript": "Second clip live preview."},
        )
        all_live_id = client.post("/api/drafts", json={"speaking_language": "en", "title": "All Live"}).json()["draft_id"]
        client.post(
            f"/api/drafts/{all_live_id}/clips",
            data={"live_transcript": "All live clip one."},
            files={"file": ("a.wav", wav, "audio/wav")},
        )
        all_live_resp = client.post(
            f"/api/drafts/{all_live_id}/refine",
            json={"transcription_source": "live_preview"},
        )
        assert all_live_resp.status_code == 200
        assert transcribed_paths == []
        assert all_live_resp.json()["stage1_raw_transcript"] == "All live clip one."

        # high_accuracy always invokes batch STT even when live_transcript exists
        hi_resp = client.post(
            f"/api/drafts/{all_live_id}/refine",
            json={"transcription_source": "high_accuracy"},
        )
        assert hi_resp.status_code == 200
        assert len(transcribed_paths) == 1
