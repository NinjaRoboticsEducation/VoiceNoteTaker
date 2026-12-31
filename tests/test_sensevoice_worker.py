"""Tests for zero-bloat stdlib SenseVoice worker subprocess isolation & HTTP contract."""

from __future__ import annotations

import io
import struct
import subprocess
import sys
import threading
import wave
from types import SimpleNamespace
from typing import Any

import httpx
import pytest

from voicenotetaker.audio.sensevoice_worker import (
    create_worker_server,
    parse_multipart_file,
    resolve_sensevoice_language,
)


def _make_wav(samples_i16: list[int]) -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(16000)
        wf.writeframes(struct.pack(f"<{len(samples_i16)}h", *samples_i16))
    return buf.getvalue()


def test_sensevoice_worker_zero_heavy_framework_imports() -> None:
    """Guarantees cold startup never imports FastAPI, Uvicorn, Pydantic, multipart, or live.py."""
    script = (
        "import sys; "
        "import voicenotetaker.audio.sensevoice_worker; "
        "forbidden = ('fastapi', 'uvicorn', 'starlette', 'multipart', 'voicenotetaker.audio.live'); "
        "loaded = [m for m in forbidden if m in sys.modules]; "
        "assert not loaded, f'Forbidden imports loaded: {loaded}'"
    )
    proc = subprocess.run(
        [sys.executable, "-c", script],
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc.returncode == 0, f"stderr: {proc.stderr}"


def test_sensevoice_worker_rejects_non_loopback_host() -> None:
    class _DummyRecognizer:
        pass

    with pytest.raises(ValueError, match="non-loopback"):
        create_worker_server(_DummyRecognizer(), host="0.0.0.0", port=0)


def test_sensevoice_worker_multipart_and_http_contract() -> None:
    wav_bytes = _make_wav([1000, -1000, 2000, -2000])
    boundary = "----VNTTestBoundary"
    mp_body = (
        f"--{boundary}\r\n"
        'Content-Disposition: form-data; name="language"\r\n\r\n'
        "ja\r\n"
        f"--{boundary}\r\n"
        'Content-Disposition: form-data; name="file"; filename="chunk.wav"\r\n'
        "Content-Type: audio/wav\r\n\r\n"
    ).encode("latin-1") + wav_bytes + f"\r\n--{boundary}--\r\n".encode("latin-1")

    extracted_wav, lang = parse_multipart_file(f"multipart/form-data; boundary={boundary}", mp_body)
    assert extracted_wav == wav_bytes
    assert lang == "ja"

    class _FakeStream:
        def __init__(self) -> None:
            self.result = SimpleNamespace(text="<|en|>hello teleprompter")

        def accept_waveform(self, _sr: int, _data: Any) -> None:
            pass

    class _FakeRecognizer:
        def create_stream(self) -> _FakeStream:
            return _FakeStream()

        def decode_stream(self, _stream: _FakeStream) -> None:
            pass

    server = create_worker_server(_FakeRecognizer(), host="127.0.0.1", port=0)
    port = server.server_address[1]
    t = threading.Thread(target=server.serve_forever, daemon=True)
    t.start()
    try:
        base = f"http://127.0.0.1:{port}"
        with httpx.Client(timeout=5.0) as client:
            assert client.get(f"{base}/").status_code == 200
            assert client.get(f"{base}/unknown").status_code == 404
            r = client.post(
                f"{base}/v1/audio/transcriptions",
                data={"language": "en"},
                files={"file": ("chunk.wav", wav_bytes, "audio/wav")},
            )
            assert r.status_code == 200
            payload = r.json()
            assert payload["engine"] == "local-sensevoice"
            assert "hello teleprompter" in payload["text"]
            assert isinstance(payload["latency_ms"], (int, float))
    finally:
        server.shutdown()
        server.server_close()
        t.join(timeout=2.0)


def test_sensevoice_worker_language_pinning_and_single_model_hotswap() -> None:
    assert resolve_sensevoice_language("en") == "en"
    assert resolve_sensevoice_language("ja") == "ja"
    assert resolve_sensevoice_language("zh-Hant") == "zh"
    assert resolve_sensevoice_language("zh-Hans") == "zh"
    assert resolve_sensevoice_language("zh") == "zh"
    assert resolve_sensevoice_language("auto") == "auto"
    assert resolve_sensevoice_language("") == "auto"

    wav_bytes = _make_wav([1000, -1000, 2000, -2000])
    loaded_langs: list[str] = []

    class _LangFakeStream:
        def __init__(self, lang: str) -> None:
            self.result = SimpleNamespace(text=f"<|{lang}|>decoded-{lang}")

        def accept_waveform(self, _sr: int, _data: Any) -> None:
            pass

    class _LangFakeRecognizer:
        def __init__(self, lang: str) -> None:
            self.lang = lang

        def create_stream(self) -> _LangFakeStream:
            return _LangFakeStream(self.lang)

        def decode_stream(self, _stream: _LangFakeStream) -> None:
            pass

    def _factory(lang: str) -> _LangFakeRecognizer:
        loaded_langs.append(lang)
        return _LangFakeRecognizer(lang)

    server = create_worker_server(
        _LangFakeRecognizer("auto"),
        host="127.0.0.1",
        port=0,
        initial_language="auto",
        recognizer_factory=_factory,
    )
    port = server.server_address[1]
    t = threading.Thread(target=server.serve_forever, daemon=True)
    t.start()
    try:
        base = f"http://127.0.0.1:{port}"
        with httpx.Client(timeout=5.0) as client:
            # First English request swaps auto -> en
            r1 = client.post(
                f"{base}/v1/audio/transcriptions",
                data={"language": "en"},
                files={"file": ("chunk.wav", wav_bytes, "audio/wav")},
            )
            assert r1.status_code == 200
            assert r1.json()["language"] == "en"
            assert "decoded-en" in r1.json()["text"]
            assert loaded_langs == ["en"]

            # Repeated English request reuses the single active recognizer
            r2 = client.post(
                f"{base}/v1/audio/transcriptions",
                data={"language": "en"},
                files={"file": ("chunk.wav", wav_bytes, "audio/wav")},
            )
            assert r2.status_code == 200
            assert loaded_langs == ["en"]

            # zh-Hant maps to "zh" and hot-swaps the single recognizer
            r3 = client.post(
                f"{base}/v1/audio/transcriptions",
                data={"language": "zh-Hant"},
                files={"file": ("chunk.wav", wav_bytes, "audio/wav")},
            )
            assert r3.status_code == 200
            assert r3.json()["language"] == "zh"
            assert "decoded-zh" in r3.json()["text"]
            assert loaded_langs == ["en", "zh"]

            # zh-Hans also maps to "zh" (no redundant reload!)
            r4 = client.post(
                f"{base}/v1/audio/transcriptions",
                data={"language": "zh-Hans"},
                files={"file": ("chunk.wav", wav_bytes, "audio/wav")},
            )
            assert r4.status_code == 200
            assert r4.json()["language"] == "zh"
            assert loaded_langs == ["en", "zh"]

            # Health reports current active pinned language
            assert client.get(f"{base}/health").json()["language"] == "zh"
    finally:
        server.shutdown()
        server.server_close()
        t.join(timeout=2.0)
