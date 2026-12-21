"""On-demand loopback-only SenseVoice-Small (INT8) HTTP worker subprocess on :18082."""

from __future__ import annotations

import argparse
import array
import logging
import sys
import threading
import time
from pathlib import Path
from typing import Any

import uvicorn
from fastapi import FastAPI, File, Form, UploadFile

from .live import extract_pcm_16k

logger = logging.getLogger("voicenotetaker.audio.sensevoice_worker")

ENGINE_NAME = "local-sensevoice"
MODEL_NAME = "sensevoice-small-int8"
TARGET_SAMPLE_RATE = 16000


def decode_wav_to_float_samples(wav_bytes: bytes) -> tuple[array.array[float], bool]:
    """Decodes 16 kHz mono 16-bit PCM WAV bytes into normalized float32 samples without numpy.

    Returns ``(samples, is_all_zero)``.
    """
    pcm_bytes = extract_pcm_16k(wav_bytes)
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


def create_worker_app(
    recognizer: Any,
    *,
    sample_rate: int = TARGET_SAMPLE_RATE,
    lock: threading.Lock | None = None,
) -> FastAPI:
    """Creates the minimal loopback FastAPI app wrapping a sherpa-onnx SenseVoice recognizer."""
    decode_lock = lock or threading.Lock()
    app = FastAPI(title="VoiceNoteTaker SenseVoice Worker", docs_url=None, redoc_url=None)

    @app.get("/")
    async def health() -> dict[str, str]:
        return {
            "status": "ok",
            "engine": ENGINE_NAME,
            "model": MODEL_NAME,
        }

    @app.post("/v1/audio/transcriptions")
    async def transcriptions(
        file: UploadFile = File(...),
        language: str = Form(default="auto"),
    ) -> dict[str, Any]:
        del language  # SenseVoice auto-detects ja/en/zh/ko/yue natively at init time
        started = time.perf_counter()
        raw_bytes = await file.read()
        samples, is_all_zero = decode_wav_to_float_samples(raw_bytes)
        if len(samples) == 0 or is_all_zero:
            latency_ms = round((time.perf_counter() - started) * 1000.0, 2)
            return {
                "text": "",
                "engine": ENGINE_NAME,
                "latency_ms": latency_ms,
            }

        def _decode_sync() -> str:
            with decode_lock:
                stream = recognizer.create_stream()
                stream.accept_waveform(sample_rate, samples)
                recognizer.decode_stream(stream)
                return str(getattr(stream.result, "text", "") or "").strip()

        import asyncio

        text = await asyncio.to_thread(_decode_sync)
        latency_ms = round((time.perf_counter() - started) * 1000.0, 2)
        return {
            "text": text,
            "engine": ENGINE_NAME,
            "latency_ms": latency_ms,
        }

    return app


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
    logger.info(
        "Loading SenseVoice-Small (INT8) from %s (threads=%d, language=%s)",
        model_dir,
        args.threads,
        args.language,
    )
    recognizer = load_sensevoice_recognizer(
        model_dir,
        num_threads=args.threads,
        language=args.language,
        use_itn=True,
    )
    app = create_worker_app(recognizer, sample_rate=TARGET_SAMPLE_RATE)
    uvicorn.run(
        app,
        host=args.host,
        port=args.port,
        log_level="warning",
        access_log=False,
    )


if __name__ == "__main__":
    main()
