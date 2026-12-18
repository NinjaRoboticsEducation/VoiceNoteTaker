"""On-demand whisper-tiny process manager and live teleprompter audio client."""

from __future__ import annotations

import os
import shutil
import signal
import subprocess
import time
from pathlib import Path

import httpx
from google import genai
from google.genai import types

from .. import config
from ..audio.chinese import normalize_chinese_script
from ..audio.stt import WHISPER_LANG_MAP
from ..models.router import HybridModelRouter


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

    def start_whisper_tiny(self) -> bool:
        """Starts lightweight whisper-tiny on port 18082 on demand if available locally."""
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

        deadline = time.monotonic() + 8.0
        while time.monotonic() < deadline:
            if self._proc.poll() is not None:
                config.clear_owned_pid("whisper_tiny")
                self._proc = None
                return False
            if config.is_port_in_use(config.TELEPROMPTER_WHISPER_PORT):
                return True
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

    async def transcribe_live_chunk(
        self,
        audio_bytes: bytes,
        language: str,
        hint: str,
        *,
        mime_type: str = "audio/wav",
    ) -> str:
        """Transcribes a live teleprompter audio chunk using local whisper-tiny or Gemini."""
        if not audio_bytes:
            return ""
        route = self.router.resolve_route("teleprompter")
        if route.provider == "local":
            if not self.is_whisper_tiny_running():
                return ""
            whisper_lang = WHISPER_LANG_MAP.get(language, "en")
            data = {
                "language": whisper_lang,
                "response_format": "json",
                "temperature": "0.0",
            }
            if hint.strip():
                data["prompt"] = hint.strip()
            ext = "webm" if "webm" in mime_type else "wav"
            async with httpx.AsyncClient(timeout=10.0) as client:
                resp = await client.post(
                    f"{self.router.teleprompter_whisper_url}/v1/audio/transcriptions",
                    data=data,
                    files={"file": (f"chunk.{ext}", audio_bytes, mime_type)},
                )
                if resp.status_code >= 400:
                    return ""
                text = str(resp.json().get("text", "")).strip()
            return normalize_chinese_script(text, language)

        self.router.ensure_cloud_allowed("teleprompter")
        api_key = config.get_gemini_api_key()
        genai_client = genai.Client(api_key=api_key)
        response = await genai_client.aio.models.generate_content(
            model=route.model,
            contents=[
                types.Part.from_bytes(data=audio_bytes, mime_type=mime_type),
                f"Transcribe the spoken words verbatim in {language}. Context hint: {hint}",
            ],
            config=types.GenerateContentConfig(temperature=0.0),
        )
        return normalize_chinese_script((response.text or "").strip(), language)
