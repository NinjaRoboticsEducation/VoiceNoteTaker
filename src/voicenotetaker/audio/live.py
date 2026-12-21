"""Shared live audio helpers, hallucination filtering, and persistent Gemini Live session."""

from __future__ import annotations

import asyncio
import inspect
import logging
import re
import shutil
import struct
import subprocess
from collections.abc import Awaitable, Callable
from contextlib import AbstractAsyncContextManager
from typing import Any

from google import genai
from google.genai import types

from .. import config
from .chinese import normalize_chinese_script

logger = logging.getLogger("voicenotetaker.audio.live")

TranscriptCallback = Callable[..., Awaitable[None]]
ErrorCallback = Callable[[Exception], Awaitable[None]]

GEMINI_LIVE_LANGUAGE_CODES: dict[str, str] = {
    "en": "en-US",
    "ja": "ja-JP",
    "zh-Hant": "zh-TW",
    "zh-Hans": "zh-CN",
}

_INLINE_TAG_RE = re.compile(
    r"(\[(?:blank[_\s-]*audio|silence|music|applause|laughter|noise|inaudible|sigh|cough|snort|chuckle|gasp|whispering|singing|speaking\s+foreign\s+language|foreign\s+language|end)\]"
    r"|\((?:blank[_\s-]*audio|silence|music|applause|laughter|noise|inaudible|sigh|cough|whispering|singing|foreign\s+language)\)"
    r"|（(?:音楽|拍手|笑い|無音|沈黙|音樂|掌聲|笑聲|靜音|沉默|音乐|笑声|静音)）"
    r"|【(?:音楽|拍手|笑い|無音|音樂|字幕|音乐)】"
    r"|♪+)",
    re.IGNORECASE,
)

_BOILERPLATE_EXACT = {
    "thank you",
    "thank you very much",
    "thank you so much",
    "thanks",
    "thanks for watching",
    "thank you for watching",
    "thank you for watching this video",
    "thanks for listening",
    "thank you for listening",
    "please subscribe",
    "please like and subscribe",
    "like and subscribe",
    "see you next time",
    "see you in the next video",
    "bye",
    "bye bye",
    "subtitles",
    "subtitle",
    "subtitles by",
    "captions by",
    "you",
    "ご視聴ありがとうございました",
    "ご視聴ありがとうございます",
    "ご覧いただきありがとうございました",
    "最後までご視聴ありがとうございました",
    "チャンネル登録よろしくお願いします",
    "チャンネル登録お願いします",
    "字幕",
    "字幕作成",
    "提供",
    "ありがとうございました",
    "おやすみなさい",
    "謝謝觀看",
    "謝謝收看",
    "感謝觀看",
    "感謝收看",
    "謝謝大家觀看",
    "謝謝聆聽",
    "請訂閱",
    "歡迎訂閱",
    "字幕組",
    "字幕制作",
    "字幕製作",
    "谢谢观看",
    "谢谢收看",
    "感谢观看",
    "感谢收看",
    "谢谢大家观看",
    "谢谢聆听",
    "请订阅",
    "欢迎订阅",
    "字幕组",
    "中文字幕",
}

_BOILERPLATE_PREFIX_RE = re.compile(
    r"^(?:"
    r"subtitles?\s+by\b|"
    r"captions?\s+by\b|"
    r"transcribed\s+by\b|"
    r"amara\.org\b|"
    r"字幕[由提供制作製作組组：:]|"
    r"中文字幕[由提供制作製作：:]|"
    r"ご視聴ありがとう"
    r")",
    re.IGNORECASE,
)

_HAS_CONTENT_RE = re.compile(r"[a-zA-Z0-9\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff]")
_LATIN_WORD_SPAN_RE = re.compile(r"[a-zA-Z0-9]+(?:'[a-zA-Z0-9]+)?")
_CJK_CHAR_RE = re.compile(r"[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff]")
_EDGE_PUNCT_RE = re.compile(
    r"^[\s.,!?;:\-–—…\"'“”‘’()\[\]{}（）【】、。！？，；：「」『』♪]+|"
    r"[\s.,!?;:\-–—…\"'“”‘’()\[\]{}（）【】、。！？，；：「」『』♪]+$"
)


def _strip_edge_punct(text: str) -> str:
    return _EDGE_PUNCT_RE.sub("", text).strip()


def _detect_word_repetition_loop(text: str) -> tuple[bool, int | None, bool]:
    """Detects 1- to 4-word phrases repeating >= 3 times (including truncated endings).

    Returns (found_loop, start_char_index_of_loop, loop_reaches_end).
    """
    matches = list(_LATIN_WORD_SPAN_RE.finditer(text))
    n_tokens = len(matches)
    if n_tokens < 3:
        return False, None, False

    tokens = [m.group(0).lower() for m in matches]
    for n in range(1, 5):
        if n_tokens < 3 * n:
            continue
        max_start = n_tokens - 3 * n
        for i in range(max_start + 1):
            pattern = tokens[i : i + n]
            count = 1
            pos = i + n
            while pos + n <= n_tokens and tokens[pos : pos + n] == pattern:
                count += 1
                pos += n
            if count >= 3:
                rem = n_tokens - pos
                truncated_tail = 0 < rem < n and tokens[pos:] == pattern[:rem]
                loop_end_tok = n_tokens if truncated_tail else pos
                # Only treat as a hallucination loop if it runs to the end (including truncated tail),
                # or accounts for >= 3 consecutive repeats dominating the text.
                reaches_end = loop_end_tok >= n_tokens
                loop_len = loop_end_tok - i
                if reaches_end or loop_len >= 4 or n >= 2 or i == 0:
                    return True, matches[i].start(), reaches_end
    return False, None, False


def _detect_cjk_repetition_loop(text: str) -> tuple[bool, str]:
    """Detects short CJK character/phrase loops repeating >= 3 times (including truncated endings)."""
    # Extract CJK chars with original indices so we can strip trailing loops or drop pure loops.
    cjk_positions = [i for i, ch in enumerate(text) if _CJK_CHAR_RE.match(ch)]
    total = len(cjk_positions)
    if total < 3:
        return False, text

    chars = "".join(text[i] for i in cjk_positions)
    for n in range(1, 7):
        if total < 3 * n:
            continue
        for i in range(total - 3 * n + 1):
            pattern = chars[i : i + n]
            count = 1
            pos = i + n
            while pos + n <= total and chars[pos : pos + n] == pattern:
                count += 1
                pos += n
            if count >= 3:
                rem = total - pos
                truncated_tail = 0 < rem < n and chars[pos:] == pattern[:rem]
                loop_end = total if truncated_tail else pos
                loop_len = loop_end - i
                if i == 0 or loop_len >= total * 0.55:
                    return True, ""
                if loop_end == total:
                    trimmed = text[: cjk_positions[i]].rstrip(" \t\r\n,;:、，；：-–—")
                    return True, trimmed.strip()
                # Mid-string loop covering substantial portion
                if loop_len >= 6:
                    return True, ""
    return False, text


def filter_whisper_hallucinations(text: str) -> str:
    """Removes empty/punctuation-only text, EN/JA/ZH silence boilerplate, and n-gram repetition loops."""
    if not text:
        return ""

    cleaned = _INLINE_TAG_RE.sub(" ", text)
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    if not cleaned:
        return ""

    if not _HAS_CONTENT_RE.search(cleaned):
        return ""

    core = _strip_edge_punct(cleaned).lower()
    if not core or core in _BOILERPLATE_EXACT or _BOILERPLATE_PREFIX_RE.search(core):
        return ""

    # Check word-level 1..4-gram repetition loops (catches truncated endings like "You can you can ... you").
    found_word_loop, loop_char_start, reaches_end = _detect_word_repetition_loop(cleaned)
    if found_word_loop and loop_char_start is not None:
        if loop_char_start == 0:
            return ""
        prefix = cleaned[:loop_char_start].rstrip(" \t\r\n,;:-–—、，；：")
        if not reaches_end:
            return ""
        prefix_words = _LATIN_WORD_SPAN_RE.findall(prefix)
        total_words = _LATIN_WORD_SPAN_RE.findall(cleaned)
        if len(prefix_words) < 3 or len(prefix_words) < len(total_words) * 0.4:
            return ""
        cleaned = prefix.strip()
        if not cleaned or not _HAS_CONTENT_RE.search(cleaned):
            return ""
        prefix_core = _strip_edge_punct(cleaned).lower()
        if prefix_core in _BOILERPLATE_EXACT or _BOILERPLATE_PREFIX_RE.search(prefix_core):
            return ""

    # Check CJK short character/phrase loops.
    found_cjk_loop, cjk_result = _detect_cjk_repetition_loop(cleaned)
    if found_cjk_loop:
        cleaned = cjk_result.strip()
        if not cleaned or not _HAS_CONTENT_RE.search(cleaned):
            return ""
        cjk_core = _strip_edge_punct(cleaned).lower()
        if cjk_core in _BOILERPLATE_EXACT or _BOILERPLATE_PREFIX_RE.search(cjk_core):
            return ""

    return cleaned


_SENSEVOICE_TAG_RE = re.compile(r"<\|[^|]+\|>")
_INTER_CJK_SPACE_RE = re.compile(
    r"(?<=[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\u3000-\u303f\uff00-\uffef])\s+"
    r"(?=[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\u3000-\u303f\uff00-\uffef])"
)


def clean_sensevoice_output(text: str, language: str = "auto") -> str:
    """Cleans SenseVoice rich-transcription output for live display and teleprompter matching.

    1. Strips inline ``<|...|>`` tags (e.g. ``<|ja|>``, ``<|NEUTRAL|>``, ``<|withitn|>``).
    2. Collapses stray spaces between adjacent Japanese/CJK characters while keeping English spacing.
    3. Applies OpenCC script normalization for ``zh-Hant`` / ``zh-Hans``.
    4. Filters empty/punctuation-only/boilerplate outputs via ``filter_whisper_hallucinations``.
    """
    if not text:
        return ""
    cleaned = _SENSEVOICE_TAG_RE.sub("", text)
    cleaned = _INTER_CJK_SPACE_RE.sub("", cleaned)
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    if not cleaned:
        return ""
    normalized = normalize_chinese_script(cleaned, language)
    return filter_whisper_hallucinations(normalized)


def ensure_wav_16k_bytes(audio_bytes: bytes, mime_type: str = "audio/wav") -> bytes:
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
    # Scan RIFF subchunks so metadata chunks never corrupt the PCM stream.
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


def extract_cumulative_delta(previous: str, current: str) -> str:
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
    # Find longest common prefix to handle minor trailing word corrections without re-emitting old text.
    common = 0
    limit = min(len(prev), len(cur))
    while common < limit and prev[common] == cur[common]:
        common += 1
    if common >= max(4, int(len(prev) * 0.6)):
        # Snap back slightly if split mid-word in Latin scripts.
        if common > 0 and cur[common - 1].isalnum() and common < len(cur) and cur[common].isalnum():
            space_idx = cur.rfind(" ", 0, common)
            if space_idx >= 0:
                common = space_idx + 1
        return cur[common:].strip()
    # Looks like a fresh utterance/reset.
    return cur


def _callback_accepts_is_final(cb: TranscriptCallback) -> bool:
    """Checks whether an async transcript callback accepts (text, is_final) or legacy (text)."""
    try:
        sig = inspect.signature(cb)
    except (TypeError, ValueError):
        return False
    positional = 0
    for param in sig.parameters.values():
        if param.kind == inspect.Parameter.VAR_POSITIONAL:
            return True
        if param.kind in (
            inspect.Parameter.POSITIONAL_ONLY,
            inspect.Parameter.POSITIONAL_OR_KEYWORD,
        ):
            positional += 1
    return positional >= 2


def _format_ws_error(exc: BaseException) -> str:
    """Includes WebSocket close codes/reasons when present on Live API exceptions."""
    code = getattr(exc, "code", None)
    reason = getattr(exc, "reason", None)
    rcvd = getattr(exc, "rcvd", None)
    if rcvd is not None:
        if code is None:
            code = getattr(rcvd, "code", None)
        if reason is None:
            reason = getattr(rcvd, "reason", None)
    parts = [str(exc)]
    if code is not None and f"{code}" not in parts[0]:
        parts.append(f"close_code={code}")
    if reason and str(reason) not in parts[0]:
        parts.append(f"reason={reason}")
    return " ".join(parts)


def _should_retry_without_language_codes(exc: BaseException) -> bool:
    """Returns True when a connect error suggests language_codes was rejected by the model."""
    lower = str(exc).lower()
    markers = (
        "language",
        "language_codes",
        "unknown field",
        "invalid_argument",
        "invalid argument",
        "unsupported",
        "not supported",
        "transcription config",
    )
    return any(m in lower for m in markers)


class GeminiLiveSession:
    """Persistent multi-turn Gemini Live API WebSocket session streaming 16 kHz PCM audio.

    Transcript callback contract:
    - 2-arg callback ``on_transcript(text, is_final)``:
      * ``input_transcription`` emits ``is_final=True`` with newly finalized delta text per turn
        (cumulative state tracked per turn in ``_last_final_text`` so nothing duplicates).
      * ``interim_input_transcription`` emits ``is_final=False`` with the full ephemeral
        in-place hypothesis so consumers replace interim text without appending duplicates.
    - Legacy 1-arg callback ``on_transcript(text)``:
      * Emits incremental deltas for both finalized and interim text.
    """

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
        self._cb_accepts_is_final = _callback_accepts_is_final(on_transcript)

        self._client: genai.Client | None = None
        self._ctx: AbstractAsyncContextManager[Any] | None = None
        self._session: Any = None
        self._receiver_task: asyncio.Task[None] | None = None
        self._closed = False
        self.failed = False
        self.last_error: Exception | None = None
        self.active_model: str = self.model
        self.language_codes_used: list[str] | None = None

        self._last_final_text = ""
        self._last_interim_text = ""

    def _candidate_models(self) -> list[str]:
        models = [self.model]
        for fallback in config.AVAILABLE_GEMINI_MODELS.get("teleprompter", []):
            if fallback not in models:
                models.append(fallback)
        return models

    def _build_live_config(self, *, include_language_codes: bool) -> types.LiveConnectConfig:
        lang_code = GEMINI_LIVE_LANGUAGE_CODES.get(self.language)
        if include_language_codes and lang_code:
            transcription_cfg = types.AudioTranscriptionConfig(
                mode=types.AudioTranscriptionConfigMode.VERBATIM,
                language_codes=[lang_code],
            )
            self.language_codes_used = [lang_code]
        else:
            transcription_cfg = types.AudioTranscriptionConfig(
                mode=types.AudioTranscriptionConfigMode.VERBATIM,
            )
            self.language_codes_used = None
        return types.LiveConnectConfig(
            response_modalities=[types.Modality.TEXT],
            input_audio_transcription=transcription_cfg,
        )

    async def _emit_transcript(self, text: str, *, is_final: bool) -> None:
        if not text:
            return
        if self._cb_accepts_is_final:
            await self.on_transcript(text, is_final)
        else:
            await self.on_transcript(text)

    async def connect(self) -> None:
        """Opens the persistent Gemini Live WebSocket session and starts the multi-turn receiver."""
        self._client = genai.Client(
            api_key=self.api_key,
            http_options=types.HttpOptions(api_version="v1beta"),
        )
        # gemini-transcribe-live-1 natively auto-detects 88 languages and rejects
        # language_codes asynchronously with WS 1007 INVALID_ARGUMENT in receive().
        # Always connect without language_codes so the Live session stays open cleanly.
        last_exc: Exception | None = None
        for candidate in self._candidate_models():
            live_config = self._build_live_config(include_language_codes=False)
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
                logger.warning(
                    "Gemini Live connect failed for model '%s': %s",
                    candidate,
                    _format_ws_error(exc),
                )
                if ctx is not None:
                    try:
                        await ctx.__aexit__(None, None, None)
                    except Exception:
                        pass

        self.failed = True
        self.last_error = last_exc or RuntimeError("Failed to connect to Gemini Live API.")
        raise self.last_error

    async def _notify_error(self, exc: Exception) -> None:
        self.failed = True
        self.last_error = exc
        if self.on_error is not None:
            try:
                await self.on_error(exc)
            except Exception:
                pass

    async def _receive_loop(self) -> None:
        assert self._session is not None
        try:
            # Outer loop keeps receiving across turn_complete boundaries for continuous speech.
            while not self._closed:
                turn_saw_message = False
                async for message in self._session.receive():
                    turn_saw_message = True
                    if self._closed:
                        return

                    go_away = getattr(message, "go_away", None)
                    if go_away is not None:
                        time_left = getattr(go_away, "time_left", None)
                        logger.warning(
                            "Gemini Live go_away received on model '%s' (time_left=%s).",
                            self.active_model,
                            time_left,
                        )
                        exc = RuntimeError(
                            f"Gemini Live requested reconnect (go_away, time_left={time_left})."
                        )
                        await self._notify_error(exc)
                        return

                    server_content = getattr(message, "server_content", None)
                    if server_content is None:
                        continue

                    interim = getattr(server_content, "interim_input_transcription", None)
                    final = getattr(server_content, "input_transcription", None)

                    if final is not None and getattr(final, "text", None):
                        raw_final = str(final.text).strip()
                        delta = extract_cumulative_delta(self._last_final_text, raw_final)
                        self._last_final_text = raw_final
                        self._last_interim_text = ""
                        if delta:
                            normalized = normalize_chinese_script(delta, self.language)
                            await self._emit_transcript(normalized, is_final=True)
                    elif interim is not None and getattr(interim, "text", None):
                        raw_interim = str(interim.text).strip()
                        if self._cb_accepts_is_final:
                            if raw_interim and raw_interim != self._last_interim_text:
                                self._last_interim_text = raw_interim
                                normalized = normalize_chinese_script(raw_interim, self.language)
                                await self._emit_transcript(normalized, is_final=False)
                        else:
                            baseline = self._last_interim_text or self._last_final_text
                            delta = extract_cumulative_delta(baseline, raw_interim)
                            self._last_interim_text = raw_interim
                            if delta:
                                normalized = normalize_chinese_script(delta, self.language)
                                await self._emit_transcript(normalized, is_final=False)

                    if getattr(server_content, "turn_complete", False):
                        self._last_final_text = ""
                        self._last_interim_text = ""

                if self._closed:
                    return
                if not turn_saw_message:
                    logger.warning(
                        "Gemini Live receive iterator closed cleanly without messages on model '%s'.",
                        self.active_model,
                    )
                    await self._notify_error(RuntimeError("Gemini Live stream ended unexpectedly."))
                    return

                # Turn ended cleanly: reset per-turn cumulative trackers and listen for the next turn.
                self._last_final_text = ""
                self._last_interim_text = ""
        except asyncio.CancelledError:
            return
        except Exception as exc:
            if not self._closed:
                logger.warning(
                    "Gemini Live receiver dropped on model '%s': %s",
                    self.active_model,
                    _format_ws_error(exc),
                )
                await self._notify_error(exc)

    async def send_wav_chunk(self, audio_bytes: bytes, *, mime_type: str = "audio/wav") -> None:
        """Converts WAV/audio chunk to raw 16 kHz PCM and sends via send_realtime_input."""
        if self._closed or self.failed or self._session is None:
            raise self.last_error or RuntimeError("Gemini Live session is not connected.")
        wav_bytes = ensure_wav_16k_bytes(audio_bytes, mime_type=mime_type)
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
            logger.warning(
                "Gemini Live send_wav_chunk failed on model '%s': %s",
                self.active_model,
                _format_ws_error(exc),
            )
            raise

    async def flush_audio_stream(self) -> None:
        """Flushes buffered server-side VAD audio via audio_stream_end=True."""
        if self._closed or self._session is None:
            return
        if self.failed:
            raise self.last_error or RuntimeError("Gemini Live session is not connected.")
        try:
            await self._session.send_realtime_input(audio_stream_end=True)
        except Exception as exc:
            self.failed = True
            self.last_error = exc
            logger.warning(
                "Gemini Live flush_audio_stream failed on model '%s': %s",
                self.active_model,
                _format_ws_error(exc),
            )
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


__all__ = [
    "ErrorCallback",
    "GEMINI_LIVE_LANGUAGE_CODES",
    "GeminiLiveSession",
    "TranscriptCallback",
    "clean_sensevoice_output",
    "ensure_wav_16k_bytes",
    "extract_cumulative_delta",
    "extract_pcm_16k",
    "filter_whisper_hallucinations",
]
