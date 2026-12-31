"""Offline tests for SenseVoice-Small (INT8) live STT migration, archive safety, and worker."""

from __future__ import annotations

import io
import struct
import tarfile
import threading
import wave
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient

from voicenotetaker import config
from voicenotetaker.audio.live import clean_sensevoice_output
from voicenotetaker.audio.sensevoice_worker import create_worker_server, decode_wav_to_float_samples
from voicenotetaker.main import create_app
from voicenotetaker.models.downloader import safe_extract_tar_bz2
from voicenotetaker.models.router import HybridModelRouter
from voicenotetaker.teleprompter.engine import (
    ENGINE_SENSEVOICE,
    ENGINE_WHISPER_TINY,
    TeleprompterEngine,
    resolve_local_live_engine,
)
from voicenotetaker.wiki.service import PersonalWikiService


def _make_wav_16k(samples_i16: list[int]) -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(16000)
        wf.writeframes(struct.pack(f"<{len(samples_i16)}h", *samples_i16))
    return buf.getvalue()


def _make_tar_bz2(path: Path, entries: list[tuple[str, bytes, str]]) -> Path:
    """Creates a .tar.bz2 archive with entries of (name, data, kind='file'|'symlink'|'hardlink')."""
    with tarfile.open(path, mode="w:bz2") as tf:
        for name, data, kind in entries:
            info = tarfile.TarInfo(name=name)
            if kind == "symlink":
                info.type = tarfile.SYMTYPE
                info.linkname = "/etc/passwd"
                tf.addfile(info)
            elif kind == "hardlink":
                info.type = tarfile.LNKTYPE
                info.linkname = "model.int8.onnx"
                tf.addfile(info)
            else:
                info.size = len(data)
                tf.addfile(info, io.BytesIO(data))
    return path


def _recv_until_type(ws: Any, target_type: str, *, max_frames: int = 10) -> dict[str, Any]:
    seen: list[dict[str, Any]] = []
    for _ in range(max_frames):
        msg = ws.receive_json()
        seen.append(msg)
        if msg.get("type") == target_type:
            return msg
    raise AssertionError(f"Did not receive '{target_type}' in {seen}")


def test_clean_sensevoice_output_tags_cjk_spacing_opencc_and_filters() -> None:
    # Strip SenseVoice metadata tags & collapse stray spaces between Japanese/CJK chars
    raw_ja = "<|ja|><|NEUTRAL|><|Speech|><|withitn|> 今日 は マイク の テスト です。"
    assert clean_sensevoice_output(raw_ja, "ja") == "今日はマイクのテストです。"

    # Mixed Japanese + English keeps natural spacing around Latin words
    raw_mix = "<|ja|><|NEUTRAL|><|Speech|><|withitn|>ADK の ワークフロー を 確認 します。"
    assert clean_sensevoice_output(raw_mix, "ja") == "ADK のワークフローを確認します。"

    # Real 2024-07-17 multilingual SenseVoice Japanese outputs with inter-morpheme spacing
    assert (
        clean_sensevoice_output(
            "<|ja|> 特に 日本 語 の 認識 制度 と 反応 速度 を 確認 し ます。", "ja"
        )
        == "特に日本語の認識制度と反応速度を確認します。"
    )
    assert (
        clean_sensevoice_output(
            "<|ja|> 新しいモデル は とても 高速 に動作し、メモリ使用量も少ないです。", "ja"
        )
        == "新しいモデルはとても高速に動作し、メモリ使用量も少ないです。"
    )

    # Pure English preserves word spaces
    raw_en = "<|en|><|HAPPY|><|Speech|><|withitn|>Hello world from SenseVoice."
    assert clean_sensevoice_output(raw_en, "en") == "Hello world from SenseVoice."

    # OpenCC script normalization for Traditional / Simplified Chinese
    raw_hant = "<|zh|><|NEUTRAL|><|Speech|><|withitn|>今天 测试 语音 笔记 工作流"
    assert clean_sensevoice_output(raw_hant, "zh-Hant") == "今天測試語音筆記工作流"
    raw_hans = "<|zh|><|NEUTRAL|><|Speech|><|withitn|>今天 測試 語音 筆記 工作流"
    assert clean_sensevoice_output(raw_hans, "zh-Hans") == "今天测试语音笔记工作流"

    # Empty, tag-only, punctuation-only, and boilerplate dropped cleanly
    for empty_case in (
        "",
        "   ",
        "<|ja|><|NEUTRAL|><|BGM|><|woitn|>",
        "<|en|><|Speech|> ... , ! ?",
        "<|ja|><|Speech|> ご視聴ありがとうございました。",
    ):
        assert clean_sensevoice_output(empty_case, "ja") == "", f"Expected empty for {empty_case!r}"


def test_safe_extract_tar_bz2_security_and_atomic_success(tmp_path: Path) -> None:
    dest = tmp_path / "models" / "sensevoice-small-int8"

    # 1. Rejects parent traversal (../)
    traversal = _make_tar_bz2(
        tmp_path / "traversal.tar.bz2",
        [("../evil.txt", b"boom", "file")],
    )
    with pytest.raises(ValueError, match="traversal"):
        safe_extract_tar_bz2(traversal, dest, ("model.int8.onnx", "tokens.txt"))
    assert not dest.exists()

    # 2. Rejects absolute path
    absolute = _make_tar_bz2(
        tmp_path / "absolute.tar.bz2",
        [("/tmp/evil.txt", b"boom", "file")],
    )
    with pytest.raises(ValueError, match="absolute"):
        safe_extract_tar_bz2(absolute, dest, ("model.int8.onnx", "tokens.txt"))
    assert not dest.exists()

    # 3. Rejects symlinks
    symlink = _make_tar_bz2(
        tmp_path / "symlink.tar.bz2",
        [("pkg/model.int8.onnx", b"", "symlink")],
    )
    with pytest.raises(ValueError, match="link"):
        safe_extract_tar_bz2(symlink, dest, ("model.int8.onnx", "tokens.txt"))
    assert not dest.exists()

    # 4. Rejects hardlinks
    hardlink = _make_tar_bz2(
        tmp_path / "hardlink.tar.bz2",
        [
            ("pkg/model.int8.onnx", b"onnx-bytes", "file"),
            ("pkg/tokens.txt", b"", "hardlink"),
        ],
    )
    with pytest.raises(ValueError, match="link"):
        safe_extract_tar_bz2(hardlink, dest, ("model.int8.onnx", "tokens.txt"))
    assert not dest.exists()

    # 5. Clean archive extracts flat required files atomically
    clean = _make_tar_bz2(
        tmp_path / "clean.tar.bz2",
        [
            ("sherpa-onnx-sense-voice/model.int8.onnx", b"fake-onnx-data", "file"),
            ("sherpa-onnx-sense-voice/tokens.txt", b"a 0\nb 1\n", "file"),
            ("sherpa-onnx-sense-voice/README.md", b"ignored", "file"),
        ],
    )
    extracted = safe_extract_tar_bz2(clean, dest, ("model.int8.onnx", "tokens.txt"))
    assert [p.name for p in extracted] == ["model.int8.onnx", "tokens.txt"]
    assert (dest / "model.int8.onnx").read_bytes() == b"fake-onnx-data"
    assert (dest / "tokens.txt").read_bytes() == b"a 0\nb 1\n"
    assert not (dest / "README.md").exists()


def test_engine_selection_fallback_and_env_override(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    models_dir = tmp_path / "models"
    models_dir.mkdir()
    monkeypatch.setenv("VOICENOTE_MODELS_DIR", str(models_dir))
    monkeypatch.delenv("VOICENOTE_LIVE_STT_ENGINE", raising=False)

    # Not installed -> falls back to whisper-tiny
    assert resolve_local_live_engine() == ENGINE_WHISPER_TINY

    # Installed -> selects SenseVoice-Small (INT8)
    sv_dir = models_dir / config.SENSEVOICE_MODEL_DIR_NAME
    sv_dir.mkdir()
    (sv_dir / "model.int8.onnx").write_bytes(b"onnx")
    (sv_dir / "tokens.txt").write_bytes(b"tok 0\n")
    assert config.is_sensevoice_installed() is True
    assert resolve_local_live_engine() == ENGINE_SENSEVOICE

    # Instant rollback via env var -> whisper-tiny
    monkeypatch.setenv("VOICENOTE_LIVE_STT_ENGINE", "whisper-tiny")
    assert resolve_local_live_engine() == ENGINE_WHISPER_TINY

    # Automatic startup fallback when SenseVoice fails to start
    monkeypatch.delenv("VOICENOTE_LIVE_STT_ENGINE", raising=False)
    monkeypatch.setenv("VOICENOTE_DATA_DIR", str(tmp_path / "data"))
    router = HybridModelRouter(llama_url="http://127.0.0.1:1/v1", whisper_url="http://127.0.0.1:1")
    engine = TeleprompterEngine(router)
    monkeypatch.setattr(engine, "is_live_stt_running", lambda: False)
    monkeypatch.setattr(engine, "_start_sensevoice_unlocked", lambda: False)
    monkeypatch.setattr(engine, "_start_whisper_tiny_unlocked", lambda: True)
    assert engine.start_live_stt(allow_fallback_when_cloud=True) is True
    assert engine.active_local_engine == ENGINE_WHISPER_TINY


def test_verify_owned_pid_command_accepts_sensevoice_and_whisper_only(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(config, "is_pid_alive", lambda _pid: True)

    monkeypatch.setattr(
        config,
        "_read_pid_command",
        lambda _pid: "/app/.venv/bin/python -m voicenotetaker.audio.sensevoice_worker --port 18082",
    )
    assert config.verify_owned_pid_command(1234, "live_stt") is True
    assert config.verify_owned_pid_command(1234, "whisper_tiny") is True

    monkeypatch.setattr(
        config,
        "_read_pid_command",
        lambda _pid: "/opt/homebrew/bin/whisper-server --port 18082",
    )
    assert config.verify_owned_pid_command(1234, "live_stt") is True
    assert config.verify_owned_pid_command(1234, "whisper_tiny") is True

    monkeypatch.setattr(
        config,
        "_read_pid_command",
        lambda _pid: "/usr/bin/python3 unrelated_app.py",
    )
    assert config.verify_owned_pid_command(1234, "live_stt") is False
    assert config.verify_owned_pid_command(1234, "whisper_tiny") is False


def test_shared_ref_counting_across_studio_and_teleprompter(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("VOICENOTE_DATA_DIR", str(tmp_path / "data"))
    monkeypatch.setenv("VOICENOTE_PIDS_DIR", str(tmp_path / ".pids"))
    router = HybridModelRouter(llama_url="http://127.0.0.1:1/v1", whisper_url="http://127.0.0.1:1")
    engine = TeleprompterEngine(router)

    running = {"flag": False}
    stops = {"count": 0}

    monkeypatch.setattr(engine, "is_live_stt_running", lambda: running["flag"])

    def _start(*, allow_fallback_when_cloud: bool = False) -> bool:
        running["flag"] = True
        engine.active_local_engine = ENGINE_SENSEVOICE
        return True

    def _stop() -> bool:
        running["flag"] = False
        stops["count"] += 1
        return True

    monkeypatch.setattr(engine, "start_live_stt", _start)
    monkeypatch.setattr(engine, "_stop_live_stt_unlocked", _stop)

    assert engine.acquire_live_stt("studio:abc") is True
    assert engine.acquire_live_stt("teleprompter:xyz") is True
    assert engine.active_live_stt_consumers() == {"studio:abc", "teleprompter:xyz"}

    assert engine.release_live_stt("studio:abc") is False
    assert stops["count"] == 0
    assert running["flag"] is True

    assert engine.release_live_stt("teleprompter:xyz") is True
    assert stops["count"] == 1
    assert running["flag"] is False


def test_cloud_fallback_latch_reports_sensevoice_and_stays_local(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    data_dir = tmp_path / "data"
    data_dir.mkdir()
    monkeypatch.setenv("VOICENOTE_DATA_DIR", str(data_dir))
    monkeypatch.setenv("VOICENOTE_PIDS_DIR", str(tmp_path / ".pids"))
    monkeypatch.setenv("GEMINI_API_KEY", "test-fake-gemini-key-1234567890")
    monkeypatch.delenv("VOICENOTE_LIVE_STT_ENGINE", raising=False)
    config.save_settings({"ai_mode": "cloud", "auto_fallback_to_local": True})

    router = HybridModelRouter(llama_url="http://127.0.0.1:1/v1", whisper_url="http://127.0.0.1:1")
    engine = TeleprompterEngine(router)
    engine.active_local_engine = ENGINE_SENSEVOICE
    wiki_svc = PersonalWikiService(wiki_dir=data_dir / "notes_wiki")
    wiki_svc.ensure_initialized()

    cloud_calls = 0

    class _FailCloud:
        async def connect(self) -> None:
            raise RuntimeError("503 unavailable")

        async def close(self) -> None:
            pass

    def _create_cloud(**_kwargs: Any) -> Any:
        nonlocal cloud_calls
        cloud_calls += 1
        return _FailCloud()

    async def _local_chunk(_audio: bytes, _lang: str, _hint: str, **_kwargs: Any) -> str:
        return "こんにちは世界"

    def _acquire(_cid: str, **_kw: Any) -> bool:
        engine.active_local_engine = ENGINE_SENSEVOICE
        return True

    monkeypatch.setattr(engine, "create_cloud_live_session", _create_cloud)
    monkeypatch.setattr(engine, "transcribe_local_chunk", _local_chunk)
    monkeypatch.setattr(engine, "acquire_live_stt", _acquire)
    monkeypatch.setattr(engine, "release_live_stt", lambda _cid: False)

    app = create_app(router=router, wiki_service=wiki_svc, teleprompter_engine=engine)
    wav = _make_wav_16k([1000, -1000] * 400)

    with TestClient(app) as client:
        health = client.get("/api/health").json()
        assert "engine" in health["teleprompter_whisper"]
        assert "available_local_engine" in health["teleprompter_whisper"]

        with client.websocket_connect("/ws/studio/live-transcribe") as ws:
            ws.send_json({"type": "init", "language": "ja"})
            notice = _recv_until_type(ws, "notice")
            assert notice["code"] == "cloud_fallback_local"
            assert notice["engine"] == ENGINE_SENSEVOICE
            assert "SenseVoice-Small" in notice["message"]

            status = _recv_until_type(ws, "status")
            assert status["engine"] == ENGINE_SENSEVOICE
            assert status["state"] == "ready"

            ws.send_bytes(wav)
            t1 = _recv_until_type(ws, "transcript")
            assert t1["engine"] == ENGINE_SENSEVOICE
            assert t1["text"] == "こんにちは世界"
            ws.send_json({"type": "stop"})

    assert cloud_calls == 1


def test_sensevoice_worker_wav_decoder_and_mocked_endpoints() -> None:
    # Digital silence detected cleanly
    silent_wav = _make_wav_16k([0] * 160)
    samples_zero, is_zero = decode_wav_to_float_samples(silent_wav)
    assert len(samples_zero) == 160
    assert is_zero is True

    # Non-zero PCM normalized by 1/32768
    loud_wav = _make_wav_16k([16384, -32768, 0, 8192])
    samples, is_zero_loud = decode_wav_to_float_samples(loud_wav)
    assert is_zero_loud is False
    assert list(samples) == pytest.approx([0.5, -1.0, 0.0, 0.25], abs=1e-6)

    # Mocked recognizer endpoint verification
    decoded_calls: list[tuple[int, int]] = []

    class _FakeStream:
        def __init__(self) -> None:
            self.result = SimpleNamespace(text="<|ja|><|NEUTRAL|><|Speech|><|withitn|>テスト")

        def accept_waveform(self, sr: int, data: Any) -> None:
            decoded_calls.append((sr, len(data)))

    class _FakeRecognizer:
        def create_stream(self) -> _FakeStream:
            return _FakeStream()

        def decode_stream(self, _stream: _FakeStream) -> None:
            pass

    server = create_worker_server(_FakeRecognizer(), host="127.0.0.1", port=0)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        base_url = f"http://127.0.0.1:{port}"
        with httpx.Client(timeout=5.0) as client:
            h = client.get(f"{base_url}/")
            assert h.status_code == 200
            assert h.json() == {
                "status": "ok",
                "engine": "local-sensevoice",
                "model": "sensevoice-small-int8",
                "language": "auto",
            }

            # Pure silence skips recognizer decode and returns empty text
            r_silent = client.post(
                f"{base_url}/v1/audio/transcriptions",
                data={"language": "ja"},
                files={"file": ("silence.wav", silent_wav, "audio/wav")},
            )
            assert r_silent.status_code == 200
            assert r_silent.json()["text"] == ""
            assert decoded_calls == []

            # Non-zero audio calls recognizer and reports latency_ms
            r_loud = client.post(
                f"{base_url}/v1/audio/transcriptions",
                data={"language": "ja"},
                files={"file": ("clip.wav", loud_wav, "audio/wav")},
            )
            assert r_loud.status_code == 200
            body = r_loud.json()
            assert body["engine"] == "local-sensevoice"
            assert "テスト" in body["text"]
            assert isinstance(body["latency_ms"], (int, float))
            assert decoded_calls == [(16000, 4)]
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=2.0)
