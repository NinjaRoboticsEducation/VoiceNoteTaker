"""Hybrid ADK 2.x Model Router (Local llama.cpp/Whisper + Google Gemini BYOK only)."""

from __future__ import annotations

import json
import logging
import os
import re
import time
from collections.abc import AsyncGenerator, Awaitable, Callable
from dataclasses import dataclass
from typing import Any

import httpx
from google import genai
from google.adk.models.base_llm import BaseLlm
from google.adk.models.google_llm import Gemini
from google.adk.models.lite_llm import LiteLlm
from google.adk.models.llm_request import LlmRequest
from google.adk.models.llm_response import LlmResponse
from google.genai import errors as genai_errors
from google.genai import types
from pydantic import ConfigDict, Field

from .. import config

logger = logging.getLogger("voicenotetaker.router")

NoticeCallback = Callable[[dict[str, Any]], Awaitable[None]]

_RETRY_DELAY_RE = re.compile(r"retryDelay['\"]?\s*[:=]\s*['\"]?([0-9]+(?:\.[0-9]+)?)s", re.IGNORECASE)
_QUOTA_VALUE_RE = re.compile(r"quotaValue['\"]?\s*[:=]\s*['\"]?([0-9]+)", re.IGNORECASE)
_RETRYABLE_STATUS_CODES = {429, 500, 502, 503, 504}


class LocalNetworkViolationError(RuntimeError):
    """Raised when a cloud call is attempted while task/app is locked to Local Mode."""


class ContextLengthExceededError(RuntimeError):
    """Raised when a local llama-server or Gemini request exceeds model context limits."""


def is_context_length_exceeded_error(exc: BaseException, response_text: str = "") -> bool:
    """Detects llama.cpp HTTP 400 context overflow and Gemini INVALID_ARGUMENT token-limit errors."""
    if isinstance(exc, ContextLengthExceededError):
        return True
    combined = f"{exc} {response_text}".lower()
    if "exceeds the available context size" in combined:
        return True
    if "context size" in combined and ("exceed" in combined or "too long" in combined):
        return True
    if "maximum number of tokens" in combined or "token limit" in combined:
        return True
    if "input token count" in combined and "exceed" in combined:
        return True
    if "context length" in combined and ("exceed" in combined or "limit" in combined):
        return True
    if "prompt is too long" in combined:
        return True
    return False


@dataclass(frozen=True)
class RouteDecision:
    """Resolved provider and model details for a specific task."""

    task: config.TaskName
    provider: str
    model: str
    endpoint_url: str | None = None


def build_fallback_notice(task: str, reason: str, message: str) -> dict[str, Any]:
    """Builds the shared SSE notice payload for automatic Cloud->Local fallback."""
    return {
        "event": "notice",
        "code": "cloud_fallback_local",
        "task": task,
        "reason": reason,
        "message": message,
    }


def _iter_error_dicts(details: Any) -> list[dict[str, Any]]:
    items: list[dict[str, Any]] = []
    if isinstance(details, dict):
        items.append(details)
        nested_err = details.get("error")
        if isinstance(nested_err, dict):
            items.append(nested_err)
            sub = nested_err.get("details")
            if isinstance(sub, list):
                items.extend(x for x in sub if isinstance(x, dict))
        sub = details.get("details")
        if isinstance(sub, list):
            items.extend(x for x in sub if isinstance(x, dict))
    elif isinstance(details, list):
        items.extend(x for x in details if isinstance(x, dict))
    return items


def _parse_delay_seconds(raw: Any) -> float | None:
    if isinstance(raw, (int, float)) and not isinstance(raw, bool):
        return max(0.0, float(raw))
    if isinstance(raw, str):
        text = raw.strip().lower()
        if text.endswith("s"):
            text = text[:-1]
        try:
            return max(0.0, float(text))
        except ValueError:
            return None
    return None


def extract_quota_info_from_error(exc: BaseException) -> dict[str, Any]:
    """Parses Gemini 429 QuotaFailure and RetryInfo metadata from SDK exceptions."""
    text = str(exc)
    lower = text.lower()
    detected_tier: str | None = None
    detected_tpm: int | None = None
    retry_delay_seconds: float | None = None
    quota_id: str | None = None

    raw_details = getattr(exc, "details", None)
    for item in _iter_error_dicts(raw_details):
        violations = item.get("violations")
        if isinstance(violations, list):
            for viol in violations:
                if not isinstance(viol, dict):
                    continue
                qid = str(viol.get("quotaId") or "")
                qmetric = str(viol.get("quotaMetric") or "")
                if qid and quota_id is None:
                    quota_id = qid
                if "freetier" in qid.lower() or "free_tier" in qmetric.lower():
                    detected_tier = "free"
                qval = viol.get("quotaValue")
                if qval is not None:
                    try:
                        parsed_val = int(str(qval).strip())
                        if parsed_val > 0 and (
                            "token" in qid.lower()
                            or "token" in qmetric.lower()
                            or detected_tpm is None
                        ):
                            detected_tpm = parsed_val
                    except ValueError:
                        pass
        if "retryDelay" in item:
            delay = _parse_delay_seconds(item.get("retryDelay"))
            if delay is not None:
                retry_delay_seconds = delay

    if detected_tier is None and ("freetier" in lower or "free_tier" in lower):
        detected_tier = "free"

    if detected_tpm is None:
        qval_match = _QUOTA_VALUE_RE.search(text)
        if qval_match:
            try:
                parsed = int(qval_match.group(1))
                if parsed > 0:
                    detected_tpm = parsed
            except ValueError:
                pass

    if retry_delay_seconds is None:
        delay_match = _RETRY_DELAY_RE.search(text)
        if delay_match:
            try:
                retry_delay_seconds = float(delay_match.group(1))
            except ValueError:
                pass

    return {
        "detected_tier": detected_tier,
        "detected_stt_tpm": detected_tpm,
        "retry_delay_seconds": retry_delay_seconds,
        "quota_id": quota_id,
    }


def record_quota_if_present(exc: BaseException, *, is_stt: bool = False) -> dict[str, Any]:
    """Extracts and persists Gemini FreeTier / TPM quota telemetry when present."""
    info = extract_quota_info_from_error(exc)
    if info["detected_tier"] == "free" or (is_stt and info["detected_stt_tpm"]):
        config.record_gemini_quota_event(
            detected_tier=info["detected_tier"] or "free",
            detected_stt_tpm=info["detected_stt_tpm"] if is_stt else None,
        )
    return info


def describe_cloud_error_reason(exc: BaseException) -> str:
    """Returns a concise human-readable reason string for fallback notices."""
    code = getattr(exc, "code", None)
    text = str(exc)
    lower = text.lower()
    if code == 429 or "429" in text or "resource_exhausted" in lower:
        return "rate_limit_429"
    if code == 503 or "503" in text or "unavailable" in lower:
        return "service_unavailable_503"
    if isinstance(exc, (TimeoutError, httpx.TimeoutException)) or "timeout" in lower:
        return "timeout"
    if isinstance(exc, (httpx.ConnectError, ConnectionError)) or "connect" in lower:
        return "network_error"
    return f"cloud_error_{code}" if code else "cloud_error"


def is_retryable_cloud_error(exc: BaseException) -> bool:
    """Returns True for transient Cloud errors eligible for Cloud->Local fallback."""
    if isinstance(exc, (LocalNetworkViolationError, ContextLengthExceededError)):
        return False
    code = getattr(exc, "code", None)
    if isinstance(code, int) and code in _RETRYABLE_STATUS_CODES:
        return True
    if isinstance(
        exc,
        (
            TimeoutError,
            httpx.TimeoutException,
            httpx.ConnectError,
            httpx.RemoteProtocolError,
            httpx.NetworkError,
            ConnectionError,
        ),
    ):
        return True
    if isinstance(exc, genai_errors.APIError) and getattr(exc, "code", None) in _RETRYABLE_STATUS_CODES:
        return True
    text = str(exc).lower()
    return any(
        token in text
        for token in (
            "429",
            "resource_exhausted",
            "503",
            "unavailable",
            "504",
            "deadline_exceeded",
            "timed out",
            "timeout",
            "connection refused",
            "connecterror",
        )
    )


def _is_loading_response(resp: httpx.Response) -> bool:
    if resp.status_code == 503:
        return True
    try:
        body = resp.text.lower()
        return "loading" in body and ("model" in body or "status" in body)
    except Exception:
        return False


class ResilientFallbackLlm(BaseLlm):
    """ADK 2.x BaseLlm wrapper enforcing strict one-way Cloud->Local fallback.

    Never allows Local->Cloud fallback; only falls back from Cloud Gemini to local
    llama-server on 429/503/Timeout/ConnectError when auto_fallback_to_local is True.
    """

    model_config = ConfigDict(arbitrary_types_allowed=True)

    primary: BaseLlm
    router: Any = Field(exclude=True)
    task: str
    temperature: float = 0.2
    notice_cb: Any = Field(default=None, exclude=True)
    allow_local_fallback: bool = True

    async def generate_content_async(
        self, llm_request: LlmRequest, stream: bool = False
    ) -> AsyncGenerator[LlmResponse, None]:
        emitted_any = False
        try:
            async for resp in self.primary.generate_content_async(llm_request, stream=stream):
                emitted_any = True
                yield resp
            return
        except Exception as exc:
            if not self.allow_local_fallback or not is_retryable_cloud_error(exc):
                raise
            is_stt = self.task == "transcription"
            record_quota_if_present(exc, is_stt=is_stt)
            settings = config.load_settings(include_model_status=False)
            if not bool(settings.get("auto_fallback_to_local", True)):
                raise

            reason = describe_cloud_error_reason(exc)
            logger.warning(
                "Cloud task '%s' hit %s (%s); falling back to local llama-server (emitted_any=%s).",
                self.task,
                reason,
                exc,
                emitted_any,
            )
            local_health = await self.router.ensure_local_ready_for_fallback(self.task)
            local_alias = str(
                local_health.get("active_model")
                or settings.get("local_llm_tier")
                or config.LLAMA_MODEL_NAME
            )
            msg = (
                f"Gemini returned {reason.replace('_', ' ')} — "
                f"automatically switched '{self.task}' to Local AI ({local_alias})."
            )
            await self.router.emit_notice(self.notice_cb, self.task, reason, msg)

            local_llm = LiteLlm(
                model=f"openai/{local_alias}",
                api_base=self.router.llama_url,
                api_key="local-adk-no-key",
                temperature=self.temperature,
                timeout=1800.0,
                extra_body={"chat_template_kwargs": {"enable_thinking": False}},
            )
            async for resp in local_llm.generate_content_async(llm_request, stream=stream):
                yield resp


class HybridModelRouter:
    """Routes ADK 2.x agent and media tasks between local servers and Google Gemini BYOK."""

    def __init__(
        self,
        *,
        llama_url: str | None = None,
        whisper_url: str | None = None,
        teleprompter_whisper_url: str | None = None,
        server_manager: Any | None = None,
        notice_callback: NoticeCallback | None = None,
    ) -> None:
        self.llama_url = (llama_url or os.getenv("LLAMA_SERVER_URL") or config.LLAMA_SERVER_URL).rstrip("/")
        self.whisper_url = (whisper_url or os.getenv("WHISPER_SERVER_URL") or config.WHISPER_SERVER_URL).rstrip("/")
        self.teleprompter_whisper_url = (
            teleprompter_whisper_url
            or os.getenv("TELEPROMPTER_WHISPER_URL")
            or config.TELEPROMPTER_WHISPER_URL
        ).rstrip("/")
        self._server_manager = server_manager
        self._notice_callback = notice_callback
        self._active_local_model: str | None = None
        self._cached_slot_ctx: tuple[float, int | None] = (0.0, None)

    async def get_local_slot_ctx_size(self, *, ttl_seconds: float = 30.0) -> int | None:
        """Probes llama-server /props (cached briefly) to discover active per-slot context size."""
        now = time.monotonic()
        cached_at, cached_val = self._cached_slot_ctx
        if cached_at > 0.0 and (now - cached_at) < ttl_seconds:
            return cached_val

        base_url = self.llama_url.rstrip("/")
        if base_url.endswith("/v1"):
            base_url = base_url[:-3].rstrip("/")
        slot_ctx: int | None = None
        try:
            async with httpx.AsyncClient(timeout=1.5) as client:
                resp = await client.get(f"{base_url}/props")
                if resp.status_code == 200:
                    data = resp.json()
                    if isinstance(data, dict):
                        gen = data.get("default_generation_settings")
                        raw_ctx = None
                        if isinstance(gen, dict):
                            raw_ctx = gen.get("n_ctx") or gen.get("n_ctx_slot")
                        if raw_ctx is None:
                            raw_ctx = data.get("n_ctx_slot") or data.get("n_ctx")
                        if isinstance(raw_ctx, (int, float)) and int(raw_ctx) > 0:
                            slot_ctx = int(raw_ctx)
        except Exception:
            slot_ctx = None

        self._cached_slot_ctx = (now, slot_ctx)
        return slot_ctx

    async def emit_notice(
        self,
        callback: NoticeCallback | None,
        task: str,
        reason: str,
        message: str,
    ) -> None:
        """Emits a structured Cloud->Local fallback notice if a callback is attached."""
        payload = build_fallback_notice(task, reason, message)
        target = callback or self._notice_callback
        if target is not None:
            await target(payload)

    def _get_server_manager(self) -> Any:
        if self._server_manager is None:
            from .server_manager import LocalServerManager

            self._server_manager = LocalServerManager()
        return self._server_manager

    def resolve_route(
        self,
        task: config.TaskName,
        *,
        provider_override: str | None = None,
    ) -> RouteDecision:
        """Resolves provider and model ID for a task from settings.json or explicit override."""
        settings = config.load_settings(include_model_status=False)
        ai_mode = str(settings.get("ai_mode", "local")).lower()
        routing = settings.get("task_routing", {})
        local_tier = str(settings.get("local_llm_tier", config.DEFAULT_LOCAL_LLM_ID))
        entry = routing.get(task) or {"provider": "local", "model": local_tier}
        provider = str(entry.get("provider", "local")).lower()
        model = str(entry.get("model", local_tier))

        override = provider_override.strip().lower() if isinstance(provider_override, str) and provider_override.strip() else None
        if override is not None:
            if override not in {"local", "gemini"}:
                raise ValueError(f"Unsupported provider_override '{override}'. Expected 'local' or 'gemini'.")
            provider = override
            if override == "local":
                if task == "transcription":
                    model = "whisper-large-v3-turbo"
                elif task == "teleprompter":
                    model = "whisper-tiny"
                else:
                    model = local_tier
            elif override == "gemini" and str(entry.get("provider", "")).lower() != "gemini":
                model = config.AVAILABLE_GEMINI_MODELS[task][0]
        elif ai_mode == "local" and provider != "local":
            # Strict privacy lock when ai_mode == "local" with no explicit per-step override.
            provider = "local"
            if task == "transcription":
                model = "whisper-large-v3-turbo"
            elif task == "teleprompter":
                model = "whisper-tiny"
            else:
                model = local_tier

        if provider not in {"local", "gemini"}:
            raise ValueError(f"Unsupported provider '{provider}'. Only 'local' and 'gemini' are allowed.")

        endpoint: str | None = None
        if provider == "local":
            if task == "transcription":
                endpoint = self.whisper_url
            elif task == "teleprompter":
                endpoint = self.teleprompter_whisper_url
            else:
                endpoint = self.llama_url

        return RouteDecision(task=task, provider=provider, model=model, endpoint_url=endpoint)

    def ensure_cloud_allowed(
        self,
        task: config.TaskName,
        *,
        provider_override: str | None = None,
    ) -> RouteDecision:
        """Validates that cloud mode and Gemini API key are configured before external calls."""
        settings = config.load_settings(include_model_status=False)
        override = provider_override.strip().lower() if isinstance(provider_override, str) and provider_override.strip() else None
        if override == "local":
            raise LocalNetworkViolationError(
                f"Task '{task}' is locked to local via provider_override='local'; external Gemini call blocked."
            )
        if settings.get("ai_mode") == "local" and override != "gemini":
            raise LocalNetworkViolationError(
                f"Task '{task}' cannot contact external APIs while ai_mode='local'."
            )
        route = self.resolve_route(task, provider_override=override)
        if route.provider != "gemini":
            raise LocalNetworkViolationError(
                f"Task '{task}' is configured for local provider; external Gemini call blocked."
            )
        if not config.get_gemini_api_key():
            raise ValueError("Google Gemini API key is not configured. Add your key in Settings.")
        return route

    async def resolve_active_local_model(self, fallback_model: str | None = None) -> str:
        """Returns the live model alias reported by llama-server /v1/models when reachable."""
        health = await self.check_local_llm_health()
        if health["status"] == "ready" and health.get("active_model"):
            return str(health["active_model"])
        return self._active_local_model or fallback_model or config.LLAMA_MODEL_NAME

    async def ensure_local_ready_for_fallback(self, task: config.TaskName | str) -> dict[str, Any]:
        """Ensures the appropriate local server is ready, auto-starting if local models exist."""
        is_stt = task == "transcription"
        if is_stt:
            health = await self.check_whisper_health()
        else:
            health = await self.check_local_llm_health()

        if health["status"] == "ready":
            return health

        settings = config.load_settings(include_model_status=False)
        model_id = str(settings.get("local_llm_tier") or config.DEFAULT_LOCAL_LLM_ID)
        models_dir = config.get_models_dir(
            use_shared_override=bool(settings.get("use_shared_echolearning_models", False))
        )
        manager = self._get_server_manager()
        try:
            start_res = await manager.ensure_local_servers(model_id, models_dir, self)
        except Exception as exc:
            logger.warning("Local server auto-start failed during fallback for '%s': %s", task, exc)
            start_res = {}

        if is_stt:
            health = await self.check_whisper_health()
            sub = start_res.get("whisper", {}) if isinstance(start_res, dict) else {}
        else:
            health = await self.check_local_llm_health()
            sub = start_res.get("llama", {}) if isinstance(start_res, dict) else {}

        if health["status"] == "ready":
            return health

        reason = sub.get("reason") or sub.get("status") or health["status"]
        raise RuntimeError(
            f"Cloud AI unavailable and local server could not be reached ({reason}). "
            "Retry shortly or install Local Fallback Models in Settings."
        )

    def get_adk_model(
        self,
        task: config.TaskName,
        *,
        temperature: float = 0.2,
        provider_override: str | None = None,
    ) -> BaseLlm:
        """Builds an ADK 2.x BaseLlm (LiteLlm for local llama.cpp or Gemini for BYOK)."""
        route = self.resolve_route(task, provider_override=provider_override)
        if route.provider == "local":
            alias = self._active_local_model or route.model or config.LLAMA_MODEL_NAME
            return LiteLlm(
                model=f"openai/{alias}",
                api_base=self.llama_url,
                api_key="local-adk-no-key",
                temperature=temperature,
                timeout=1800.0,
                extra_body={"chat_template_kwargs": {"enable_thinking": False}},
            )

        self.ensure_cloud_allowed(task, provider_override=provider_override)
        api_key = config.get_gemini_api_key()
        return Gemini(
            model=route.model,
            retry_options=types.HttpRetryOptions(
                attempts=2,
                initial_delay=1.0,
                max_delay=6.0,
            ),
            client_kwargs={
                "api_key": api_key,
                "http_options": types.HttpOptions(api_version="v1beta", timeout=120_000),
            },
        )

    def get_resilient_adk_model(
        self,
        task: config.TaskName,
        *,
        temperature: float = 0.2,
        provider_override: str | None = None,
        notice_cb: NoticeCallback | None = None,
    ) -> BaseLlm:
        """Builds a BaseLlm with strict one-way Cloud->Local fallback when routed to Gemini."""
        route = self.resolve_route(task, provider_override=provider_override)
        base_model = self.get_adk_model(
            task,
            temperature=temperature,
            provider_override=provider_override,
        )
        if route.provider == "local":
            # Strictly air-gapped: never wrap local in a cloud-capable fallback.
            return base_model
        return ResilientFallbackLlm(
            model=route.model,
            primary=base_model,
            router=self,
            task=task,
            temperature=temperature,
            notice_cb=notice_cb,
            allow_local_fallback=True,
        )

    async def _local_generate_text(
        self,
        task: config.TaskName,
        system_prompt: str,
        user_prompt: str,
        *,
        temperature: float,
        preferred_model: str | None = None,
    ) -> str:
        """Calls local llama-server with dynamic alias binding and one self-heal retry."""
        last_exc: Exception | None = None
        for attempt in range(2):
            alias = await self.resolve_active_local_model(preferred_model)
            payload = {
                "model": alias,
                "messages": [
                    {"role": "system", "content": system_prompt},
                    {"role": "user", "content": user_prompt},
                ],
                "temperature": temperature,
                "chat_template_kwargs": {"enable_thinking": False},
            }
            try:
                async with httpx.AsyncClient(
                    timeout=httpx.Timeout(connect=10.0, read=900.0, write=60.0, pool=10.0)
                ) as client:
                    resp = await client.post(f"{self.llama_url}/chat/completions", json=payload)
                    if resp.status_code == 400:
                        body_text = resp.text
                        if is_context_length_exceeded_error(
                            RuntimeError(body_text), body_text
                        ):
                            raise ContextLengthExceededError(
                                f"Local llama-server context limit exceeded: {body_text[:400]}"
                            )
                    resp.raise_for_status()
                    data = resp.json()
                choices = data.get("choices") or []
                if not choices:
                    return ""
                return str(choices[0].get("message", {}).get("content", "")).strip()
            except (httpx.ConnectError, httpx.ReadError, httpx.RemoteProtocolError) as exc:
                last_exc = exc
                is_managed_port = (
                    f":{config.LLAMA_DEFAULT_PORT}" in self.llama_url
                    or f":{config.LLAMA_FALLBACK_PORT}" in self.llama_url
                )
                if attempt == 0 and is_managed_port:
                    logger.warning("Local llama-server disappeared on %s; attempting self-heal.", self.llama_url)
                    try:
                        await self.ensure_local_ready_for_fallback(task)
                        continue
                    except Exception:
                        pass
                raise
        assert last_exc is not None
        raise last_exc

    async def _local_stream_text(
        self,
        task: config.TaskName,
        system_prompt: str,
        user_prompt: str,
        *,
        temperature: float,
        preferred_model: str | None = None,
    ) -> AsyncGenerator[str, None]:
        """Streams response tokens from local llama-server SSE with self-heal retry before first token."""
        for attempt in range(2):
            alias = await self.resolve_active_local_model(preferred_model)
            payload = {
                "model": alias,
                "messages": [
                    {"role": "system", "content": system_prompt},
                    {"role": "user", "content": user_prompt},
                ],
                "temperature": temperature,
                "stream": True,
                "chat_template_kwargs": {"enable_thinking": False},
            }
            yielded_any = False
            try:
                async with httpx.AsyncClient(
                    timeout=httpx.Timeout(connect=10.0, read=900.0, write=60.0, pool=10.0)
                ) as client:
                    async with client.stream(
                        "POST", f"{self.llama_url}/chat/completions", json=payload
                    ) as resp:
                        if resp.status_code == 400:
                            err_bytes = await resp.aread()
                            err_text = err_bytes.decode("utf-8", errors="replace")
                            if is_context_length_exceeded_error(
                                RuntimeError(err_text), err_text
                            ):
                                raise ContextLengthExceededError(
                                    f"Local llama-server context limit exceeded: {err_text[:400]}"
                                )
                        resp.raise_for_status()
                        async for line in resp.aiter_lines():
                            if not line.startswith("data:"):
                                continue
                            raw = line[5:].strip()
                            if raw == "[DONE]":
                                break
                            try:
                                chunk = json.loads(raw)
                                delta = (chunk.get("choices") or [{}])[0].get("delta", {}).get("content")
                                if delta:
                                    yielded_any = True
                                    yield str(delta)
                            except Exception:
                                continue
                return
            except (httpx.ConnectError, httpx.ReadError, httpx.RemoteProtocolError):
                is_managed_port = (
                    f":{config.LLAMA_DEFAULT_PORT}" in self.llama_url
                    or f":{config.LLAMA_FALLBACK_PORT}" in self.llama_url
                )
                if attempt == 0 and not yielded_any and is_managed_port:
                    logger.warning("Local llama-server stream disconnected on %s; attempting self-heal.", self.llama_url)
                    try:
                        await self.ensure_local_ready_for_fallback(task)
                        continue
                    except Exception:
                        pass
                raise

    async def generate_text(
        self,
        task: config.TaskName,
        system_prompt: str,
        user_prompt: str,
        *,
        temperature: float = 0.2,
        provider_override: str | None = None,
        notice_cb: NoticeCallback | None = None,
    ) -> str:
        """Generates a single text response via active local llama-server or Gemini BYOK."""
        route = self.resolve_route(task, provider_override=provider_override)
        if route.provider == "local":
            return await self._local_generate_text(
                task,
                system_prompt,
                user_prompt,
                temperature=temperature,
                preferred_model=route.model,
            )

        self.ensure_cloud_allowed(task, provider_override=provider_override)
        api_key = config.get_gemini_api_key()
        try:
            genai_client = genai.Client(
                api_key=api_key,
                http_options=types.HttpOptions(api_version="v1beta", timeout=120_000),
            )
            response = await genai_client.aio.models.generate_content(
                model=route.model,
                contents=user_prompt,
                config=types.GenerateContentConfig(
                    system_instruction=system_prompt,
                    temperature=temperature,
                ),
            )
            return (response.text or "").strip()
        except Exception as exc:
            if is_context_length_exceeded_error(exc):
                raise ContextLengthExceededError(
                    f"Model context limit exceeded: {exc}"
                ) from exc
            if not is_retryable_cloud_error(exc):
                raise
            record_quota_if_present(exc, is_stt=False)
            settings = config.load_settings(include_model_status=False)
            if not bool(settings.get("auto_fallback_to_local", True)):
                raise
            reason = describe_cloud_error_reason(exc)
            logger.warning("Cloud generate_text('%s') failed (%s); falling back to local.", task, reason)
            health = await self.ensure_local_ready_for_fallback(task)
            alias = str(health.get("active_model") or settings.get("local_llm_tier") or config.LLAMA_MODEL_NAME)
            await self.emit_notice(
                notice_cb,
                task,
                reason,
                f"Gemini returned {reason.replace('_', ' ')} — automatically switched '{task}' to Local AI ({alias}).",
            )
            return await self._local_generate_text(
                task,
                system_prompt,
                user_prompt,
                temperature=temperature,
                preferred_model=alias,
            )

    async def stream_text(
        self,
        task: config.TaskName,
        system_prompt: str,
        user_prompt: str,
        *,
        temperature: float = 0.2,
        provider_override: str | None = None,
        notice_cb: NoticeCallback | None = None,
    ) -> AsyncGenerator[str, None]:
        """Streams response tokens from local llama-server SSE or Gemini BYOK."""
        route = self.resolve_route(task, provider_override=provider_override)
        if route.provider == "local":
            async for token in self._local_stream_text(
                task,
                system_prompt,
                user_prompt,
                temperature=temperature,
                preferred_model=route.model,
            ):
                yield token
            return

        self.ensure_cloud_allowed(task, provider_override=provider_override)
        api_key = config.get_gemini_api_key()
        yielded_any = False
        try:
            genai_client = genai.Client(
                api_key=api_key,
                http_options=types.HttpOptions(api_version="v1beta", timeout=120_000),
            )
            stream = await genai_client.aio.models.generate_content_stream(
                model=route.model,
                contents=user_prompt,
                config=types.GenerateContentConfig(
                    system_instruction=system_prompt,
                    temperature=temperature,
                ),
            )
            async for chunk in stream:
                if chunk.text:
                    yielded_any = True
                    yield chunk.text
            return
        except Exception as exc:
            if is_context_length_exceeded_error(exc):
                raise ContextLengthExceededError(
                    f"Model context limit exceeded: {exc}"
                ) from exc
            if not is_retryable_cloud_error(exc):
                raise
            record_quota_if_present(exc, is_stt=False)
            settings = config.load_settings(include_model_status=False)
            if not bool(settings.get("auto_fallback_to_local", True)):
                raise
            reason = describe_cloud_error_reason(exc)
            logger.warning(
                "Cloud stream_text('%s') failed (%s, yielded_any=%s); falling back to local.",
                task,
                reason,
                yielded_any,
            )
            health = await self.ensure_local_ready_for_fallback(task)
            alias = str(health.get("active_model") or settings.get("local_llm_tier") or config.LLAMA_MODEL_NAME)
            await self.emit_notice(
                notice_cb,
                task,
                reason,
                f"Gemini returned {reason.replace('_', ' ')} — automatically switched '{task}' to Local AI ({alias}).",
            )
            async for token in self._local_stream_text(
                task,
                system_prompt,
                user_prompt,
                temperature=temperature,
                preferred_model=alias,
            ):
                yield token

    async def check_local_llm_health(self) -> dict[str, Any]:
        """Probes local llama-server (current, :8080, :18080) distinguishing ready/loading/unavailable."""
        candidate_urls = [self.llama_url]
        primary_url = f"http://127.0.0.1:{config.LLAMA_DEFAULT_PORT}/v1"
        fallback_url = f"http://127.0.0.1:{config.LLAMA_FALLBACK_PORT}/v1"
        for url in (primary_url, fallback_url):
            if url not in candidate_urls:
                candidate_urls.append(url)

        loading_result: dict[str, Any] | None = None
        async with httpx.AsyncClient(timeout=1.5) as client:
            for url in candidate_urls:
                try:
                    resp = await client.get(f"{url}/models")
                    is_shared = (
                        f":{config.LLAMA_DEFAULT_PORT}" in url
                        and config.read_owned_pid("llama") is None
                    )
                    if resp.status_code == 200:
                        payload = resp.json()
                        data = payload.get("data") or []
                        ids = [str(item.get("id", "")) for item in data if item.get("id")]
                        active_model = ids[0] if ids else config.LLAMA_MODEL_NAME
                        self.llama_url = url
                        self._active_local_model = active_model
                        return {
                            "status": "ready",
                            "url": url,
                            "shared": is_shared,
                            "active_model": active_model,
                            "models": ids,
                        }
                    if _is_loading_response(resp) and loading_result is None:
                        self.llama_url = url
                        loading_result = {
                            "status": "loading",
                            "url": url,
                            "shared": is_shared,
                            "active_model": None,
                            "models": [],
                        }
                except Exception:
                    continue

        if loading_result is not None:
            return loading_result

        return {
            "status": "unavailable",
            "url": self.llama_url,
            "shared": False,
            "active_model": None,
            "models": [],
        }

    async def check_whisper_health(self) -> dict[str, Any]:
        """Probes studio whisper-server (current, :18081 safe port, or read-only :8081)."""
        candidate_urls = [self.whisper_url]
        safe_url = f"http://127.0.0.1:{config.WHISPER_SAFE_PORT}"
        shared_url = f"http://127.0.0.1:{config.WHISPER_SHARED_PORT}"
        for url in (safe_url, shared_url):
            if url not in candidate_urls:
                candidate_urls.append(url)

        loading_result: dict[str, Any] | None = None
        async with httpx.AsyncClient(timeout=1.5) as client:
            for url in candidate_urls:
                try:
                    resp = await client.get(f"{url}/")
                    is_shared = (
                        f":{config.WHISPER_SHARED_PORT}" in url
                        and config.read_owned_pid("whisper") is None
                    )
                    if resp.status_code < 500:
                        self.whisper_url = url
                        return {
                            "status": "ready",
                            "url": url,
                            "shared": is_shared,
                        }
                    if _is_loading_response(resp) and loading_result is None:
                        self.whisper_url = url
                        loading_result = {
                            "status": "loading",
                            "url": url,
                            "shared": is_shared,
                        }
                except Exception:
                    continue

        if loading_result is not None:
            return loading_result

        return {
            "status": "unavailable",
            "url": self.whisper_url,
            "shared": False,
        }

    async def test_gemini_connection(self, api_key: str | None = None) -> dict[str, Any]:
        """Tests a Google Gemini API key via google-genai models.list()."""
        key = (api_key or config.get_gemini_api_key()).strip()
        if not key:
            return {"ok": False, "message": "No Gemini API key provided.", "models_count": 0}
        try:
            client = genai.Client(
                api_key=key,
                http_options=types.HttpOptions(api_version="v1beta"),
            )
            pager = await client.aio.models.list()
            count = 0
            async for _ in pager:
                count += 1
                if count >= 10:
                    break
            return {
                "ok": True,
                "message": "Connected to Google Gemini API successfully.",
                "models_count": count,
            }
        except Exception as exc:
            return {
                "ok": False,
                "message": f"Gemini connection failed: {exc}",
                "models_count": 0,
            }
