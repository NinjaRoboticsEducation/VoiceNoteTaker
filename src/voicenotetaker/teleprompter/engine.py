"""On-demand whisper-tiny process manager and live teleprompter audio client (Local + Gemini Live)."""

from __future__ import annotations

import asyncio
import logging
import os
import shutil
import signal
import struct
import subprocess
import time
from collections.abc import Awaitable, Callable
from contextlib import AbstractAsyncContextManager
from pathlib import Path
from typing import Any

import httpx
from google import genai
from google.genai import types

from .. import config
from ..audio.chinese import normalize_chinese_script
from ..audio.stt import WHISPER_LANG_MAP
from ..models.router import HybridModelRouter

logger = logging.getLogger("voicenotetaker.teleprompter")

TranscriptCallback = Callable[[str], Awaitable[None]]
ErrorCallback = Callable[[Exception], Awaitable[None]]


def _ensure_wav_16k_bytes(audio_bytes: bytes, mime_type: str = "audio/wav") -> bytes:
    """Returns valid 16 kHz mono WAV bytes, converting non-WAV audio via ffmpeg when possible."""
    if len(audio_bytes) >= 12 and audio_bytes[:4] == b"RIFF" and audio_bytes[8:12] == b"WAVE":
        return audio_bytes

    ffmpeg_bin = shutil.which("ffmpeg")
    if not ffmpeg_bin:
        return b""

    cmd = [
        ffmpeg_bin,
        "-loglevel",
        "error",
        "-i",
        "pipe:0",
        "-ar",
        "16000",
        "-ac",
        "1",
        "-c:a",
        "pcm_s16le",
        "-f",
        "wav",
        "pipe:1",
    ]
    if "webm" in mime_type:
        cmd[4:4] = ["-f", "webm"]
    try:
        proc = subprocess.run(
            cmd,
            input=audio_bytes,
            capture_output=True,
            check=False,
            timeout=5,
        )
        if proc.returncode == 0 and len(proc.stdout) >= 44 and proc.stdout[:4] == b"RIFF":
            return proc.stdout
    except (OSError, subprocess.SubprocessError):
        pass
    return b""


def extract_pcm_16k(wav_bytes: bytes) -> bytes:
    """Extracts raw 16 kHz PCM samples from a RIFF/WAVE payload (handles standard 44-byte or extended headers)."""
    if len(wav_bytes) < 44 or wav_bytes[:4] != b"RIFF" or wav_bytes[8:12] != b"WAVE":
        return b""
    # Scan RIFF subchunks so metadata chunks never corrupt the PCM stream
    pos = 12
    total = len(wav_bytes)
    while pos + 8 <= total:
        chunk_id = wav_bytes[pos : pos + 4]
        (chunk_size,) = struct.unpack_from("<I", wav_bytes, pos + 4)
        data_start = pos + 8
        data_end = min(total, data_start + chunk_size)
        if chunk_id == b"data":
            return wav_bytes[data_start:data_end]
        pos = data_start + chunk_size + (chunk_size % 2)
    return wav_bytes[44:]


def _extract_cumulative_delta(previous: str, current: str) -> str:
    """Computes only newly spoken text when a Live API emits cumulative transcriptions."""
    cur = (current or "").strip()
    prev = (previous or "").strip()
    if not cur:
        return ""
    if not prev:
        return cur
    if cur == prev:
        return ""
    if cur.startswith(prev):
        return cur[len(prev) :].strip()
    # Find longest common prefix to handle minor trailing word corrections without re-emitting old text
    common = 0
    limit = min(len(prev), len(cur))
    while common < limit and prev[common] == cur[common]:
        common += 1
    if common >= max(4, int(len(prev) * 0.6)):
        # Snap back slightly if split mid-word in Latin scripts
        if common > 0 and cur[common - 1].isalnum() and common < len(cur) and cur[common].isalnum():
            space_idx = cur.rfind(" ", 0, common)
            if space_idx >= 0:
                common = space_idx + 1
        return cur[common:].strip()
    # Looks like a fresh utterance/reset
    return cur


class GeminiLiveTeleprompterSession:
    """Persistent Gemini Live API WebSocket session streaming 16 kHz PCM audio for verbatim transcripts."""

    def __init__(
        self,
        *,
        api_key: str,
        model: str,
        language: str,
        on_transcript: TranscriptCallback,
        on_error: ErrorCallback | None = None,
    ) -> None:
        self.api_key = api_key
        self.model = model or config.GEMINI_LIVE_MODEL
        self.language = language
        self.on_transcript = on_transcript
        self.on_error = on_error

        self._client: genai.Client | None = None
        self._ctx: AbstractAsyncContextManager[Any] | None = None
        self._session: Any = None
        self._receiver_task: asyncio.Task[None] | None = None
        self._closed = False
        self.failed = False
        self.last_error: Exception | None = None
        self.active_model: str = self.model

        self._last_final_text = ""
        self._last_interim_text = ""

    def _candidate_models(self) -> list[str]:
        models = [self.model]
        for fallback in config.AVAILABLE_GEMINI_MODELS.get("teleprompter", []):
            if fallback not in models:
                models.append(fallback)
        return models

    async def connect(self) -> None:
        """Opens the persistent Gemini Live WebSocket session and starts the receiver task."""
        self._client = genai.Client(
            api_key=self.api_key,
            http_options=types.HttpOptions(api_version="v1beta"),
        )
        live_config = types.LiveConnectConfig(
            response_modalities=[types.Modality.TEXT],
            input_audio_transcription=types.AudioTranscriptionConfig(
                mode=types.AudioTranscriptionConfigMode.VERBATIM,
            ),
        )

        last_exc: Exception | None = None
        for candidate in self._candidate_models():
            ctx = None
            try:
                ctx = self._client.aio.live.connect(model=candidate, config=live_config)
                session = await ctx.__aenter__()
                self._ctx = ctx
                self._session = session
                self.active_model = candidate
                self._receiver_task = asyncio.create_task(self._receive_loop())
                return
            except Exception as exc:
                last_exc = exc
                logger.warning("Gemini Live connect failed for model '%s': %s", candidate, exc)
                if ctx is not None:
                    try:
                        await ctx.__aexit__(None, None, None)
                    except Exception:
                        pass

        self.failed = True
        self.last_error = last_exc or RuntimeError("Failed to connect to Gemini Live API.")
        raise self.last_error

    async def _receive_loop(self) -> None:
        assert self._session is not None
        try:
            async for message in self._session.receive():
                if self._closed:
                    break
                server_content = getattr(message, "server_content", None)
                if server_content is None:
                    continue

                interim = getattr(server_content, "interim_input_transcription", None)
                final = getattr(server_content, "input_transcription", None)

                if final is not None and getattr(final, "text", None):
                    raw_final = str(final.text).strip()
                    delta = _extract_cumulative_delta(self._last_final_text, raw_final)
                    self._last_final_text = raw_final
                    self._last_interim_text = ""
                    if delta:
                        normalized = normalize_chinese_script(delta, self.language)
                        await self.on_transcript(normalized)
                    continue

                if interim is not None and getattr(interim, "text", None):
                    raw_interim = str(interim.text).strip()
                    # Compare against both finalized and prior interim text to avoid duplicate words
                    baseline = self._last_interim_text or self._last_final_text
                    delta = _extract_cumulative_delta(baseline, raw_interim)
                    self._last_interim_text = raw_interim
                    if delta:
                        normalized = normalize_chinese_script(delta, self.language)
                        await self.on_transcript(normalized)
        except asyncio.CancelledError:
            return
        except Exception as exc:
            if not self._closed:
                self.failed = True
                self.last_error = exc
                logger.warning("Gemini Live receiver dropped: %s", exc)
                if self.on_error is not None:
                    try:
                        await self.on_error(exc)
                    except Exception:
                        pass

    async def send_wav_chunk(self, audio_bytes: bytes, *, mime_type: str = "audio/wav") -> None:
        """Converts WAV/audio chunk to raw 16 kHz PCM and sends via send_realtime_input."""
        if self._closed or self.failed or self._session is None:
            raise self.last_error or RuntimeError("Gemini Live session is not connected.")
        wav_bytes = _ensure_wav_16k_bytes(audio_bytes, mime_type=mime_type)
        if not wav_bytes:
            return
        pcm_bytes = extract_pcm_16k(wav_bytes)
        if not pcm_bytes:
            return
        try:
            await self._session.send_realtime_input(
                audio=types.Blob(data=pcm_bytes, mime_type="audio/pcm;rate=16000")
            )
        except Exception as exc:
            self.failed = True
            self.last_error = exc
            raise

    async def close(self) -> None:
        """Cleanly cancels the receiver task and closes the Live WebSocket context."""
        if self._closed:
            return
        self._closed = True
        if self._receiver_task is not None and not self._receiver_task.done():
            self._receiver_task.cancel()
            try:
                await self._receiver_task
            except (asyncio.CancelledError, Exception):
                pass
        self._receiver_task = None
        if self._ctx is not None:
            try:
                await self._ctx.__aexit__(None, None, None)
            except Exception:
                pass
            self._ctx = None
        self._session = None


class TeleprompterEngine:
    """Manages on-demand whisper-tiny (:18082) lifecycle and live chunk transcription."""

    def __init__(self, router: HybridModelRouter) -> None:
        self.router = router
        self._proc: subprocess.Popen[bytes] | None = None

    def _find_whisper_bin(self) -> str | None:
        env_bin = os.getenv("WHISPER_SERVER_BIN")
        if env_bin and Path(env_bin).is_file():
            return env_bin
        found = shutil.which("whisper-server")
        if found:
            return found
        for candidate in ("/opt/homebrew/bin/whisper-server", "/usr/local/bin/whisper-server"):
            if Path(candidate).is_file():
                return candidate
        return None

    def is_whisper_tiny_running(self) -> bool:
        if self._proc is not None and self._proc.poll() is None:
            return True
        pid = config.read_owned_pid("whisper_tiny")
        if pid is not None and config.is_pid_alive(pid):
            return True
        return config.is_port_in_use(config.TELEPROMPTER_WHISPER_PORT)

    def start_whisper_tiny(self, *, allow_fallback_when_cloud: bool = False) -> bool:
        """Starts lightweight whisper-tiny on port 18082 on demand if available locally."""
        if not allow_fallback_when_cloud:
            route = self.router.resolve_route("teleprompter")
            if route.provider != "local":
                return False
        if self.is_whisper_tiny_running():
            return True

        models_dir = config.get_models_dir()
        tiny_model = models_dir / "ggml-tiny.bin"
        if not tiny_model.is_file():
            fallback_model = config.PROJECT_ROOT / "models" / "ggml-tiny.bin"
            if fallback_model.is_file():
                tiny_model = fallback_model
        whisper_bin = self._find_whisper_bin()
        if not tiny_model.is_file() or not whisper_bin:
            return False

        logs_dir = config.get_logs_dir()
        logs_dir.mkdir(parents=True, exist_ok=True)
        log_file = (logs_dir / "whisper_tiny.log").open("ab")
        threads = str(config.detect_hardware().get("physical_cores", 4))
        self._proc = subprocess.Popen(
            [
                whisper_bin,
                "--model",
                str(tiny_model),
                "--host",
                config.APP_HOST,
                "--port",
                str(config.TELEPROMPTER_WHISPER_PORT),
                "--inference-path",
                "/v1/audio/transcriptions",
                "--threads",
                threads,
                "--max-context",
                "0",
                "--entropy-thold",
                "2.20",
                "--suppress-nst",
            ],
            stdout=log_file,
            stderr=subprocess.STDOUT,
        )
        config.write_owned_pid("whisper_tiny", self._proc.pid)

        deadline = time.monotonic() + 12.0
        while time.monotonic() < deadline:
            if self._proc.poll() is not None:
                config.clear_owned_pid("whisper_tiny")
                self._proc = None
                return False
            if config.is_port_in_use(config.TELEPROMPTER_WHISPER_PORT):
                try:
                    resp = httpx.get(
                        f"{self.router.teleprompter_whisper_url}/",
                        timeout=1.0,
                    )
                    if resp.status_code < 500:
                        return True
                except Exception:
                    pass
            time.sleep(0.15)
        return config.is_port_in_use(config.TELEPROMPTER_WHISPER_PORT)

    def stop_whisper_tiny(self) -> bool:
        """Stops ONLY the VoiceNoteTaker-owned whisper-tiny process cleanly."""
        stopped = False
        if self._proc is not None:
            if self._proc.poll() is None:
                self._proc.terminate()
                try:
                    self._proc.wait(timeout=3.0)
                except subprocess.TimeoutExpired:
                    self._proc.kill()
                stopped = True
            self._proc = None

        pid = config.read_owned_pid("whisper_tiny")
        if pid is not None and config.is_pid_alive(pid):
            try:
                os.kill(pid, signal.SIGTERM)
                stopped = True
            except OSError:
                pass
        config.clear_owned_pid("whisper_tiny")
        return stopped

    def create_cloud_live_session(
        self,
        *,
        model: str,
        language: str,
        on_transcript: TranscriptCallback,
        on_error: ErrorCallback | None = None,
    ) -> GeminiLiveTeleprompterSession:
        """Creates an unconnected GeminiLiveTeleprompterSession using configured Gemini BYOK credentials."""
        self.router.ensure_cloud_allowed("teleprompter")
        api_key = config.get_gemini_api_key()
        return GeminiLiveTeleprompterSession(
            api_key=api_key,
            model=model,
            language=language,
            on_transcript=on_transcript,
            on_error=on_error,
        )

    async def _transcribe_local_wav(
        self,
        wav_bytes: bytes,
        language: str,
        hint: str,
        *,
        allow_fallback_when_cloud: bool = False,
    ) -> str:
        if not wav_bytes:
            return ""
        if not self.is_whisper_tiny_running():
            started = self.start_whisper_tiny(allow_fallback_when_cloud=allow_fallback_when_cloud)
            if not started:
                return ""
        whisper_lang = WHISPER_LANG_MAP.get(language, "en")
        data = {
            "language": whisper_lang,
            "response_format": "json",
            "temperature": "0.0",
        }
        if hint.strip():
            data["prompt"] = hint.strip()
        async with httpx.AsyncClient(timeout=10.0) as client:
            resp = await client.post(
                f"{self.router.teleprompter_whisper_url}/v1/audio/transcriptions",
                data=data,
                files={"file": ("chunk.wav", wav_bytes, "audio/wav")},
            )
            if resp.status_code >= 400:
                logger.warning("whisper-tiny returned HTTP %s for live chunk", resp.status_code)
                return ""
            text = str(resp.json().get("text", "")).strip()
        return normalize_chinese_script(text, language)

    async def transcribe_local_chunk(
        self,
        audio_bytes: bytes,
        language: str,
        hint: str,
        *,
        mime_type: str = "audio/wav",
        allow_fallback_when_cloud: bool = True,
    ) -> str:
        """Directly transcribes a live chunk via local whisper-tiny (used for local mode & latched fallback)."""
        if not audio_bytes:
            return ""
        wav_bytes = _ensure_wav_16k_bytes(audio_bytes, mime_type=mime_type)
        if not wav_bytes:
            return ""
        return await self._transcribe_local_wav(
            wav_bytes,
            language,
            hint,
            allow_fallback_when_cloud=allow_fallback_when_cloud,
        )

    async def transcribe_live_chunk(
        self,
        audio_bytes: bytes,
        language: str,
        hint: str,
        *,
        mime_type: str = "audio/wav",
        force_local: bool = False,
    ) -> str:
        """Transcribes a live teleprompter audio chunk using local whisper-tiny or Gemini fallback."""
        if not audio_bytes:
            return ""
        wav_bytes = _ensure_wav_16k_bytes(audio_bytes, mime_type=mime_type)
        if not wav_bytes:
            return ""

        route = self.router.resolve_route("teleprompter")
        if force_local or route.provider == "local":
            return await self._transcribe_local_wav(
                wav_bytes,
                language,
                hint,
                allow_fallback_when_cloud=force_local,
            )

        settings = config.load_settings(include_model_status=False)
        auto_fallback = bool(settings.get("auto_fallback_to_local", True))
        cloud_model = route.model
        if cloud_model.lower().endswith("-live") or "transcribe-live" in cloud_model.lower():
            cloud_model = config.GEMINI_TRANSCRIBE_MODEL

        try:
            self.router.ensure_cloud_allowed("teleprompter")
            api_key = config.get_gemini_api_key()
            genai_client = genai.Client(
                api_key=api_key,
                http_options=types.HttpOptions(api_version="v1beta", timeout=10_000),
            )
            response = await genai_client.aio.models.generate_content(
                model=cloud_model,
                contents=[
                    types.Content(
                        role="user",
                        parts=[
                            types.Part.from_bytes(data=wav_bytes, mime_type="audio/wav"),
                            types.Part.from_text(
                                text=f"Transcribe the spoken words verbatim in {language}. Context hint: {hint}"
                            ),
                        ],
                    )
                ],
                config=types.GenerateContentConfig(temperature=0.0),
            )
            text = (response.text or "").strip()
            return normalize_chinese_script(text, language)
        except Exception as exc:
            if not auto_fallback:
                raise
            logger.warning(
                "Cloud teleprompter chunk failed (%s); falling back to local whisper-tiny",
                exc,
            )
            return await self._transcribe_local_wav(
                wav_bytes,
                language,
                hint,
                allow_fallback_when_cloud=True,
            )
