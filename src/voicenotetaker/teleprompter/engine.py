"""On-demand whisper-tiny process manager and live audio transcription client (Local + Gemini Live)."""

from __future__ import annotations

import logging
import os
import shutil
import signal
import subprocess
import threading
import time
from pathlib import Path

import httpx
from google import genai
from google.genai import types

from .. import config
from ..audio.chinese import normalize_chinese_script
from ..audio.live import (
    ErrorCallback,
    GeminiLiveSession,
    TranscriptCallback,
    ensure_wav_16k_bytes,
    extract_cumulative_delta,
    extract_pcm_16k,
    filter_whisper_hallucinations,
)
from ..audio.stt import WHISPER_LANG_MAP
from ..models.router import HybridModelRouter

logger = logging.getLogger("voicenotetaker.teleprompter")

# Re-exports for backward compatibility with existing Teleprompter callers/tests.
GeminiLiveTeleprompterSession = GeminiLiveSession
_ensure_wav_16k_bytes = ensure_wav_16k_bytes
_extract_cumulative_delta = extract_cumulative_delta


def _compute_whisper_tiny_threads(physical_cores: int | None = None) -> int:
    """Caps whisper-tiny CPU threads so llama-server and browser audio stay responsive."""
    cores = (
        physical_cores
        if physical_cores is not None
        else int(config.detect_hardware().get("physical_cores", 4) or 4)
    )
    return min(4, max(2, cores - 2))


def build_whisper_tiny_command(
    whisper_bin: str,
    tiny_model: Path,
    *,
    physical_cores: int | None = None,
) -> list[str]:
    """Builds fast, non-looping CPU whisper-server CLI arguments for port 18082."""
    threads = str(_compute_whisper_tiny_threads(physical_cores))
    return [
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
        "2.40",
        "--no-speech-thold",
        "0.60",
        "--beam-size",
        "1",
        "--best-of",
        "1",
        "--no-fallback",
        "--suppress-nst",
    ]


class TeleprompterEngine:
    """Manages ref-counted on-demand whisper-tiny (:18082) lifecycle and live chunk transcription."""

    def __init__(self, router: HybridModelRouter) -> None:
        self.router = router
        self._proc: subprocess.Popen[bytes] | None = None
        self._tiny_lock = threading.RLock()
        self._tiny_consumers: set[str] = set()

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

    def active_whisper_tiny_consumers(self) -> set[str]:
        """Returns a snapshot of active consumer lease IDs holding whisper-tiny open."""
        with self._tiny_lock:
            return set(self._tiny_consumers)

    def acquire_whisper_tiny(
        self,
        consumer_id: str,
        *,
        allow_fallback_when_cloud: bool = False,
    ) -> bool:
        """Acquires a ref-counted lease on local whisper-tiny (:18082), starting it if needed."""
        with self._tiny_lock:
            if not self.is_whisper_tiny_running():
                started = self.start_whisper_tiny(
                    allow_fallback_when_cloud=allow_fallback_when_cloud
                )
                if not started:
                    return False
            self._tiny_consumers.add(consumer_id)
            return True

    def release_whisper_tiny(self, consumer_id: str) -> bool:
        """Releases a consumer lease and stops :18082 only when no active consumers remain."""
        with self._tiny_lock:
            self._tiny_consumers.discard(consumer_id)
            if self._tiny_consumers:
                return False
            return self._stop_whisper_tiny_unlocked()

    def start_whisper_tiny(self, *, allow_fallback_when_cloud: bool = False) -> bool:
        """Starts lightweight whisper-tiny on port 18082 on demand if available locally."""
        with self._tiny_lock:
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
            cmd = build_whisper_tiny_command(whisper_bin, tiny_model)
            self._proc = subprocess.Popen(
                cmd,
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

    def _stop_whisper_tiny_unlocked(self) -> bool:
        """Stops ONLY the verified VoiceNoteTaker-owned whisper-tiny process cleanly."""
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
            if config.verify_owned_pid_command(pid, "whisper_tiny"):
                try:
                    os.kill(pid, signal.SIGTERM)
                    stopped = True
                except OSError:
                    pass
                deadline = time.monotonic() + 2.0
                while time.monotonic() < deadline and config.is_pid_alive(pid):
                    time.sleep(0.1)
                if config.is_pid_alive(pid):
                    try:
                        os.kill(pid, signal.SIGKILL)
                    except OSError:
                        pass
            else:
                logger.warning(
                    "Refusing to kill PID %s for whisper_tiny: command ownership check failed.",
                    pid,
                )
        config.clear_owned_pid("whisper_tiny")
        return stopped

    def stop_whisper_tiny(self, *, force: bool = False) -> bool:
        """Stops whisper-tiny unless other active ref-counted consumers remain (override with force=True)."""
        with self._tiny_lock:
            if not force and self._tiny_consumers:
                return False
            if force:
                self._tiny_consumers.clear()
            return self._stop_whisper_tiny_unlocked()

    def create_cloud_live_session(
        self,
        *,
        model: str,
        language: str,
        on_transcript: TranscriptCallback,
        on_error: ErrorCallback | None = None,
    ) -> GeminiLiveSession:
        """Creates an unconnected GeminiLiveSession using configured Gemini BYOK credentials."""
        self.router.ensure_cloud_allowed("teleprompter")
        api_key = config.get_gemini_api_key()
        return GeminiLiveSession(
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
        filter_hallucinations: bool = False,
    ) -> str:
        if not wav_bytes:
            return ""
        if not self.is_whisper_tiny_running():
            started = self.start_whisper_tiny(allow_fallback_when_cloud=allow_fallback_when_cloud)
            if not started:
                return ""
        whisper_lang = "auto" if language == "auto" else WHISPER_LANG_MAP.get(language, "en")
        data = {
            "language": whisper_lang,
            "response_format": "json",
            "temperature": "0.0",
        }
        if hint.strip():
            data["prompt"] = hint.strip()
        async with httpx.AsyncClient(timeout=20.0) as client:
            resp = await client.post(
                f"{self.router.teleprompter_whisper_url}/v1/audio/transcriptions",
                data=data,
                files={"file": ("chunk.wav", wav_bytes, "audio/wav")},
            )
            if resp.status_code >= 400:
                logger.warning("whisper-tiny returned HTTP %s for live chunk", resp.status_code)
                return ""
            text = str(resp.json().get("text", "")).strip()
        normalized = normalize_chinese_script(text, language)
        if filter_hallucinations:
            return filter_whisper_hallucinations(normalized)
        return normalized

    async def transcribe_local_chunk(
        self,
        audio_bytes: bytes,
        language: str,
        hint: str,
        *,
        mime_type: str = "audio/wav",
        allow_fallback_when_cloud: bool = True,
        filter_hallucinations: bool = False,
    ) -> str:
        """Directly transcribes a live chunk via local whisper-tiny (used for local mode & latched fallback)."""
        if not audio_bytes:
            return ""
        wav_bytes = ensure_wav_16k_bytes(audio_bytes, mime_type=mime_type)
        if not wav_bytes:
            return ""
        return await self._transcribe_local_wav(
            wav_bytes,
            language,
            hint,
            allow_fallback_when_cloud=allow_fallback_when_cloud,
            filter_hallucinations=filter_hallucinations,
        )

    async def transcribe_live_chunk(
        self,
        audio_bytes: bytes,
        language: str,
        hint: str,
        *,
        mime_type: str = "audio/wav",
        force_local: bool = False,
        filter_hallucinations: bool = False,
    ) -> str:
        """Transcribes a live audio chunk using local whisper-tiny or Gemini fallback."""
        if not audio_bytes:
            return ""
        wav_bytes = ensure_wav_16k_bytes(audio_bytes, mime_type=mime_type)
        if not wav_bytes:
            return ""

        route = self.router.resolve_route("teleprompter")
        if force_local or route.provider == "local":
            return await self._transcribe_local_wav(
                wav_bytes,
                language,
                hint,
                allow_fallback_when_cloud=force_local,
                filter_hallucinations=filter_hallucinations,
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
            normalized = normalize_chinese_script(text, language)
            if filter_hallucinations:
                return filter_whisper_hallucinations(normalized)
            return normalized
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
                filter_hallucinations=filter_hallucinations,
            )


__all__ = [
    "GeminiLiveSession",
    "GeminiLiveTeleprompterSession",
    "TeleprompterEngine",
    "_ensure_wav_16k_bytes",
    "_extract_cumulative_delta",
    "build_whisper_tiny_command",
    "extract_pcm_16k",
    "filter_whisper_hallucinations",
]
