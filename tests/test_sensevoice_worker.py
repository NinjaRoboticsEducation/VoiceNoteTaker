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
