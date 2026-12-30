"""Process manager for local llama-server and studio whisper-server instances."""

from __future__ import annotations

import asyncio
import os
import platform
import shutil
import signal
import subprocess
import time
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

import httpx

from .. import config
from .router import HybridModelRouter


def _find_binary(env_var: str, names: tuple[str, ...], extra_paths: tuple[Path, ...]) -> str | None:
    env_bin = os.getenv(env_var)
    if env_bin and Path(env_bin).is_file():
        return env_bin
    for name in names:
        found = shutil.which(name)
        if found:
            return found
    for candidate in extra_paths:
        if candidate.is_file():
            return str(candidate)
    return None


def _find_llama_bin() -> str | None:
    return _find_binary(
        "LLAMA_SERVER_BIN",
        ("llama-server", "llama-server.exe"),
        (
            Path("/opt/homebrew/bin/llama-server"),
            Path("/usr/local/bin/llama-server"),
            config.PROJECT_ROOT / "bin" / "llama" / "llama-server.exe",
        ),
    )


def _find_whisper_bin() -> str | None:
    return _find_binary(
        "WHISPER_SERVER_BIN",
        ("whisper-server", "whisper-server.exe"),
        (
            Path("/opt/homebrew/bin/whisper-server"),
            Path("/usr/local/bin/whisper-server"),
            config.PROJECT_ROOT / "bin" / "whisper" / "whisper-server.exe",
        ),
    )


def _stop_owned_process(service_name: str) -> bool:
    """Terminates ONLY a verified process whose PID was recorded by VoiceNoteTaker."""
    pid = config.read_owned_pid(service_name)
    if pid is None or not config.is_pid_alive(pid):
        config.clear_owned_pid(service_name)
        return False
    if not config.verify_owned_pid_command(pid, service_name):
        config.clear_owned_pid(service_name)
        return False
    try:
        os.kill(pid, signal.SIGTERM)
    except OSError:
        config.clear_owned_pid(service_name)
        return False
    deadline = time.monotonic() + 5.0
    while time.monotonic() < deadline and config.is_pid_alive(pid):
        time.sleep(0.15)
    if config.is_pid_alive(pid):
        try:
            os.kill(pid, signal.SIGKILL)
        except OSError:
            pass
    config.clear_owned_pid(service_name)
    return True


def _url_port(url: str | None, fallback: int | None = None) -> int | None:
    if not url:
        return fallback
    try:
        parsed = urlparse(url)
        return parsed.port if parsed.port is not None else fallback
    except ValueError:
        return fallback


def _resolve_model_file(models_dir: Path, filename: str) -> Path | None:
    primary = models_dir / filename
    if primary.is_file() and primary.stat().st_size > 0:
        return primary
    local_fallback = config.PROJECT_ROOT / "models" / filename
    if local_fallback.is_file() and local_fallback.stat().st_size > 0:
        return local_fallback
    return None


class LocalServerManager:
    """Ensures local llama-server and studio whisper-server are running safely."""

    def __init__(self) -> None:
        self._lock = asyncio.Lock()

    async def inspect_system_services(self, router: HybridModelRouter) -> dict[str, Any]:
        """Reports owned VoiceNoteTaker processes separately from shared unowned servers."""
        owned_services: list[dict[str, Any]] = []
        owned_defs = (
            ("app", "VoiceNoteTaker Web App", config.APP_PORT),
            ("llama", "Local LLM (llama-server)", _url_port(router.llama_url, config.LLAMA_FALLBACK_PORT)),
            ("whisper", "Whisper STT (whisper-server)", config.WHISPER_SAFE_PORT),
            ("live_stt", "Live STT (SenseVoice / whisper-tiny)", config.TELEPROMPTER_WHISPER_PORT),
        )
        owned_running_map: dict[str, bool] = {}
        for svc_id, label, port in owned_defs:
            pid = config.read_owned_pid(svc_id)
            verify_id = svc_id
            if svc_id == "live_stt" and pid is None:
                pid = config.read_owned_pid("whisper_tiny")
                verify_id = "whisper_tiny"
            running = bool(
                pid is not None
                and config.is_pid_alive(pid)
                and config.verify_owned_pid_command(pid, verify_id)
            )
            if svc_id == "app" and not running:
                pid = os.getpid()
                running = True
            owned_running_map[svc_id] = running
            owned_services.append(
                {
                    "id": svc_id,
                    "label": label,
                    "pid": pid if running else None,
                    "port": port,
                    "running": running,
                }
            )

        shared_services: list[dict[str, Any]] = []
        llm_health = await router.check_local_llm_health()
        if llm_health.get("status") in {"ready", "loading"} and (
            not owned_running_map.get("llama") or bool(llm_health.get("shared"))
        ):
            shared_services.append(
                {
                    "id": "shared_llama",
                    "label": "Shared Local LLM (llama-server)",
                    "url": llm_health.get("url"),
                    "note": "External unowned server (e.g. EchoLearning) — left running on Power Off.",
                }
            )

        whisper_health = await router.check_whisper_health()
        if whisper_health.get("status") in {"ready", "loading"} and (
            not owned_running_map.get("whisper") or bool(whisper_health.get("shared"))
        ):
            shared_services.append(
                {
                    "id": "shared_whisper",
                    "label": "Shared Whisper STT (whisper-server)",
                    "url": whisper_health.get("url"),
                    "note": "External unowned server (e.g. EchoLearning) — left running on Power Off.",
                }
            )

        return {
            "owned_services": owned_services,
            "shared_services": shared_services,
        }

    def shutdown_owned_ai_services(self) -> list[str]:
        """Stops ONLY owned VoiceNoteTaker AI subprocesses (never shared/external listeners)."""
        stopped: list[str] = []
        for svc_name in ("live_stt", "whisper_tiny", "whisper", "llama"):
            if _stop_owned_process(svc_name):
                stopped.append(svc_name)
        return stopped

    async def ensure_local_servers(
        self,
        model_id: str,
        models_dir: Path,
        router: HybridModelRouter,
    ) -> dict[str, Any]:
        """Starts or reuses llama-server and studio whisper-server without touching unowned listeners."""
        async with self._lock:
            llama_res = await self._ensure_llama(model_id, models_dir, router)
            whisper_res = await self._ensure_whisper(models_dir, router)
            return {"llama": llama_res, "whisper": whisper_res}

    async def _ensure_llama(
        self,
        model_id: str,
        models_dir: Path,
        router: HybridModelRouter,
    ) -> dict[str, Any]:
        spec = next((m for m in config.LOCAL_LLM_CATALOG if m.id == model_id), None)
        if spec is None:
            return {"status": "skipped", "reason": f"Unknown model id: {model_id}"}

        model_path = _resolve_model_file(models_dir, spec.filename)
        if model_path is None:
            return {"status": "missing_model", "reason": f"{spec.filename} not found"}

        health = await router.check_local_llm_health()
        if health["status"] == "loading":
            loading_url = str(health["url"])
            wait_deadline = time.monotonic() + 240.0
            async with httpx.AsyncClient(timeout=2.0) as client:
                while time.monotonic() < wait_deadline:
                    try:
                        resp = await client.get(f"{loading_url}/models")
                        if resp.status_code == 200:
                            data = resp.json().get("data") or []
                            ids = [str(m.get("id", "")) for m in data if m.get("id")]
                            router.llama_url = loading_url
                            return {
                                "status": "reused" if health.get("shared") else "running",
                                "url": loading_url,
                                "model": ids[0] if ids else model_id,
                            }
                        if resp.status_code != 503:
                            break
                    except httpx.ConnectError:
                        break
                    except Exception:
                        pass
                    await asyncio.sleep(1.0)
            health = await router.check_local_llm_health()

        if health["status"] == "ready":
            active_models = [str(m).lower() for m in health.get("models") or []]
            owned_pid = config.read_owned_pid("llama")
            if owned_pid is None or not config.is_pid_alive(owned_pid):
                # Unowned compatible server (e.g. EchoLearning) -> reuse read-only
                if any("qwen" in m for m in active_models):
                    router.llama_url = str(health["url"])
                    return {"status": "reused", "url": health["url"], "model": health.get("active_model")}
            else:
                # Owned by VoiceNoteTaker -> reuse if same model_id, else restart with requested model
                if any(model_id.lower() in m for m in active_models):
                    router.llama_url = str(health["url"])
                    return {"status": "running", "url": health["url"], "model": health.get("active_model") or model_id}
                _stop_owned_process("llama")

        llama_bin = _find_llama_bin()
        if not llama_bin:
            return {"status": "missing_binary", "reason": "llama-server executable not found"}

        target_port = config.LLAMA_DEFAULT_PORT
        if config.is_port_in_use(target_port):
            target_port = config.LLAMA_FALLBACK_PORT
            if config.is_port_in_use(target_port):
                return {"status": "port_busy", "reason": f"Ports {config.LLAMA_DEFAULT_PORT} and {config.LLAMA_FALLBACK_PORT} are busy"}

        hw = config.detect_hardware()
        ngl = "99" if hw.get("arch") == "arm64" else "0"
        threads = str(max(1, int(hw.get("physical_cores") or 6)))
        default_ctx = int(hw.get("recommended_ctx_size") or 8192)
        ctx_size = str(int(os.getenv("LLAMA_CTX_SIZE", str(default_ctx))))
        default_parallel = int(hw.get("recommended_parallel") or 2)
        parallel = str(int(os.getenv("LLAMA_PARALLEL", str(default_parallel))))

        logs_dir = config.get_logs_dir()
        logs_dir.mkdir(parents=True, exist_ok=True)
        log_handle = (logs_dir / "llama.log").open("ab")

        cmd = [
            llama_bin,
            "--model",
            str(model_path),
            "--alias",
            model_id,
            "--host",
            config.APP_HOST,
            "--port",
            str(target_port),
            "--ctx-size",
            ctx_size,
            "--parallel",
            parallel,
            "--threads",
            threads,
            "--threads-batch",
            threads,
            "--jinja",
            "--reasoning",
            "off",
            "-ngl",
            ngl,
        ]
        popen_kwargs: dict[str, Any] = {
            "stdout": log_handle,
            "stderr": subprocess.STDOUT,
        }
        if platform.system() != "Windows":
            popen_kwargs["start_new_session"] = True

        proc = subprocess.Popen(cmd, **popen_kwargs)
        log_handle.close()
        config.write_owned_pid("llama", proc.pid)

        target_url = f"http://{config.APP_HOST}:{target_port}/v1"
        deadline = time.monotonic() + 240.0
        async with httpx.AsyncClient(timeout=2.0) as client:
            while time.monotonic() < deadline:
                if proc.poll() is not None:
                    config.clear_owned_pid("llama")
                    return {"status": "failed", "reason": "llama-server exited during startup (check logs/llama.log)"}
                try:
                    resp = await client.get(f"{target_url}/models")
                    if resp.status_code == 200:
                        router.llama_url = target_url
                        return {"status": "started", "url": target_url, "model": model_id, "pid": proc.pid}
                except Exception:
                    pass
                await asyncio.sleep(0.5)

        return {"status": "starting", "url": target_url, "model": model_id, "pid": proc.pid}

    async def _ensure_whisper(
        self,
        models_dir: Path,
        router: HybridModelRouter,
    ) -> dict[str, Any]:
        health = await router.check_whisper_health()
        if health["status"] == "loading":
            loading_url = str(health["url"])
            wait_deadline = time.monotonic() + 60.0
            async with httpx.AsyncClient(timeout=1.5) as client:
                while time.monotonic() < wait_deadline:
                    try:
                        resp = await client.get(f"{loading_url}/")
                        if resp.status_code < 500:
                            router.whisper_url = loading_url
                            return {
                                "status": "reused" if health.get("shared") else "running",
                                "url": loading_url,
                            }
                        if resp.status_code != 503:
                            break
                    except httpx.ConnectError:
                        break
                    except Exception:
                        pass
                    await asyncio.sleep(0.5)
            health = await router.check_whisper_health()

        if health["status"] == "ready":
            router.whisper_url = str(health["url"])
            return {"status": "reused" if health.get("shared") else "running", "url": health["url"]}

        model_path = _resolve_model_file(models_dir, "ggml-large-v3-turbo.bin")
        if model_path is None:
            return {"status": "missing_model", "reason": "ggml-large-v3-turbo.bin not found"}

        whisper_bin = _find_whisper_bin()
        if not whisper_bin:
            return {"status": "missing_binary", "reason": "whisper-server executable not found"}

        target_port = config.WHISPER_SAFE_PORT
        if config.is_port_in_use(target_port):
            return {"status": "port_busy", "reason": f"Port {target_port} is busy"}

        hw = config.detect_hardware()
        threads = str(max(1, int(hw.get("physical_cores") or 6)))
        logs_dir = config.get_logs_dir()
        logs_dir.mkdir(parents=True, exist_ok=True)
        log_handle = (logs_dir / "whisper.log").open("ab")

        cmd = [
            whisper_bin,
            "--model",
            str(model_path),
            "--host",
            config.APP_HOST,
            "--port",
            str(target_port),
            "--inference-path",
            "/v1/audio/transcriptions",
            "--threads",
            threads,
            "--max-context",
            "0",
            "--entropy-thold",
            "2.20",
            "--suppress-nst",
        ]
        popen_kwargs: dict[str, Any] = {
            "stdout": log_handle,
            "stderr": subprocess.STDOUT,
        }
        if platform.system() != "Windows":
            popen_kwargs["start_new_session"] = True

        proc = subprocess.Popen(cmd, **popen_kwargs)
        log_handle.close()
        config.write_owned_pid("whisper", proc.pid)

        target_url = f"http://{config.APP_HOST}:{target_port}"
        deadline = time.monotonic() + 30.0
        async with httpx.AsyncClient(timeout=1.5) as client:
            while time.monotonic() < deadline:
                if proc.poll() is not None:
                    config.clear_owned_pid("whisper")
                    return {"status": "failed", "reason": "whisper-server exited during startup (check logs/whisper.log)"}
                try:
                    resp = await client.get(f"{target_url}/")
                    if resp.status_code < 500:
                        router.whisper_url = target_url
                        return {"status": "started", "url": target_url, "pid": proc.pid}
                except Exception:
                    pass
                await asyncio.sleep(0.4)

        return {"status": "starting", "url": target_url, "pid": proc.pid}
