"""Speech-to-text client routing to local whisper-server or Google Gemini BYOK."""

from __future__ import annotations

import asyncio
import logging
import mimetypes
from pathlib import Path

import httpx
from google import genai
from google.genai import errors as genai_errors
from google.genai import types

from .. import config
from ..models.router import (
    HybridModelRouter,
    NoticeCallback,
    describe_cloud_error_reason,
    extract_quota_info_from_error,
    is_retryable_cloud_error,
    record_quota_if_present,
)
from .chinese import normalize_chinese_script
from .chunker import compress_audio_for_cloud

logger = logging.getLogger("voicenotetaker.audio.stt")

LOCAL_WHISPER_TIMEOUT_SECONDS = 300.0
MAX_SHORT_RETRY_DELAY_SECONDS = 15.0

WHISPER_LANG_MAP = {
    "en": "en",
    "ja": "ja",
    "zh-Hant": "zh",
    "zh-Hans": "zh",
}

LANGUAGE_PROMPTS = {
    "en": "Transcribe accurately in English. Return ONLY the spoken words with natural punctuation.",
    "ja": "日本語で正確に文字起こししてください。話された言葉のみを返してください。",
    "zh-Hant": "請使用繁體中文精確轉錄以下語音內容，僅輸出逐字稿文字。",
    "zh-Hans": "请使用简体中文精确转录以下语音内容，仅输出逐字稿文字。",
}


def _extract_response_text(response: types.GenerateContentResponse) -> str:
    """Extracts text parts cleanly without triggering SDK non-text part warnings."""
    pieces: list[str] = []
    for cand in getattr(response, "candidates", None) or []:
        content = getattr(cand, "content", None)
        for part in getattr(content, "parts", None) or []:
            text = getattr(part, "text", None)
            if text:
                pieces.append(str(text))
    if pieces:
        return "".join(pieces).strip()
    return (getattr(response, "text", None) or "").strip()


async def _transcribe_local_whisper(
    audio_path: Path,
    language: str,
    router: HybridModelRouter,
    *,
    prompt_hint: str = "",
) -> str:
    """Transcribes one audio chunk strictly via local whisper-server (never contacts Gemini)."""
    whisper_lang = WHISPER_LANG_MAP.get(language, "en")
    prompt = prompt_hint.strip() or LANGUAGE_PROMPTS.get(language, "")
    mime_type = mimetypes.guess_type(audio_path.name)[0] or "audio/wav"
    data = {
        "language": whisper_lang,
        "response_format": "json",
        "temperature": "0.0",
    }
    if prompt:
        data["prompt"] = prompt

    last_exc: Exception | None = None
    for attempt in range(2):
        try:
            async with httpx.AsyncClient(timeout=LOCAL_WHISPER_TIMEOUT_SECONDS) as client:
                with audio_path.open("rb") as fh:
                    files = {"file": (audio_path.name, fh, mime_type)}
                    resp = await client.post(
                        f"{router.whisper_url}/v1/audio/transcriptions",
                        data=data,
                        files=files,
                    )
                    resp.raise_for_status()
                    payload = resp.json()
            raw_text = str(payload.get("text", "")).strip()
            return normalize_chinese_script(raw_text, language)
        except (httpx.ConnectError, httpx.ReadError, httpx.RemoteProtocolError) as exc:
            last_exc = exc
            is_managed_port = (
                f":{config.WHISPER_SAFE_PORT}" in router.whisper_url
                or f":{config.WHISPER_SHARED_PORT}" in router.whisper_url
            )
            if attempt == 0 and is_managed_port:
                logger.warning("Local whisper-server unreachable at %s; attempting self-heal.", router.whisper_url)
                try:
                    await router.ensure_local_ready_for_fallback("transcription")
                    continue
                except Exception:
                    pass
            raise
    assert last_exc is not None
    raise last_exc


async def transcribe_audio_file(
    audio_path: Path,
    language: str,
    router: HybridModelRouter,
    *,
    prompt_hint: str = "",
    provider_override: str | None = None,
    notice_cb: NoticeCallback | None = None,
) -> str:
    """Transcribes one audio file/chunk via local whisper-server or Gemini BYOK.

    Enforces strict one-way Cloud->Local fallback: Local Mode never falls back to Gemini.
    """
    if not audio_path.is_file():
        raise FileNotFoundError(f"Audio clip not found: {audio_path}")

    route = router.resolve_route("transcription", provider_override=provider_override)
    if route.provider == "local":
        return await _transcribe_local_whisper(
            audio_path,
            language,
            router,
            prompt_hint=prompt_hint,
        )

    router.ensure_cloud_allowed("transcription", provider_override=provider_override)
    api_key = config.get_gemini_api_key()
    genai_client = genai.Client(
        api_key=api_key,
        http_options=types.HttpOptions(api_version="v1beta", timeout=120_000),
    )

    upload_path, mime_type, is_temp = compress_audio_for_cloud(audio_path)
    try:
        audio_bytes = upload_path.read_bytes()
    finally:
        if is_temp:
            upload_path.unlink(missing_ok=True)

    instruction = LANGUAGE_PROMPTS.get(language, "Transcribe accurately. Return ONLY spoken words.")
    if prompt_hint.strip():
        instruction = f"{instruction}\nContext hint: {prompt_hint.strip()}"

    contents = [
        types.Content(
            role="user",
            parts=[
                types.Part.from_bytes(data=audio_bytes, mime_type=mime_type),
                types.Part.from_text(text=instruction),
            ],
        )
    ]

    settings = config.load_settings(include_model_status=False)
    auto_fallback = bool(settings.get("auto_fallback_to_local", True))

    async def _call_gemini(model_name: str) -> types.GenerateContentResponse:
        return await genai_client.aio.models.generate_content(
            model=model_name,
            contents=contents,
            config=types.GenerateContentConfig(temperature=0.0),
        )

    try:
        try:
            response = await _call_gemini(route.model)
        except genai_errors.ClientError as exc:
            if exc.code == 404 and route.model != "gemini-3.5-flash":
                response = await _call_gemini("gemini-3.5-flash")
            else:
                raise
    except Exception as exc:
        if not is_retryable_cloud_error(exc):
            raise
        quota_info = record_quota_if_present(exc, is_stt=True)
        retry_delay = quota_info.get("retry_delay_seconds") or extract_quota_info_from_error(exc).get("retry_delay_seconds")

        # When not falling back to local, honor a short server-requested retryDelay once.
        if (
            not auto_fallback
            and isinstance(retry_delay, (int, float))
            and 0.0 < float(retry_delay) <= MAX_SHORT_RETRY_DELAY_SECONDS
        ):
            logger.info("Sleeping %.1fs for Gemini RetryInfo before retrying STT chunk.", retry_delay)
            await asyncio.sleep(float(retry_delay))
            response = await _call_gemini(route.model)
        elif auto_fallback:
            reason = describe_cloud_error_reason(exc)
            logger.warning("Gemini STT failed (%s); falling back to local whisper-server.", reason)
            await router.ensure_local_ready_for_fallback("transcription")
            await router.emit_notice(
                notice_cb,
                "transcription",
                reason,
                f"Gemini STT returned {reason.replace('_', ' ')} — automatically switched this chunk to Local Whisper.",
            )
            return await _transcribe_local_whisper(
                audio_path,
                language,
                router,
                prompt_hint=prompt_hint,
            )
        else:
            raise

    raw_text = _extract_response_text(response)
    return normalize_chinese_script(raw_text, language)
