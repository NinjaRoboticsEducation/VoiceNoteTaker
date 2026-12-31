"""On-demand live STT process manager (SenseVoice-Small INT8 + whisper-tiny fallback + Gemini Live)."""

from __future__ import annotations

import importlib.util
import logging
import os
import shutil
import signal
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Literal

import httpx
from google import genai
from google.genai import types

from .. import config
from ..audio.chinese import normalize_chinese_script
from ..audio.live import (
    ErrorCallback,
    GeminiLiveSession,
    TranscriptCallback,
    clean_sensevoice_output,
    ensure_wav_16k_bytes,
    extract_cumulative_delta,
    extract_pcm_16k,
    filter_whisper_hallucinations,
)
from ..audio.sensevoice_worker import resolve_sensevoice_language
from ..audio.stt import WHISPER_LANG_MAP
from ..models.router import HybridModelRouter

logger = logging.getLogger("voicenotetaker.teleprompter")

# Re-exports for backward compatibility with existing Teleprompter callers/tests.
GeminiLiveTeleprompterSession = GeminiLiveSession
_ensure_wav_16k_bytes = ensure_wav_16k_bytes
_extract_cumulative_delta = extract_cumulative_delta

LocalLiveEngineName = Literal["local-sensevoice", "local-whisper-tiny"]
ENGINE_SENSEVOICE: LocalLiveEngineName = "local-sensevoice"
ENGINE_WHISPER_TINY: LocalLiveEngineName = "local-whisper-tiny"


def _compute_whisper_tiny_threads(physical_cores: int | None = None) -> int:
    """Caps live STT CPU threads so llama-server and browser audio stay responsive."""
    cores = (
        physical_cores
        if physical_cores is not None
        else int(config.detect_hardware().get("physical_cores", 4) or 4)
    )
    return min(4, max(2, cores - 2))


def resolve_local_live_engine() -> LocalLiveEngineName:
    """Selects SenseVoice-Small (INT8) when ready unless overridden to whisper-tiny."""
    override = os.getenv("VOICENOTE_LIVE_STT_ENGINE", "").strip().lower()
    if override == "whisper-tiny":
        return ENGINE_WHISPER_TINY
    if (
        importlib.util.find_spec("sherpa_onnx") is not None
        and config.is_sensevoice_installed()
    ):
        return ENGINE_SENSEVOICE
    return ENGINE_WHISPER_TINY


def build_sensevoice_worker_command(
    model_dir: Path,
    *,
    host: str | None = None,
    port: int | None = None,
    physical_cores: int | None = None,
    language: str = "auto",
) -> list[str]:
    """Builds loopback-only sensevoice_worker subprocess CLI arguments for port 18082."""
    threads = str(_compute_whisper_tiny_threads(physical_cores))
    return [
        sys.executable,
        "-m",
        "voicenotetaker.audio.sensevoice_worker",
        "--model-dir",
        str(model_dir),
        "--host",
        host or config.APP_HOST,
        "--port",
        str(port if port is not None else config.TELEPROMPTER_WHISPER_PORT),
        "--threads",
        threads,
        "--language",
        resolve_sensevoice_language(language),
    ]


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
    """Manages ref-counted on-demand live STT (:18082) lifecycle and live chunk transcription."""

    def __init__(self, router: HybridModelRouter) -> None:
        self.router = router
        self._proc: subprocess.Popen[bytes] | None = None
        self._tiny_lock = threading.RLock()
        self._tiny_consumers: set[str] = set()
        self.active_local_engine: LocalLiveEngineName = resolve_local_live_engine()
        self.last_fallback_notice: str | None = None

    @staticmethod
    def resolve_local_live_engine() -> LocalLiveEngineName:
        return resolve_local_live_engine()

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

    def _probe_running_engine(self) -> LocalLiveEngineName | None:
        try:
            resp = httpx.get(
                f"{self.router.teleprompter_whisper_url}/",
                timeout=1.0,
            )
            if resp.status_code < 500:
                try:
                    payload = resp.json()
                    if isinstance(payload, dict):
                        eng = str(payload.get("engine") or "").strip().lower()
                        if eng == ENGINE_SENSEVOICE:
                            return ENGINE_SENSEVOICE
                        if eng == ENGINE_WHISPER_TINY:
                            return ENGINE_WHISPER_TINY
                except Exception:
                    pass
                return ENGINE_WHISPER_TINY
        except Exception:
            pass
        return None

    def is_live_stt_running(self) -> bool:
        if self._proc is not None and self._proc.poll() is None:
            return True
        for svc_name in ("live_stt", "whisper_tiny"):
            pid = config.read_owned_pid(svc_name)
            if pid is not None and config.is_pid_alive(pid):
                return True
        return config.is_port_in_use(config.TELEPROMPTER_WHISPER_PORT)

    def active_live_stt_consumers(self) -> set[str]:
        """Returns a snapshot of active consumer lease IDs holding :18082 open."""
        with self._tiny_lock:
            return set(self._tiny_consumers)

    def acquire_live_stt(
        self,
        consumer_id: str,
        *,
        allow_fallback_when_cloud: bool = False,
    ) -> bool:
        """Acquires a ref-counted lease on local live STT (:18082), starting it if needed."""
        with self._tiny_lock:
            if not self.is_live_stt_running():
                started = self.start_live_stt(
                    allow_fallback_when_cloud=allow_fallback_when_cloud
                )
                if not started:
                    return False
            else:
                probed = self._probe_running_engine()
                if probed is not None:
                    self.active_local_engine = probed
            self._tiny_consumers.add(consumer_id)
            return True

    def release_live_stt(self, consumer_id: str) -> bool:
        """Releases a consumer lease and stops :18082 only when no active consumers remain."""
        with self._tiny_lock:
            self._tiny_consumers.discard(consumer_id)
            if self._tiny_consumers:
                return False
            return self._stop_live_stt_unlocked()

    def _start_sensevoice_unlocked(self) -> bool:
        model_dir = config.get_sensevoice_model_dir()
        if not config.is_sensevoice_installed():
            return False

        logs_dir = config.get_logs_dir()
        logs_dir.mkdir(parents=True, exist_ok=True)
        log_file = (logs_dir / "live_stt.log").open("ab")
        cmd = build_sensevoice_worker_command(model_dir)
        try:
            self._proc = subprocess.Popen(
                cmd,
                stdout=log_file,
                stderr=subprocess.STDOUT,
            )
        except Exception as exc:
            log_file.close()
            logger.warning("Failed to spawn sensevoice_worker: %s", exc)
            return False
        log_file.close()
        config.clear_owned_pid("whisper_tiny")
        config.write_owned_pid("live_stt", self._proc.pid)

        deadline = time.monotonic() + 45.0
        while time.monotonic() < deadline:
            if self._proc.poll() is not None:
                logger.warning(
                    "sensevoice_worker exited prematurely (code=%s); check logs/live_stt.log",
                    self._proc.returncode,
                )
                config.clear_owned_pid("live_stt")
                self._proc = None
                return False
            if config.is_port_in_use(config.TELEPROMPTER_WHISPER_PORT):
                probed = self._probe_running_engine()
                if probed is not None:
                    self.active_local_engine = probed
                    return True
            time.sleep(0.15)

        logger.warning("Timed out waiting for sensevoice_worker on port %s", config.TELEPROMPTER_WHISPER_PORT)
        self._stop_live_stt_unlocked()
        return False

    def _start_whisper_tiny_unlocked(self) -> bool:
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
        try:
            self._proc = subprocess.Popen(
                cmd,
                stdout=log_file,
                stderr=subprocess.STDOUT,
            )
        except Exception as exc:
            log_file.close()
            logger.warning("Failed to spawn whisper-tiny fallback: %s", exc)
            return False
        log_file.close()
        config.clear_owned_pid("whisper_tiny")
        config.write_owned_pid("live_stt", self._proc.pid)

        deadline = time.monotonic() + 12.0
        while time.monotonic() < deadline:
            if self._proc.poll() is not None:
                config.clear_owned_pid("live_stt")
                self._proc = None
                return False
            if config.is_port_in_use(config.TELEPROMPTER_WHISPER_PORT):
                try:
                    resp = httpx.get(
                        f"{self.router.teleprompter_whisper_url}/",
                        timeout=1.0,
                    )
                    if resp.status_code < 500:
                        self.active_local_engine = ENGINE_WHISPER_TINY
                        return True
                except Exception:
                    pass
            time.sleep(0.15)
        if config.is_port_in_use(config.TELEPROMPTER_WHISPER_PORT):
            self.active_local_engine = ENGINE_WHISPER_TINY
            return True
        return False

    def start_live_stt(self, *, allow_fallback_when_cloud: bool = False) -> bool:
        """Starts SenseVoice-Small (INT8) on :18082, falling back automatically to whisper-tiny."""
        with self._tiny_lock:
            if not allow_fallback_when_cloud:
                route = self.router.resolve_route("teleprompter")
                if route.provider != "local":
                    return False
            if self.is_live_stt_running():
                probed = self._probe_running_engine()
                if probed is not None:
                    self.active_local_engine = probed
                return True

            preferred = resolve_local_live_engine()
            if preferred == ENGINE_SENSEVOICE:
                if self._start_sensevoice_unlocked():
                    self.active_local_engine = ENGINE_SENSEVOICE
                    self.last_fallback_notice = None
                    return True
                notice_msg = (
                    "SenseVoice failed to start; falling back automatically to local whisper-tiny."
                )
                self.last_fallback_notice = notice_msg
                logger.warning(notice_msg)

            if self._start_whisper_tiny_unlocked():
                self.active_local_engine = ENGINE_WHISPER_TINY
                return True
            return False

    def _stop_live_stt_unlocked(self) -> bool:
        """Stops ONLY verified VoiceNoteTaker-owned live STT processes cleanly."""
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

        seen_pids: set[int] = set()
        for svc_name in ("live_stt", "whisper_tiny"):
            pid = config.read_owned_pid(svc_name)
            if pid is not None and pid not in seen_pids and config.is_pid_alive(pid):
                seen_pids.add(pid)
                if config.verify_owned_pid_command(pid, svc_name):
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
                        "Refusing to kill PID %s for %s: command ownership check failed.",
                        pid,
                        svc_name,
                    )
            config.clear_owned_pid(svc_name)
        return stopped

    def stop_live_stt(self, *, force: bool = False) -> bool:
        """Stops :18082 unless other active ref-counted consumers remain (override with force=True)."""
        with self._tiny_lock:
            if not force and self._tiny_consumers:
                return False
            if force:
                self._tiny_consumers.clear()
            return self._stop_live_stt_unlocked()

    # Backward-compatible aliases for legacy whisper_tiny callers/tests.
    def is_whisper_tiny_running(self) -> bool:
        return self.is_live_stt_running()

    def active_whisper_tiny_consumers(self) -> set[str]:
        return self.active_live_stt_consumers()

    def acquire_whisper_tiny(
        self,
        consumer_id: str,
        *,
        allow_fallback_when_cloud: bool = False,
    ) -> bool:
        return self.acquire_live_stt(
            consumer_id,
            allow_fallback_when_cloud=allow_fallback_when_cloud,
        )

    def release_whisper_tiny(self, consumer_id: str) -> bool:
        return self.release_live_stt(consumer_id)

    def start_whisper_tiny(self, *, allow_fallback_when_cloud: bool = False) -> bool:
        return self.start_live_stt(allow_fallback_when_cloud=allow_fallback_when_cloud)

    def _stop_whisper_tiny_unlocked(self) -> bool:
        return self._stop_live_stt_unlocked()

    def stop_whisper_tiny(self, *, force: bool = False) -> bool:
        return self.stop_live_stt(force=force)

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
        if not self.is_live_stt_running():
            started = self.start_live_stt(allow_fallback_when_cloud=allow_fallback_when_cloud)
            if not started:
                return ""
        stt_lang = (
            resolve_sensevoice_language(language)
            if language in {"auto", "en", "ja", "zh", "zh-Hant", "zh-Hans"}
            else WHISPER_LANG_MAP.get(language, resolve_sensevoice_language(language))
        )
        data = {
            "language": stt_lang,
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
                logger.warning(
                    "%s returned HTTP %s for live chunk",
                    self.active_local_engine,
                    resp.status_code,
                )
                return ""
            payload = resp.json()
            text = str(payload.get("text", "")).strip()
            resp_engine = str(payload.get("engine") or "").strip().lower()
            if resp_engine == ENGINE_SENSEVOICE:
                self.active_local_engine = ENGINE_SENSEVOICE
            elif resp_engine == ENGINE_WHISPER_TINY:
                self.active_local_engine = ENGINE_WHISPER_TINY
        if self.active_local_engine == ENGINE_SENSEVOICE:
            return clean_sensevoice_output(text, language)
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
        """Directly transcribes a live chunk via local :18082 (SenseVoice or whisper-tiny fallback)."""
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
        """Transcribes a live audio chunk using local :18082 or Gemini fallback."""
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
                "Cloud teleprompter chunk failed (%s); falling back to local %s",
                exc,
                self.resolve_local_live_engine(),
            )
            return await self._transcribe_local_wav(
                wav_bytes,
                language,
                hint,
                allow_fallback_when_cloud=True,
                filter_hallucinations=filter_hallucinations,
            )


__all__ = [
    "ENGINE_SENSEVOICE",
    "ENGINE_WHISPER_TINY",
    "GeminiLiveSession",
    "GeminiLiveTeleprompterSession",
    "TeleprompterEngine",
    "_ensure_wav_16k_bytes",
    "_extract_cumulative_delta",
    "build_sensevoice_worker_command",
    "build_whisper_tiny_command",
    "clean_sensevoice_output",
    "extract_pcm_16k",
    "filter_whisper_hallucinations",
    "resolve_local_live_engine",
]
