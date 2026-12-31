"""Zero-bloat stdlib loopback-only SenseVoice-Small (INT8) HTTP worker on :18082."""

from __future__ import annotations

import argparse
import array
import gc
import json
import logging
import re
import sys
import threading
import time
from collections.abc import Callable
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

logger = logging.getLogger("voicenotetaker.audio.sensevoice_worker")

ENGINE_NAME = "local-sensevoice"
MODEL_NAME = "sensevoice-small-int8"
TARGET_SAMPLE_RATE = 16000
MAX_REQUEST_BYTES = 32 * 1024 * 1024  # 32 MiB safety cap

_BOUNDARY_RE = re.compile(r'boundary=(?:"([^"]+)"|([^\s;]+))', re.IGNORECASE)
_NAME_RE = re.compile(r'name="([^"]+)"', re.IGNORECASE)


def resolve_sensevoice_language(language: str | None) -> str:
    """Maps VoiceNoteTaker language codes to SenseVoice language codes (en, ja, zh, auto)."""
    norm = (language or "").strip().lower()
    if norm == "en" or norm.startswith("en-"):
        return "en"
    if norm == "ja" or norm.startswith("ja-"):
        return "ja"
    if norm in {"zh", "zh-hant", "zh-hans"} or norm.startswith("zh-"):
        return "zh"
    return "auto"


def extract_pcm_16k_stdlib(wav_bytes: bytes) -> bytes:
    """Extracts raw 16 kHz PCM samples from RIFF/WAVE bytes using pure stdlib."""
    if len(wav_bytes) < 44 or wav_bytes[:4] != b"RIFF" or wav_bytes[8:12] != b"WAVE":
        return b""
    pos = 12
    total = len(wav_bytes)
    while pos + 8 <= total:
        chunk_id = wav_bytes[pos : pos + 4]
        chunk_size = int.from_bytes(wav_bytes[pos + 4 : pos + 8], "little", signed=False)
        data_start = pos + 8
        data_end = data_start + chunk_size
        if chunk_id == b"data":
            return wav_bytes[data_start : min(data_end, total)]
        # RIFF chunks are word-aligned (padded to even byte boundary)
        pos = data_end + (chunk_size & 1)
    return b""


def decode_wav_to_float_samples(wav_bytes: bytes) -> tuple[array.array[float], bool]:
    """Decodes 16 kHz mono 16-bit PCM WAV bytes into normalized float32 samples without numpy.

    Returns ``(samples, is_all_zero)``.
    """
    pcm_bytes = extract_pcm_16k_stdlib(wav_bytes)
    usable_len = (len(pcm_bytes) // 2) * 2
    if usable_len == 0:
        return array.array("f"), True

    pcm_i16 = array.array("h")
    pcm_i16.frombytes(pcm_bytes[:usable_len])
    if sys.byteorder == "big":
        pcm_i16.byteswap()

    if not any(pcm_i16):
        return array.array("f", [0.0]) * len(pcm_i16), True

    inv = 1.0 / 32768.0
    samples = array.array("f", (sample * inv for sample in pcm_i16))
    return samples, False


def parse_multipart_file(content_type: str, body: bytes) -> tuple[bytes, str]:
    """Minimal stdlib multipart/form-data parser extracting ``file`` bytes and ``language``."""
    lower_ct = (content_type or "").lower()
    if "multipart/form-data" not in lower_ct:
        return body, "auto"

    match = _BOUNDARY_RE.search(content_type)
    if not match:
        return b"", "auto"
    boundary = (match.group(1) or match.group(2) or "").encode("latin-1", errors="ignore")
    if not boundary:
        return b"", "auto"

    delimiter = b"--" + boundary
    file_bytes = b""
    language = "auto"

    for raw_part in body.split(delimiter):
        part = raw_part.lstrip(b"\r\n")
        if not part or part.startswith(b"--"):
            continue
        sep_idx = part.find(b"\r\n\r\n")
        header_len = 4
        if sep_idx < 0:
            sep_idx = part.find(b"\n\n")
            header_len = 2
        if sep_idx < 0:
            continue
        header_text = part[:sep_idx].decode("latin-1", errors="replace")
        payload = part[sep_idx + header_len :]
        if payload.endswith(b"\r\n"):
            payload = payload[:-2]
        elif payload.endswith(b"\n"):
            payload = payload[:-1]

        name_match = _NAME_RE.search(header_text)
        field_name = name_match.group(1) if name_match else ""
        if field_name == "file":
            file_bytes = payload
        elif field_name == "language":
            val = payload.decode("utf-8", errors="ignore").strip()
            if val:
                language = val

    return file_bytes, language


class _SenseVoiceHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(
        self,
        server_address: tuple[str, int],
        handler_cls: type[BaseHTTPRequestHandler],
        recognizer: Any,
        sample_rate: int,
        decode_lock: threading.Lock,
        *,
        initial_language: str = "auto",
        recognizer_factory: Callable[[str], Any] | None = None,
    ) -> None:
        self.recognizer = recognizer
        self.sample_rate = sample_rate
        self.decode_lock = decode_lock
        self.active_language = resolve_sensevoice_language(initial_language)
        self.recognizer_factory = recognizer_factory
        super().__init__(server_address, handler_cls)


class _SenseVoiceHandler(BaseHTTPRequestHandler):
    server: _SenseVoiceHTTPServer

    def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
        # Keep worker quiet in normal operation (matches access_log=False).
        return

    def _send_json(self, status_code: int, payload: dict[str, Any]) -> None:
        raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status_code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self) -> None:  # noqa: N802
        path = self.path.split("?", 1)[0]
        if path in {"/", "/health"}:
            self._send_json(
                200,
                {
                    "status": "ok",
                    "engine": ENGINE_NAME,
                    "model": MODEL_NAME,
                    "language": self.server.active_language,
                },
            )
            return
        self._send_json(404, {"detail": "Not found"})

    def do_POST(self) -> None:  # noqa: N802
        path = self.path.split("?", 1)[0]
        if path != "/v1/audio/transcriptions":
            self._send_json(404, {"detail": "Not found"})
            return

        started = time.perf_counter()
        raw_cl = self.headers.get("Content-Length")
        try:
            content_length = int(raw_cl) if raw_cl is not None else 0
        except ValueError:
            self._send_json(400, {"detail": "Invalid Content-Length header"})
            return

        if content_length < 0 or content_length > MAX_REQUEST_BYTES:
            self._send_json(413, {"detail": "Request payload too large"})
            return

        body = self.rfile.read(content_length) if content_length > 0 else b""
        content_type = self.headers.get("Content-Type") or ""
        wav_bytes, raw_language = parse_multipart_file(content_type, body)
        requested_lang = resolve_sensevoice_language(raw_language)
        samples, is_all_zero = decode_wav_to_float_samples(wav_bytes)
        if len(samples) == 0 or is_all_zero:
            latency_ms = round((time.perf_counter() - started) * 1000.0, 2)
            self._send_json(
                200,
                {
                    "text": "",
                    "engine": ENGINE_NAME,
                    "language": self.server.active_language,
                    "latency_ms": latency_ms,
                },
            )
            return

        try:
            with self.server.decode_lock:
                # Keep strictly 1 active recognizer in RAM: hot-swap only on language switch.
                if (
                    self.server.recognizer_factory is not None
                    and requested_lang != self.server.active_language
                ):
                    logger.info(
                        "Hot-swapping SenseVoice recognizer language %s -> %s",
                        self.server.active_language,
                        requested_lang,
                    )
                    new_recognizer = self.server.recognizer_factory(requested_lang)
                    old_recognizer = self.server.recognizer
                    self.server.recognizer = new_recognizer
                    self.server.active_language = requested_lang
                    del old_recognizer
                    gc.collect()
                stream = self.server.recognizer.create_stream()
                stream.accept_waveform(self.server.sample_rate, samples)
                self.server.recognizer.decode_stream(stream)
                text = str(getattr(stream.result, "text", "") or "").strip()
                active_lang = self.server.active_language
        except Exception as exc:
            logger.exception("SenseVoice decode error: %s", exc)
            self._send_json(500, {"detail": "Transcription failed"})
            return

        latency_ms = round((time.perf_counter() - started) * 1000.0, 2)
        self._send_json(
            200,
            {
                "text": text,
                "engine": ENGINE_NAME,
                "language": active_lang,
                "latency_ms": latency_ms,
            },
        )


def create_worker_server(
    recognizer: Any,
    *,
    host: str = "127.0.0.1",
    port: int = 0,
    sample_rate: int = TARGET_SAMPLE_RATE,
    lock: threading.Lock | None = None,
    initial_language: str = "auto",
    recognizer_factory: Callable[[str], Any] | None = None,
) -> ThreadingHTTPServer:
    """Creates a minimal loopback-only stdlib ThreadingHTTPServer wrapping SenseVoice."""
    if host not in {"127.0.0.1", "::1", "localhost"}:
        raise ValueError(
            f"Refusing to bind sensevoice_worker to non-loopback host '{host}'."
        )
    decode_lock = lock or threading.Lock()
    return _SenseVoiceHTTPServer(
        (host, port),
        _SenseVoiceHandler,
        recognizer=recognizer,
        sample_rate=sample_rate,
        decode_lock=decode_lock,
        initial_language=initial_language,
        recognizer_factory=recognizer_factory,
    )


def load_sensevoice_recognizer(
    model_dir: Path,
    *,
    num_threads: int = 4,
    language: str = "auto",
    use_itn: bool = True,
) -> Any:
    """Loads sherpa_onnx.OfflineRecognizer.from_sense_voice from model_dir."""
    import sherpa_onnx

    model_path = model_dir / "model.int8.onnx"
    tokens_path = model_dir / "tokens.txt"
    if not model_path.is_file() or not tokens_path.is_file():
        raise FileNotFoundError(
            f"SenseVoice files missing in {model_dir} (expected model.int8.onnx and tokens.txt)."
        )
    return sherpa_onnx.OfflineRecognizer.from_sense_voice(
        model=str(model_path),
        tokens=str(tokens_path),
        num_threads=max(1, num_threads),
        sample_rate=TARGET_SAMPLE_RATE,
        use_itn=use_itn,
        language=language,
        provider="cpu",
    )


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description="Loopback-only SenseVoice-Small (INT8) worker.")
    parser.add_argument("--model-dir", required=True, help="Directory with model.int8.onnx and tokens.txt")
    parser.add_argument("--host", default="127.0.0.1", help="Loopback bind host (default: 127.0.0.1)")
    parser.add_argument("--port", type=int, default=18082, help="Loopback bind port (default: 18082)")
    parser.add_argument("--threads", type=int, default=4, help="ONNX Runtime CPU threads")
    parser.add_argument("--language", default="auto", help="SenseVoice init language hint")
    args = parser.parse_args(argv)

    if args.host not in {"127.0.0.1", "::1", "localhost"}:
        raise SystemExit(
            f"Refusing to bind sensevoice_worker to non-loopback host '{args.host}'."
        )

    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
    )
    model_dir = Path(args.model_dir)
    init_lang = resolve_sensevoice_language(args.language)
    logger.info(
        "Loading SenseVoice-Small (INT8) from %s (threads=%d, language=%s)",
        model_dir,
        args.threads,
        init_lang,
    )
    recognizer = load_sensevoice_recognizer(
        model_dir,
        num_threads=args.threads,
        language=init_lang,
        use_itn=True,
    )
    server = create_worker_server(
        recognizer,
        host=args.host,
        port=args.port,
        sample_rate=TARGET_SAMPLE_RATE,
        initial_language=init_lang,
        recognizer_factory=lambda lang: load_sensevoice_recognizer(
            model_dir,
            num_threads=args.threads,
            language=lang,
            use_itn=True,
        ),
    )
    logger.info("SenseVoice stdlib worker listening on http://%s:%d", args.host, args.port)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
