"""Speech-to-text client routing to local whisper-server or Google Gemini BYOK."""

from __future__ import annotations

import mimetypes
from pathlib import Path

import httpx
from google import genai
from google.genai import types

from .. import config
from ..models.router import HybridModelRouter
from .chinese import normalize_chinese_script

WHISPER_LANG_MAP = {
    "en": "en",
    "ja": "ja",
    "zh-Hant": "zh",
    "zh-Hans": "zh",
}

LANGUAGE_PROMPTS = {
    "en": "Transcribe accurately in English.",
    "ja": "日本語で正確に文字起こししてください。",
    "zh-Hant": "請使用繁體中文精確轉錄以下語音內容。",
    "zh-Hans": "请使用简体中文精确转录以下语音内容。",
}


async def transcribe_audio_file(
    audio_path: Path,
    language: str,
    router: HybridModelRouter,
    *,
    prompt_hint: str = "",
) -> str:
    """Transcribes one audio file via local whisper-server or Gemini BYOK and normalizes Chinese script."""
    if not audio_path.is_file():
        raise FileNotFoundError(f"Audio clip not found: {audio_path}")

    route = router.resolve_route("transcription")
    if route.provider == "local":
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

        async with httpx.AsyncClient(timeout=180.0) as client:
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

    router.ensure_cloud_allowed("transcription")
    api_key = config.get_gemini_api_key()
    genai_client = genai.Client(api_key=api_key)
    mime_type = mimetypes.guess_type(audio_path.name)[0] or "audio/wav"
    audio_bytes = audio_path.read_bytes()
    instruction = LANGUAGE_PROMPTS.get(language, "Transcribe accurately.")
    if prompt_hint.strip():
        instruction = f"{instruction}\nContext hint: {prompt_hint.strip()}"

    response = await genai_client.aio.models.generate_content(
        model=route.model,
        contents=[
            types.Part.from_bytes(data=audio_bytes, mime_type=mime_type),
            instruction,
        ],
        config=types.GenerateContentConfig(temperature=0.0),
    )
    raw_text = (response.text or "").strip()
    return normalize_chinese_script(raw_text, language)
