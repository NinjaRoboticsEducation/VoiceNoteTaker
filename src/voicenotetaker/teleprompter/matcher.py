"""Bidirectional sliding-window multilingual teleprompter matcher (EN, JA, zh-Hant, zh-Hans)."""

from __future__ import annotations

import math
import re
import time
import unicodedata
from collections import deque
from dataclasses import asdict, dataclass
from difflib import SequenceMatcher
from typing import Any, Literal

from ..audio.chinese import normalize_chinese_script

TrackingMode = Literal["presentation", "strict_lock"]
TrackingState = Literal["tracking", "off_script", "relocking"]
SegmentKind = Literal["spoken", "heading", "cue"]

VALID_TRACKING_MODES: frozenset[str] = frozenset({"presentation", "strict_lock"})


@dataclass(frozen=True)
class TeleprompterSegment:
    """Single classified script line/sentence for teleprompter display & tracking."""

    index: int
    text: str
    kind: SegmentKind = "spoken"
    speakable: bool = True
    match_text: str | None = None


_YAML_FRONTMATTER_RE = re.compile(r"^---\s*\r?\n[\s\S]*?\r?\n---\s*(?:\r?\n|$)")
_HR_LINE_RE = re.compile(r"^(?:---|\*\*\*|___)\s*$")
_MD_HEADING_RE = re.compile(r"^#{1,6}\s+(.+)$")
_BOLD_ONLY_RE = re.compile(r"^(?:\*\*([^*\r\n]+?)\*\*|__([^_\r\n]+?)__)$")
_WHOLE_LINE_CUE_RE = re.compile(
    r"^(?:\[[^\[\]\r\n]+\]|\([^()\r\n]+\)|【[^【】\r\n]+】|（[^（）\r\n]+）)$"
)
_CUE_PREFIX_RE = re.compile(
    r"^(?:cue|hint|tip|note|visual|slide|b-?roll|stage\s+direction|tone|delivery|pacing)\s*[:：]|"
    r"^(?:提示|備註|备注|演出|ヒント|メモ|スライド)\s*[:：]",
    re.IGNORECASE,
)
_STRUCTURAL_LABEL_RE = re.compile(
    r"^(?:"
    r"(?:section|part|slide|chapter|act|scene)\s+[0-9]+(?:\.[0-9]+)?\s*[:：\-–—・]|"
    r"第\s*[0-9０-９一二三四五六七八九十百]+\s*[章節节段幕回部編编]\s*[:：\-–—・]|"
    r"(?:パート|スライド)\s*[0-9０-９一二三四五六七八九十]+\s*[:：\-–—・]"
    r")",
    re.IGNORECASE,
)
_INLINE_CUE_RE = re.compile(
    r"\[[^\[\]\r\n]{1,60}\]|【[^【】\r\n]{1,60}】|\([^()\r\n]{1,40}\)|（[^（）\r\n]{1,40}）"
)
_INLINE_BOLD_STAR_RE = re.compile(r"\*\*([^*\r\n]+?)\*\*")
_INLINE_BOLD_UNDER_RE = re.compile(r"__([^_\r\n]+?)__")
_LIST_PREFIX_RE = re.compile(r"^(?:[-*+]|\d+\.)\s+")

CJK_CHAR_RE = re.compile(r"[\u4e00-\u9fff\u3040-\u30ff\u31f0-\u31ff]")
LATIN_WORD_RE = re.compile(r"[a-z0-9]+(?:'[a-z0-9]+)?")
STREAM_TOKEN_RE = re.compile(
    r"[a-z0-9]+(?:'[a-z0-9]+)?|[\u4e00-\u9fff\u3040-\u30ff\u31f0-\u31ff]"
)

_EN_STOPWORDS: frozenset[str] = frozenset(
    {
        "the",
        "a",
        "an",
        "and",
        "or",
        "but",
        "to",
        "of",
        "in",
        "on",
        "for",
        "with",
        "as",
        "at",
        "by",
        "from",
        "is",
        "are",
        "was",
        "were",
        "be",
        "been",
        "being",
        "have",
        "has",
        "had",
        "do",
        "does",
        "did",
        "will",
        "would",
        "can",
        "could",
        "should",
        "may",
        "might",
        "this",
        "that",
        "these",
        "those",
        "it",
        "its",
        "we",
        "our",
        "you",
        "your",
        "i",
        "my",
        "they",
        "their",
        "he",
        "she",
        "so",
        "just",
        "really",
        "very",
        "um",
        "uh",
        "er",
        "ah",
        "like",
        "okay",
        "ok",
        "yeah",
        "well",
        "right",
    }
)

_JA_PARTICLE_CHARS: frozenset[str] = frozenset(
    {
        "の",
        "て",
        "に",
        "は",
        "を",
        "が",
        "と",
        "で",
        "も",
        "し",
        "た",
        "す",
        "る",
        "ま",
        "い",
        "か",
        "な",
        "よ",
        "ね",
        "え",
        "あ",
        "う",
        "お",
    }
)

# Longest-first so compound fillers strip cleanly before shorter substrings.
_JA_FILLER_SUBSTRINGS: tuple[str, ...] = (
    "しています",
    "している",
    "と思います",
    "でした",
    "ません",
    "えーと",
    "ええと",
    "あのー",
    "ですね",
    "という",
    "あの",
    "ます",
    "です",
    "して",
    "した",
)

_ZH_PARTICLE_CHARS: frozenset[str] = frozenset(
    {
        "的",
        "了",
        "是",
        "在",
        "我",
        "有",
        "和",
        "就",
        "不",
        "人",
        "都",
        "一",
        "這",
        "这",
        "那",
        "個",
        "个",
        "們",
        "们",
        "也",
        "很",
        "呢",
        "吧",
        "啊",
        "嗯",
        "哦",
        "噢",
        "額",
        "额",
        "呃",
    }
)

_ALL_PARTICLE_CHARS: frozenset[str] = _JA_PARTICLE_CHARS | _ZH_PARTICLE_CHARS
_STOPWORDS_AND_PARTICLES: frozenset[str] = _EN_STOPWORDS | _ALL_PARTICLE_CHARS
_SHORT_FILLER_TOKENS: frozenset[str] = _STOPWORDS_AND_PARTICLES | frozenset(
    {"yes", "eh", "hm", "hmm", "uhh", "umm"}
)

_SENT_END_RE = re.compile(r'([.!?。！？]+)(["”’\')）」』】]*)')


def _split_prose_sentences(prose_line: str) -> list[str]:
    """Splits prose on sentence-ending punctuation while keeping closing quotes/ellipsis attached."""
    parts: list[str] = []
    start = 0
    length = len(prose_line)
    for m in _SENT_END_RE.finditer(prose_line):
        punct = m.group(1)
        end = m.end()
        is_cjk_end = any(ch in "。！？" for ch in punct)
        has_ws_or_eof = end >= length or prose_line[end].isspace()
        if not is_cjk_end and not has_ws_or_eof:
            continue
        chunk = prose_line[start:end].strip()
        if chunk:
            parts.append(chunk)
        start = end
    tail = prose_line[start:].strip()
    if tail:
        parts.append(tail)
    return parts


def _strip_wrapping_bold(text: str) -> str:
    m = _BOLD_ONLY_RE.match(text.strip())
    if m:
        return (m.group(1) or m.group(2) or text).strip()
    return text.strip()


def _strip_inline_bold(text: str) -> str:
    cleaned = _INLINE_BOLD_STAR_RE.sub(r"\1", text)
    cleaned = _INLINE_BOLD_UNDER_RE.sub(r"\1", cleaned)
    return cleaned


def _strip_inline_cues(text: str) -> str:
    cleaned = _INLINE_CUE_RE.sub(" ", text)
    cleaned = re.sub(r"\s{2,}", " ", cleaned).strip()
    cleaned = re.sub(r"\s+([,.!?;:。！？、；：])", r"\1", cleaned)
    return cleaned


def parse_script_segments(text: str, language: str = "en") -> list[TeleprompterSegment]:
    """Classifies a Markdown/plain script into spoken, heading, and cue segments.

    Headings and presentation cues are preserved for reference display with ``speakable=False``.
    Inline cues (e.g. ``[pause]``) are stripped only from ``match_text`` so STT never expects them.
    If zero segments are classified as speakable, falls back to marking all non-empty segments speakable.
    """
    if not text or not text.strip():
        return []

    body = _YAML_FRONTMATTER_RE.sub("", text).strip()
    if not body:
        return []

    raw_segments: list[tuple[str, SegmentKind, bool, str | None]] = []

    for raw_line in body.splitlines():
        line = raw_line.strip()
        if not line or _HR_LINE_RE.match(line):
            continue

        # 1. Markdown headings (# .. ######)
        md_heading = _MD_HEADING_RE.match(line)
        if md_heading:
            heading_text = _strip_inline_bold(_strip_wrapping_bold(md_heading.group(1).strip()))
            if heading_text:
                raw_segments.append((heading_text, "heading", False, None))
            continue

        # 2. Markdown blockquote director notes (> ...)
        if line.startswith(">"):
            note_text = re.sub(r"^>\s*", "", line).strip()
            if note_text:
                raw_segments.append((note_text, "cue", False, None))
            continue

        # 3. Whole-line bracket / parenthesis cues
        if _WHOLE_LINE_CUE_RE.match(line):
            raw_segments.append((line, "cue", False, None))
            continue

        # 4. Explicit cue-prefix lines (Cue:, Hint:, Tip:, Note:, Visual:, Slide:, etc.)
        if _CUE_PREFIX_RE.match(line):
            raw_segments.append((line, "cue", False, None))
            continue

        # 5. Standalone bold-only titles (**Title**, __Title__)
        bold_match = _BOLD_ONLY_RE.match(line)
        if bold_match:
            title_text = (bold_match.group(1) or bold_match.group(2) or "").strip()
            if title_text:
                raw_segments.append((title_text, "heading", False, None))
            continue

        # 6. Short structural section labels (e.g. Section 1: Intro, 第1章：導入)
        stripped_bullet = _LIST_PREFIX_RE.sub("", line).strip()
        if (
            len(stripped_bullet) <= 60
            and _STRUCTURAL_LABEL_RE.match(stripped_bullet)
            and not re.search(r"[.!?。！？].+\S", stripped_bullet)
        ):
            raw_segments.append((_strip_inline_bold(stripped_bullet), "heading", False, None))
            continue

        # 7. Spoken prose lines: strip list markers & cosmetic bold, split into sentences
        prose_line = _strip_inline_bold(stripped_bullet)
        if not prose_line:
            continue
        parts = _split_prose_sentences(prose_line)
        for part in parts:
            sent = part.strip()
            if not sent:
                continue
            if _WHOLE_LINE_CUE_RE.match(sent) or _CUE_PREFIX_RE.match(sent):
                raw_segments.append((sent, "cue", False, None))
                continue
            stripped_for_match = _strip_inline_cues(sent)
            if not stripped_for_match or not STREAM_TOKEN_RE.search(stripped_for_match.lower()):
                raw_segments.append((sent, "cue", False, None))
                continue
            match_text = stripped_for_match if stripped_for_match != sent else None
            raw_segments.append((sent, "spoken", True, match_text))

    if not raw_segments:
        return []

    has_speakable = any(sp for _t, _k, sp, _mt in raw_segments)
    segments: list[TeleprompterSegment] = []
    for idx, (seg_text, kind, speakable, match_text) in enumerate(raw_segments):
        segments.append(
            TeleprompterSegment(
                index=idx,
                text=seg_text,
                kind=kind,
                speakable=speakable if has_speakable else True,
                match_text=match_text,
            )
        )
    return segments


def split_script_sentences(text: str, language: str = "en") -> list[str]:
    """Splits a Markdown or plain script into clean speakable sentences."""
    return [seg.text for seg in parse_script_segments(text, language) if seg.speakable]


def _normalize_for_match(text: str, language: str) -> str:
    norm = unicodedata.normalize("NFKC", text or "")
    if language in {"zh-Hant", "zh-Hans"}:
        norm = normalize_chinese_script(norm, language)
    return norm.lower().strip()


def _extract_stream_tokens(text: str, language: str) -> list[str]:
    """Extracts ordered Latin word tokens and CJK character tokens."""
    norm = _normalize_for_match(text, language)
    if not norm:
        return []
    return STREAM_TOKEN_RE.findall(norm)


def _is_cjk_char(tok: str) -> bool:
    return len(tok) == 1 and CJK_CHAR_RE.match(tok) is not None


def _is_stopword_or_particle(tok: str) -> bool:
    return tok in _STOPWORDS_AND_PARTICLES


def _strip_ja_fillers(text: str) -> str:
    """Replaces Japanese filler/copula substrings with spaces so fake cross-fillers never form."""
    cleaned = text
    for filler in _JA_FILLER_SUBSTRINGS:
        if filler in cleaned:
            cleaned = cleaned.replace(filler, " ")
    return cleaned


def _extract_cjk_bigrams(tokens: list[str]) -> set[str]:
    bigrams: set[str] = set()
    for i in range(len(tokens) - 1):
        a, b = tokens[i], tokens[i + 1]
        if _is_cjk_char(a) and _is_cjk_char(b):
            bigrams.add(a + b)
    return bigrams


def _extract_distinctive_cjk_bigrams(tokens: list[str], *, strip_ja: bool = True) -> set[str]:
    cjk_seq = "".join(t for t in tokens if _is_cjk_char(t))
    if not cjk_seq:
        return set()
    if strip_ja:
        cjk_seq = _strip_ja_fillers(cjk_seq)
    bigrams: set[str] = set()
    for seg in cjk_seq.split():
        for i in range(len(seg) - 1):
            a, b = seg[i], seg[i + 1]
            if a in _ALL_PARTICLE_CHARS and b in _ALL_PARTICLE_CHARS:
                continue
            bigrams.add(a + b)
    return bigrams


def _distinctive_cjk_chars(tokens: list[str], *, strip_ja: bool = True) -> list[str]:
    cjk_seq = "".join(t for t in tokens if _is_cjk_char(t))
    if not cjk_seq:
        return []
    if strip_ja:
        cjk_seq = _strip_ja_fillers(cjk_seq)
    return [ch for ch in cjk_seq if ch != " " and ch not in _ALL_PARTICLE_CHARS]


def _merge_overlapping_tokens(prev_tokens: list[str], new_tokens: list[str]) -> list[str]:
    """Appends ``new_tokens`` to ``prev_tokens`` deduplicating suffix/prefix overlap."""
    if not prev_tokens:
        return list(new_tokens)
    if not new_tokens:
        return list(prev_tokens)
    max_ov = min(len(prev_tokens), len(new_tokens))
    for k in range(max_ov, 0, -1):
        if prev_tokens[-k:] == new_tokens[:k]:
            return prev_tokens + new_tokens[k:]
    return prev_tokens + new_tokens


@dataclass
class TeleprompterCue:
    current_index: int
    next_index: int
    matched_text: str
    confidence: float
    off_script: bool
    tracking_state: str = "tracking"
    jumped_from: int | None = None
    jump_epoch: int = 0
    intra_sentence_progress: float = 0.0
    matched_token_index: int | None = None

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass
class _SpanEval:
    score: float
    matched_content_words: int
    query_content_words: int
    matched_cjk_chars: int
    matched_dist_cjk_chars: int
    matched_cjk_bigrams: int
    matched_dist_cjk_bigrams: int
    is_cjk: bool


class ForgivingTeleprompterMatcher:
    """Bidirectional sliding-window teleprompter matcher with hysteresis & 2-chunk re-lock."""

    def __init__(
        self,
        sentences: list[str],
        *,
        language: str = "en",
        current_index: int = 0,
        lookahead_window: int = 3,
        lookbehind_window: int = 2,
        advance_tail_ratio: float = 0.88,
        rolling_buffer_size: int = 28,
        rolling_window_seconds: float = 3.0,
        backward_cooldown_seconds: float = 2.2,
        tracking_mode: TrackingMode = "presentation",
        speakable_mask: list[bool] | None = None,
        match_texts: list[str | None] | None = None,
    ) -> None:
        self.sentences = list(sentences)
        self.language = language
        self.lookahead_window = max(1, lookahead_window)
        self.lookbehind_window = max(0, lookbehind_window)
        self.advance_tail_ratio = max(0.5, min(1.0, advance_tail_ratio))
        self.tracking_mode: TrackingMode = (
            tracking_mode if tracking_mode in VALID_TRACKING_MODES else "presentation"
        )

        # Build speakable mask (backward-compatible default: all True)
        if speakable_mask is not None and len(speakable_mask) == len(self.sentences):
            mask = [bool(v) for v in speakable_mask]
        else:
            mask = [True] * len(self.sentences)
        if self.sentences and not any(mask):
            mask = [True] * len(self.sentences)
        self._speakable_mask: list[bool] = mask
        self._speakable_indices: list[int] = [i for i, sp in enumerate(mask) if sp]
        self._pos_in_speakable: dict[int, int] = {
            idx: rank for rank, idx in enumerate(self._speakable_indices)
        }

        if match_texts is not None and len(match_texts) == len(self.sentences):
            effective_match_texts: list[str | None] = list(match_texts)
        else:
            effective_match_texts = [None] * len(self.sentences)

        clamped_start = max(0, min(current_index, max(0, len(self.sentences) - 1)))
        self.current_index = self._snap_to_speakable(clamped_start)

        # Build flattened word/token stream mapping each token back to its sentence index.
        # Non-speakable segments index ZERO tokens so voice tracking can never stall on them.
        self._stream_tokens: list[str] = []
        self._stream_sent_idx: list[int] = []
        self._sent_ranges: list[tuple[int, int]] = []
        self._sent_tokens: list[list[str]] = []

        for idx, sentence in enumerate(self.sentences):
            if not self._speakable_mask[idx]:
                pos = len(self._stream_tokens)
                self._sent_ranges.append((pos, pos))
                self._sent_tokens.append([])
                continue
            source_for_tokens = (
                effective_match_texts[idx]
                if effective_match_texts[idx] is not None
                else sentence
            )
            tokens = _extract_stream_tokens(source_for_tokens or "", self.language)
            start = len(self._stream_tokens)
            self._stream_tokens.extend(tokens)
            self._stream_sent_idx.extend([idx] * len(tokens))
            end = len(self._stream_tokens)
            self._sent_ranges.append((start, end))
            self._sent_tokens.append(tokens)

        # Per-script IDF weights over speakable sentence frequencies, downweighting stopwords/particles.
        self._idf: dict[str, float] = {}
        n_sents = max(1, len(self._speakable_indices))
        df: dict[str, int] = {}
        for idx in self._speakable_indices:
            for tok in set(self._sent_tokens[idx]):
                df[tok] = df.get(tok, 0) + 1
        for tok, freq in df.items():
            weight = math.log((n_sents + 1.0) / (freq + 1.0)) + 1.0
            if _is_stopword_or_particle(tok):
                weight *= 0.2
            self._idf[tok] = max(0.15, weight)

        # Precompute per-sentence distinctive content statistics and final distinctive token
        self._sent_content_count: list[int] = []
        self._sent_cjk_len: list[int] = []
        self._sent_dist_cjk_len: list[int] = []
        self._sent_dist_bigrams_len: list[int] = []
        self._sent_last_dist_pos: list[int | None] = []
        strip_ja = self.language == "ja" or any(
            "\u3040" <= t <= "\u30ff" for t in self._stream_tokens
        )
        self._strip_ja_fillers_enabled = strip_ja
        for idx, tokens in enumerate(self._sent_tokens):
            self._sent_content_count.append(
                sum(1 for t in tokens if not _is_cjk_char(t) and not _is_stopword_or_particle(t))
            )
            self._sent_cjk_len.append(sum(1 for t in tokens if _is_cjk_char(t)))
            self._sent_dist_cjk_len.append(
                len(_distinctive_cjk_chars(tokens, strip_ja=strip_ja))
            )
            self._sent_dist_bigrams_len.append(
                len(_extract_distinctive_cjk_bigrams(tokens, strip_ja=strip_ja))
            )
            s_start, _s_end = self._sent_ranges[idx]
            last_dist: int | None = None
            for offset, tok in enumerate(tokens):
                if not _is_stopword_or_particle(tok):
                    last_dist = s_start + offset
            self._sent_last_dist_pos.append(last_dist)

        self._token_cursor: int = (
            self._sent_ranges[self.current_index][0] if self._sent_ranges else 0
        )
        self._rolling_buffer_size: int = max(4, rolling_buffer_size)
        self._rolling_window_seconds: float = max(0.5, rolling_window_seconds)
        self._backward_cooldown_seconds: float = max(0.0, backward_cooldown_seconds)
        self._recent_entries: deque[tuple[float, list[str]]] = deque()
        self._recent_tokens: list[str] = []
        self._consecutive_misses: int = 0
        self._final_step: int = 0
        self._last_advance_ts: float = 0.0
        self._last_advanced_from_idx: int | None = None
        self._next_hit_streak: int = 0
        self._last_next_hit_step: int = -10
        # Pending far-jump candidate: (target_sent_idx, end_tok, step_num)
        self._pending_candidate: tuple[int, int, int] | None = None
        # Pending nearby bidirectional confirmation: (target_sent_idx, end_tok, step_num, matched_tokens)
        self._pending_nearby: tuple[int, int, int, frozenset[str]] | None = None
        self.tracking_state: str = "tracking"
        self.jump_epoch: int = 0

    def _snap_to_speakable(self, index: int) -> int:
        if not self.sentences:
            return 0
        if not self._speakable_indices:
            return max(0, min(index, len(self.sentences) - 1))
        for sp_idx in self._speakable_indices:
            if sp_idx >= index:
                return sp_idx
        return self._speakable_indices[-1]

    def _next_speakable_after(self, index: int) -> int:
        if not self._speakable_indices:
            return max(0, min(index, max(0, len(self.sentences) - 1)))
        rank = self._pos_in_speakable.get(index)
        if rank is not None:
            if rank + 1 < len(self._speakable_indices):
                return self._speakable_indices[rank + 1]
            return index
        for sp_idx in self._speakable_indices:
            if sp_idx > index:
                return sp_idx
        return self._speakable_indices[-1]

    def _prev_speakable_before(self, index: int) -> int:
        if not self._speakable_indices:
            return max(0, min(index, max(0, len(self.sentences) - 1)))
        rank = self._pos_in_speakable.get(index)
        if rank is not None:
            if rank > 0:
                return self._speakable_indices[rank - 1]
            return index
        for sp_idx in reversed(self._speakable_indices):
            if sp_idx < index:
                return sp_idx
        return self._speakable_indices[0]

    @property
    def next_index(self) -> int:
        if not self.sentences:
            return 0
        return self._next_speakable_after(self.current_index)

    @property
    def token_cursor(self) -> int:
        return self._token_cursor

    def _compute_sentence_progress(self, sent_idx: int, cursor_pos: int) -> tuple[float, int | None]:
        if not self.sentences or sent_idx < 0 or sent_idx >= len(self._sent_ranges):
            return 0.0, None
        s_start, s_end = self._sent_ranges[sent_idx]
        sent_len = s_end - s_start
        if sent_len <= 0:
            return 0.0, None
        clamped = max(s_start, min(s_end, cursor_pos))
        progress = round((clamped - s_start) / float(sent_len), 3)
        rel_idx = max(0, min(sent_len - 1, clamped - s_start - 1)) if clamped > s_start else 0
        return progress, rel_idx

    def _append_recent_tokens(self, tokens: list[str], now_ts: float) -> None:
        cutoff = now_ts - self._rolling_window_seconds
        while self._recent_entries and self._recent_entries[0][0] < cutoff:
            self._recent_entries.popleft()
        self._recent_entries.append((now_ts, list(tokens)))
        merged: list[str] = []
        for _ts, toks in self._recent_entries:
            merged = _merge_overlapping_tokens(merged, toks)
        self._recent_tokens = merged[-self._rolling_buffer_size :]

    def _clear_recent_tokens(self) -> None:
        self._recent_entries.clear()
        self._recent_tokens = []

    def _reset_next_hit_streak(self) -> None:
        self._next_hit_streak = 0
        self._last_next_hit_step = -10

    def _record_forward_advance(
        self,
        old_idx: int,
        new_idx: int,
        now_ts: float,
        chunk_tokens: list[str],
    ) -> None:
        """Records forward advance cooldown and trims old sentence tail tokens from buffer."""
        if new_idx <= old_idx:
            return
        self._last_advance_ts = now_ts
        self._last_advanced_from_idx = old_idx
        self._reset_next_hit_streak()
        # Keep only suffix tokens of chunk_tokens that actually appear in the new sentence
        # so overlapping tail tokens of prev_index cannot pull the next evaluation backward.
        new_tok_set = set(self._sent_tokens[new_idx]) if 0 <= new_idx < len(self._sent_tokens) else set()
        self._clear_recent_tokens()
        if chunk_tokens and new_tok_set:
            first_new_pos = next(
                (i for i, tok in enumerate(chunk_tokens) if tok in new_tok_set),
                None,
            )
            if first_new_pos is not None:
                kept = chunk_tokens[first_new_pos:]
                if kept:
                    self._append_recent_tokens(kept, now_ts)

    def _is_in_backward_cooldown(self, now_ts: float) -> bool:
        return (
            self._last_advanced_from_idx is not None
            and (now_ts - self._last_advance_ts) < self._backward_cooldown_seconds
        )

    def _is_short_filler_only(self, tokens: list[str]) -> bool:
        return len(tokens) <= 2 and all(t in _SHORT_FILLER_TOKENS for t in tokens)

    def _matched_span_tokens(
        self,
        query_tokens: list[str],
        span_start: int,
        span_end: int,
    ) -> frozenset[str]:
        """Returns matched stream tokens within [span_start, span_end) for echo filtering."""
        matched: set[str] = set()
        q_set = set(query_tokens)
        for pos in range(max(0, span_start), min(len(self._stream_tokens), span_end)):
            st = self._stream_tokens[pos]
            if st in q_set:
                matched.add(st)
            elif len(st) >= 4 and not _is_stopword_or_particle(st):
                for qt in q_set:
                    if len(qt) >= 4 and self._tokens_match(qt, st):
                        matched.add(st)
                        break
        return frozenset(matched)

    def _span_distinctive_info(
        self,
        query_tokens: list[str],
        sent_idx: int,
        span_start: int | None = None,
        span_end: int | None = None,
    ) -> tuple[set[str], set[str], float, float]:
        """Returns (dist_en_set, dist_cjk_set, first_dist_prog, last_dist_prog) inside sent_idx."""
        if sent_idx < 0 or sent_idx >= len(self._sent_ranges):
            return set(), set(), 1.0, 0.0
        s_start, s_end = self._sent_ranges[sent_idx]
        sent_len = s_end - s_start
        if sent_len <= 0 or not query_tokens:
            return set(), set(), 1.0, 0.0
        lo = s_start if span_start is None else max(s_start, span_start)
        hi = s_end if span_end is None else min(s_end, span_end)
        if hi <= lo:
            return set(), set(), 1.0, 0.0

        strip_ja = self._strip_ja_fillers_enabled or any(
            "\u3040" <= t <= "\u30ff" for t in query_tokens
        )
        next_dist_cjk_set = (
            set(_distinctive_cjk_chars(self._sent_tokens[sent_idx], strip_ja=True))
            if strip_ja
            else set()
        )
        q_set = set(query_tokens)
        dist_en: set[str] = set()
        dist_cjk: set[str] = set()
        first_pos: int | None = None
        last_pos: int | None = None

        for pos in range(lo, hi):
            st = self._stream_tokens[pos]
            matched = st in q_set
            if not matched and len(st) >= 4 and not _is_stopword_or_particle(st):
                matched = any(len(qt) >= 4 and self._tokens_match(qt, st) for qt in q_set)
            if not matched:
                continue
            if _is_cjk_char(st):
                if st not in _ALL_PARTICLE_CHARS and (not strip_ja or st in next_dist_cjk_set):
                    dist_cjk.add(st)
                    if first_pos is None:
                        first_pos = pos
                    last_pos = pos
            elif not _is_stopword_or_particle(st):
                dist_en.add(st)
                if first_pos is None:
                    first_pos = pos
                last_pos = pos

        if first_pos is None or last_pos is None:
            return dist_en, dist_cjk, 1.0, 0.0
        return (
            dist_en,
            dist_cjk,
            (first_pos - s_start) / float(sent_len),
            (last_pos + 1 - s_start) / float(sent_len),
        )

    def _has_early_next_guard(
        self,
        next_idx: int,
        dist_en: set[str],
        dist_cjk: set[str],
        first_dist_prog: float,
        *,
        is_cjk: bool,
        cur_shared_set: set[str] | None = None,
    ) -> bool:
        """Unified EN/JA opening-half + distinctive-content guard for early +1 advance."""
        if not self._is_short_sentence(next_idx) and first_dist_prog > 0.55:
            return False
        if is_cjk:
            next_dist_len = self._sent_dist_cjk_len[next_idx]
            req = 2 if next_dist_len <= 4 else 4
            req = min(req, max(1, next_dist_len)) if next_dist_len > 0 else 4
            if len(dist_cjk) < req:
                return False
            if cur_shared_set is not None and not (dist_cjk - cur_shared_set):
                return False
            return True
        next_content_len = self._sent_content_count[next_idx]
        req = 1 if next_content_len <= 2 else 2
        req = min(req, max(1, next_content_len)) if next_content_len > 0 else 2
        if len(dist_en) < req:
            return False
        if cur_shared_set is not None and not (dist_en - cur_shared_set):
            return False
        return True

    def _is_tail_echo_of_recent_sent(
        self,
        chunk_tokens: list[str],
        dist_en: set[str],
        dist_cjk: set[str],
    ) -> bool:
        """Returns True if distinctive tokens matching next_idx tail echo current/previous tail."""
        dist = dist_en | dist_cjk
        if not dist:
            return True
        tail_tokens: set[str] = set()
        for idx in (self.current_index, self._prev_speakable_before(self.current_index)):
            if 0 <= idx < len(self._sent_tokens):
                toks = self._sent_tokens[idx]
                tail_tokens.update(toks[max(0, len(toks) - 8) :])
        if self._last_advanced_from_idx is not None and 0 <= self._last_advanced_from_idx < len(self._sent_tokens):
            toks = self._sent_tokens[self._last_advanced_from_idx]
            tail_tokens.update(toks[max(0, len(toks) - 8) :])
        # Pure tail echo when every distinctive char/word matched in next_idx tail came from previous tail
        if dist.issubset(tail_tokens):
            return True
        # Also catch Japanese verb-ending echoes like 'になります' (all in tail even if stripped to particles/1 char)
        if self._is_cjk_dominant(chunk_tokens):
            chunk_str = "".join(t for t in chunk_tokens if _is_cjk_char(t))
            for prev_idx in (self.current_index, self._prev_speakable_before(self.current_index), self._last_advanced_from_idx):
                if prev_idx is not None and 0 <= prev_idx < len(self._sent_tokens):
                    prev_str = "".join(t for t in self._sent_tokens[prev_idx][-10:] if _is_cjk_char(t))
                    if len(chunk_str) >= 3 and chunk_str in prev_str:
                        return True
        return False

    def _has_single_frame_skip_evidence(self, ev: _SpanEval) -> bool:
        """Requires strong multi-token distinctive evidence before a single-frame +2/+3 skip."""
        if ev.is_cjk:
            return ev.matched_dist_cjk_chars >= 6
        return ev.matched_content_words >= 3

    def _check_next_sentence_advance(
        self,
        chunk_tokens: list[str],
        combined_tokens: list[str],
        current_progress: float,
    ) -> tuple[bool, float, int]:
        """Evaluates whether utterance or rolling buffer clearly moved into current + 1."""
        next_idx = self._next_speakable_after(self.current_index)
        if next_idx == self.current_index:
            return False, 0.0, self._token_cursor

        next_start, next_end = self._sent_ranges[next_idx]
        if next_end <= next_start:
            return False, 0.0, self._token_cursor
        next_tokens = self._sent_tokens[next_idx]

        cur_start, cur_end = self._sent_ranges[self.current_index]
        cur_rem_start = max(cur_start, self._token_cursor - 2)
        cur_rem_eval, _cs, _ce = self._find_best_span(
            chunk_tokens,
            cur_rem_start,
            cur_end,
            proximity_ref=cur_rem_start,
        )
        cur_rem_set = set(self._stream_tokens[cur_rem_start:cur_end])
        cur_full_set = set(self._sent_tokens[self.current_index])

        next_eval, ns_start, ns_end = self._find_best_span(
            chunk_tokens,
            next_start,
            next_end,
            proximity_ref=next_start,
        )
        buf_eval, bs_start, bs_end = self._find_best_span(
            combined_tokens,
            next_start,
            next_end,
            proximity_ref=next_start,
        )
        next_matched_toks = self._matched_span_tokens(chunk_tokens, next_start, next_end)
        buf_matched_toks = self._matched_span_tokens(combined_tokens, next_start, next_end)

        chunk_dist_en, chunk_dist_cjk, chunk_first_p, _chunk_last_p = self._span_distinctive_info(
            chunk_tokens, next_idx, ns_start, ns_end
        )
        buf_dist_en, buf_dist_cjk, buf_first_p, _buf_last_p = self._span_distinctive_info(
            combined_tokens, next_idx, bs_start, bs_end
        )

        is_cjk = self._is_cjk_dominant(chunk_tokens)
        chunk_coverage = len(next_matched_toks) / float(max(1, len(chunk_tokens)))
        best_score = max(next_eval.score, buf_eval.score)
        best_end = (
            self._trim_span_end(chunk_tokens, ns_start, ns_end)
            if ns_end > ns_start
            else (self._trim_span_end(combined_tokens, bs_start, bs_end) if bs_end > bs_start else next_start)
        )

        # Prevent far-away sentences sharing 1 incidental word (e.g. "camera", "across")
        # from hijacking current + 1 advance.
        if chunk_coverage < 0.40 and next_eval.score < 0.45:
            return False, best_score, best_end

        # Helper to choose safe landing cursor when advancing into next_idx:
        # if current already finished and no opening tokens of next_idx were spoken,
        # reset cursor to next_start (prog=0.00) to avoid chaining straight into +2.
        def _safe_next_cursor(first_p: float, raw_end: int) -> int:
            if current_progress >= 0.85 and not self._is_short_sentence(next_idx) and first_p > 0.55:
                return next_start
            return max(next_start, raw_end)

        if is_cjk:
            strip_ja = self._strip_ja_fillers_enabled or any(
                "\u3040" <= t <= "\u30ff" for t in chunk_tokens
            )
            chunk_dist_cjk_all = {
                t for t in next_matched_toks if _is_cjk_char(t) and t not in _ALL_PARTICLE_CHARS
            }
            buf_dist_cjk_all = {
                t for t in buf_matched_toks if _is_cjk_char(t) and t not in _ALL_PARTICLE_CHARS
            }
            if strip_ja:
                next_dist_set = set(_distinctive_cjk_chars(next_tokens, strip_ja=True))
                chunk_dist_cjk_all &= next_dist_set
                buf_dist_cjk_all &= next_dist_set

            early_ok_buf = (
                current_progress >= 0.85
                or self._has_early_next_guard(
                    next_idx,
                    set(),
                    buf_dist_cjk,
                    buf_first_p,
                    is_cjk=True,
                    cur_shared_set=cur_full_set,
                )
            )
            early_ok_chunk = (
                current_progress >= 0.85
                or self._has_early_next_guard(
                    next_idx,
                    set(),
                    chunk_dist_cjk,
                    chunk_first_p,
                    is_cjk=True,
                    cur_shared_set=cur_full_set,
                )
            )

            # Strong rolling/chunk match inside next_idx (require real span score >= 0.45
            # so scattered chars across a long sentence never trigger conf=0.28 advances).
            if (
                early_ok_buf
                and len(buf_dist_cjk) >= 2
                and len(buf_dist_cjk_all) >= 2
                and buf_eval.score >= 0.45
                and (buf_eval.score >= 0.58 or buf_eval.matched_dist_cjk_bigrams >= 1)
                and (current_progress >= 0.70 or bool(buf_dist_cjk_all - cur_rem_set))
            ):
                if (
                    current_progress >= 0.85
                    and buf_first_p > 0.55
                    and self._is_tail_echo_of_recent_sent(chunk_tokens, set(), chunk_dist_cjk)
                ):
                    return False, best_score, best_end
                return True, best_score, _safe_next_cursor(buf_first_p, best_end)

            # Lowered bar when current sentence is nearly finished / complete
            if (
                current_progress >= 0.85
                and len(chunk_dist_cjk_all) >= 1
                and len(next_matched_toks) >= 2
                and next_eval.score >= 0.45
                and next_eval.score >= cur_rem_eval.score
            ):
                if (
                    chunk_first_p > 0.55
                    and self._is_tail_echo_of_recent_sent(chunk_tokens, set(), chunk_dist_cjk)
                ):
                    return False, best_score, best_end
                return True, best_score, _safe_next_cursor(chunk_first_p, best_end)

            # Two consecutive frames matching inside next_idx (still gated by early guard!)
            if early_ok_chunk and len(chunk_dist_cjk_all) >= 1 and next_eval.score >= cur_rem_eval.score:
                if self._final_step - self._last_next_hit_step <= 2:
                    self._next_hit_streak += 1
                else:
                    self._next_hit_streak = 1
                self._last_next_hit_step = self._final_step
                if self._next_hit_streak >= 2:
                    return True, best_score, _safe_next_cursor(chunk_first_p, best_end)
            return False, best_score, best_end

        # Latin / English token matching anywhere inside next_idx
        chunk_content_hits = {
            t for t in next_matched_toks if not _is_cjk_char(t) and not _is_stopword_or_particle(t)
        }
        buf_content_hits = {
            t for t in buf_matched_toks if not _is_cjk_char(t) and not _is_stopword_or_particle(t)
        }
        # Only count novel content hits when current is not yet finished so shared words
        # spoken during current (e.g. "now", "videos") cannot satisfy the early-jump count.
        buf_novel_from_cur = buf_dist_en - cur_full_set
        chunk_novel_from_cur = chunk_dist_en - cur_full_set
        novel_buf_hits = buf_content_hits - cur_rem_set

        early_ok_buf = (
            current_progress >= 0.85
            or self._has_early_next_guard(
                next_idx,
                buf_dist_en,
                set(),
                buf_first_p,
                is_cjk=False,
                cur_shared_set=cur_full_set,
            )
            and (
                len(buf_novel_from_cur) >= (1 if self._sent_content_count[next_idx] <= 2 else 2)
                or len(chunk_dist_en) >= (1 if self._sent_content_count[next_idx] <= 2 else 2)
            )
        )
        early_ok_chunk = (
            current_progress >= 0.85
            or self._has_early_next_guard(
                next_idx,
                chunk_dist_en,
                set(),
                chunk_first_p,
                is_cjk=False,
                cur_shared_set=cur_full_set,
            )
        )

        # 1. Strong cumulative rolling-buffer or chunk match anywhere in next_idx
        if (
            early_ok_buf
            and len(buf_content_hits) >= 2
            and (current_progress >= 0.70 or len(novel_buf_hits) >= 1 or buf_eval.score > cur_rem_eval.score)
            and (len(chunk_content_hits) >= 1 or next_eval.score >= 0.40)
        ):
            if (
                current_progress >= 0.85
                and buf_first_p > 0.55
                and self._is_tail_echo_of_recent_sent(chunk_tokens, chunk_dist_en, set())
            ):
                return False, best_score, best_end
            return (
                True,
                max(best_score, 0.75 if len(buf_content_hits) >= 2 else 0.0),
                _safe_next_cursor(buf_first_p, best_end),
            )

        if (
            early_ok_chunk
            and next_eval.score >= 0.58
            and len(chunk_content_hits) >= 1
            and (current_progress >= 0.70 or bool(chunk_novel_from_cur) or next_eval.score > cur_rem_eval.score)
        ):
            if (
                current_progress >= 0.85
                and chunk_first_p > 0.55
                and self._is_tail_echo_of_recent_sent(chunk_tokens, chunk_dist_en, set())
            ):
                return False, best_score, best_end
            return True, next_eval.score, _safe_next_cursor(chunk_first_p, best_end)

        # 2. Lowered bar when current sentence is already at >= 0.85 progress (prevents prog=1.00 deadlocks)
        if (
            current_progress >= 0.85
            and (len(chunk_content_hits) >= 1 or len(next_matched_toks) >= 2)
            and (next_eval.score >= 0.45 or len(next_matched_toks) >= 3)
            and (len(chunk_content_hits - cur_rem_set) >= 1 or next_eval.score >= cur_rem_eval.score)
        ):
            if (
                chunk_first_p > 0.55
                and self._is_tail_echo_of_recent_sent(chunk_tokens, chunk_dist_en, set())
            ):
                return False, best_score, best_end
            return True, max(next_eval.score, 0.72), _safe_next_cursor(chunk_first_p, best_end)

        # 3. Two consecutive frames each matching >= 1 distinctive token inside next_idx (gated by early guard)
        if (
            early_ok_chunk
            and len(chunk_content_hits) >= 1
            and (
                current_progress >= 0.70
                or bool(chunk_novel_from_cur)
                or next_eval.score > cur_rem_eval.score
            )
        ):
            if self._final_step - self._last_next_hit_step <= 2:
                self._next_hit_streak += 1
            else:
                self._next_hit_streak = 1
            self._last_next_hit_step = self._final_step
            if self._next_hit_streak >= 2:
                return True, max(best_score, 0.72), _safe_next_cursor(chunk_first_p, best_end)

        return False, best_score, best_end

    def set_tracking_mode(self, mode: str) -> TrackingMode:
        """Validates and updates tracking mode live, clearing pending candidates."""
        norm = (mode or "").strip().lower()
        if norm not in VALID_TRACKING_MODES:
            raise ValueError(
                f"Invalid tracking_mode '{mode}'. Expected one of: presentation, strict_lock."
            )
        self.tracking_mode = norm  # type: ignore[assignment]
        self._pending_candidate = None
        self._pending_nearby = None
        if self.tracking_state == "relocking":
            self.tracking_state = "off_script"
        return self.tracking_mode

    def context_hint(self) -> str:
        """Returns current + next 2 speakable sentences for STT prompt hinting."""
        if not self.sentences or not self._speakable_indices:
            return ""
        cur_rank = self._pos_in_speakable.get(self.current_index, 0)
        hint_indices = self._speakable_indices[cur_rank : cur_rank + 3]
        return " ".join(self.sentences[i] for i in hint_indices)

    def jump(self, index: int, *, epoch: int | None = None) -> TeleprompterCue:
        """Manual override (click/arrow keys/undo) advancing jump_epoch and resetting state."""
        if epoch is not None:
            self.jump_epoch = max(self.jump_epoch + 1, int(epoch))
        else:
            self.jump_epoch += 1
        self._clear_recent_tokens()
        self._consecutive_misses = 0
        self._pending_candidate = None
        self._pending_nearby = None
        self._last_advance_ts = 0.0
        self._last_advanced_from_idx = None
        self._reset_next_hit_streak()
        self.tracking_state = "tracking"
        if not self.sentences:
            self.current_index = 0
            self._token_cursor = 0
            return TeleprompterCue(
                current_index=0,
                next_index=0,
                matched_text="",
                confidence=1.0,
                off_script=False,
                tracking_state="tracking",
                jumped_from=None,
                jump_epoch=self.jump_epoch,
                intra_sentence_progress=0.0,
                matched_token_index=None,
            )
        clamped = max(0, min(index, len(self.sentences) - 1))
        self.current_index = self._snap_to_speakable(clamped)
        self._token_cursor = self._sent_ranges[self.current_index][0]
        return TeleprompterCue(
            current_index=self.current_index,
            next_index=self.next_index,
            matched_text=self.sentences[self.current_index],
            confidence=1.0,
            off_script=False,
            tracking_state="tracking",
            jumped_from=None,
            jump_epoch=self.jump_epoch,
            intra_sentence_progress=0.0,
            matched_token_index=0,
        )

    def _is_short_sentence(self, sent_idx: int) -> bool:
        if sent_idx < 0 or sent_idx >= len(self.sentences):
            return False
        if self._sent_cjk_len[sent_idx] >= self._sent_content_count[sent_idx] * 2 and self._sent_cjk_len[sent_idx] > 0:
            return self._sent_cjk_len[sent_idx] <= 8
        return self._sent_content_count[sent_idx] <= 4

    def _token_weight(self, tok: str) -> float:
        if tok in self._idf:
            return self._idf[tok]
        if _is_stopword_or_particle(tok):
            return 0.2
        return 1.0

    def _tokens_match(self, a: str, b: str) -> bool:
        if a == b:
            return True
        if _is_stopword_or_particle(a) or _is_stopword_or_particle(b):
            return False
        if len(a) >= 4 and len(b) >= 4 and abs(len(a) - len(b)) <= 2:
            return SequenceMatcher(None, a, b).ratio() >= 0.72
        return False

    def _is_cjk_dominant(self, tokens: list[str]) -> bool:
        if not tokens:
            return False
        cjk_count = sum(1 for tok in tokens if _is_cjk_char(tok))
        return cjk_count >= len(tokens) * 0.6

    def _evaluate_span(self, query_tokens: list[str], span_tokens: list[str]) -> _SpanEval:
        is_cjk = self._is_cjk_dominant(query_tokens)
        if not query_tokens or not span_tokens:
            return _SpanEval(0.0, 0, 0, 0, 0, 0, 0, is_cjk)

        strip_ja = self._strip_ja_fillers_enabled or any(
            "\u3040" <= t <= "\u30ff" for t in query_tokens
        )

        if is_cjk:
            q_dist_chars = _distinctive_cjk_chars(query_tokens, strip_ja=strip_ja)
            if not q_dist_chars:
                return _SpanEval(0.0, 0, 0, 0, 0, 0, 0, True)
            q_raw_bigrams = _extract_cjk_bigrams(query_tokens)
            s_raw_bigrams = _extract_cjk_bigrams(span_tokens)
            q_dist_bigrams = _extract_distinctive_cjk_bigrams(query_tokens, strip_ja=strip_ja)
            s_dist_bigrams = _extract_distinctive_cjk_bigrams(span_tokens, strip_ja=strip_ja)
            matched_raw_bigrams = len(q_raw_bigrams & s_raw_bigrams)
            matched_dist_bigrams = len(q_dist_bigrams & s_dist_bigrams)
        else:
            q_content_tokens = [
                t for t in query_tokens if not _is_cjk_char(t) and not _is_stopword_or_particle(t)
            ]
            if not q_content_tokens:
                return _SpanEval(0.0, 0, 0, 0, 0, 0, 0, False)
            matched_raw_bigrams = 0
            matched_dist_bigrams = 0
            q_dist_bigrams = set()
            q_raw_bigrams = set()

        used_span: set[int] = set()
        total_q_w = 0.0
        matched_q_w = 0.0
        matched_content_set: set[str] = set()
        matched_cjk_chars = 0
        matched_dist_cjk_chars = 0

        for qt in query_tokens:
            qw = self._token_weight(qt)
            total_q_w += qw
            exact_idx = next(
                (i for i, st in enumerate(span_tokens) if i not in used_span and st == qt),
                None,
            )
            if exact_idx is not None:
                used_span.add(exact_idx)
                matched_q_w += qw
                if _is_cjk_char(qt):
                    matched_cjk_chars += 1
                    if qt not in _ALL_PARTICLE_CHARS:
                        matched_dist_cjk_chars += 1
                elif not _is_stopword_or_particle(qt):
                    matched_content_set.add(qt)
                continue
            fuzzy_idx = next(
                (
                    i
                    for i, st in enumerate(span_tokens)
                    if i not in used_span and self._tokens_match(qt, st)
                ),
                None,
            )
            if fuzzy_idx is not None:
                used_span.add(fuzzy_idx)
                matched_q_w += qw * 0.85
                if _is_cjk_char(qt):
                    matched_cjk_chars += 1
                    if qt not in _ALL_PARTICLE_CHARS:
                        matched_dist_cjk_chars += 1
                elif not _is_stopword_or_particle(qt):
                    matched_content_set.add(qt)

        if matched_q_w <= 0.0 or total_q_w <= 0.0:
            return _SpanEval(0.0, 0, 0, 0, 0, 0, 0, is_cjk)

        idf_recall = matched_q_w / total_q_w

        if is_cjk:
            bigram_recall = (
                (matched_dist_bigrams / float(len(q_dist_bigrams)))
                if q_dist_bigrams
                else (matched_raw_bigrams / float(len(q_raw_bigrams)) if q_raw_bigrams else 0.0)
            )
            q_str = "".join(query_tokens)
            s_str = "".join(span_tokens)
            char_ratio = SequenceMatcher(None, q_str, s_str).ratio() if q_str and s_str else 0.0
            score = min(1.0, idf_recall * 0.45 + bigram_recall * 0.35 + char_ratio * 0.20)
            if matched_raw_bigrams == 0:
                score = min(score, 0.25)
            span_dist_set = set(_distinctive_cjk_chars(span_tokens, strip_ja=strip_ja))
            q_dist_list = _distinctive_cjk_chars(query_tokens, strip_ja=strip_ja)
            dist_overlap = sum(1 for ch in q_dist_list if ch in span_dist_set)
            matched_dist_cjk_chars = min(matched_dist_cjk_chars, dist_overlap)
            if matched_dist_bigrams == 0 and len(q_dist_list) >= 2:
                score = min(score, 0.30)
            return _SpanEval(
                score=round(score, 3),
                matched_content_words=len(matched_content_set),
                query_content_words=0,
                matched_cjk_chars=matched_cjk_chars,
                matched_dist_cjk_chars=matched_dist_cjk_chars,
                matched_cjk_bigrams=matched_raw_bigrams,
                matched_dist_cjk_bigrams=matched_dist_bigrams,
                is_cjk=True,
            )

        tok_seq_ratio = SequenceMatcher(None, query_tokens, span_tokens).ratio()
        score = min(1.0, idf_recall * 0.68 + tok_seq_ratio * 0.32)
        q_content_unique = {
            t for t in query_tokens if not _is_cjk_char(t) and not _is_stopword_or_particle(t)
        }
        return _SpanEval(
            score=round(score, 3),
            matched_content_words=len(matched_content_set),
            query_content_words=len(q_content_unique),
            matched_cjk_chars=matched_cjk_chars,
            matched_dist_cjk_chars=matched_dist_cjk_chars,
            matched_cjk_bigrams=0,
            matched_dist_cjk_bigrams=0,
            is_cjk=False,
        )

    def _has_content_evidence(
        self,
        ev: _SpanEval,
        sent_idx: int,
        *,
        for_jump: bool,
        allow_short_adjacent: bool = False,
    ) -> bool:
        if sent_idx < 0 or sent_idx >= len(self.sentences):
            return False

        is_short = self._is_short_sentence(sent_idx)
        cur_rank = self._pos_in_speakable.get(self.current_index)
        sent_rank = self._pos_in_speakable.get(sent_idx)
        rank_dist = (
            abs(sent_rank - cur_rank)
            if cur_rank is not None and sent_rank is not None
            else abs(sent_idx - self.current_index)
        )
        if allow_short_adjacent and is_short and rank_dist <= 1:
            if ev.is_cjk:
                return (
                    ev.matched_cjk_chars >= 2
                    and ev.matched_dist_cjk_chars >= 1
                    and ev.score >= 0.65
                )
            return ev.matched_content_words >= 1 and ev.score >= 0.65

        if ev.is_cjk:
            sent_cjk = self._sent_cjk_len[sent_idx]
            sent_dist = self._sent_dist_cjk_len[sent_idx]
            sent_dist_bg = self._sent_dist_bigrams_len[sent_idx]
            if sent_dist == 0:
                return False
            if for_jump:
                req_chars = 5
                req_bg = 2
                char_ok = ev.matched_cjk_chars >= min(req_chars, sent_cjk) and (
                    ev.matched_dist_cjk_chars >= min(3, sent_dist)
                )
                bg_ok = ev.matched_dist_cjk_bigrams >= min(req_bg, max(1, sent_dist_bg)) and (
                    ev.matched_dist_cjk_chars >= min(3, sent_dist)
                )
                if sent_cjk < 5:
                    return ev.matched_dist_cjk_chars >= sent_dist and ev.matched_cjk_bigrams >= (
                        1 if sent_cjk >= 2 else 0
                    )
                return char_ok or bg_ok
            min_chars = min(4, sent_cjk)
            min_dist_bg = 1 if sent_dist_bg >= 1 else 0
            return (
                ev.matched_cjk_chars >= min_chars
                and ev.matched_dist_cjk_chars >= min(3, sent_dist)
                and ev.matched_dist_cjk_bigrams >= min_dist_bg
            )

        sent_content = self._sent_content_count[sent_idx]
        if sent_content == 0:
            return False
        if for_jump:
            if sent_content >= 3:
                return ev.matched_content_words >= 3 or (
                    ev.matched_content_words >= 2
                    and ev.query_content_words == 2
                    and ev.score >= 0.78
                )
            return ev.matched_content_words >= max(1, sent_content)
        return ev.matched_content_words >= min(2, sent_content)

    def _find_best_span(
        self,
        query_tokens: list[str],
        start_pos: int,
        end_pos: int,
        *,
        proximity_ref: int | None = None,
    ) -> tuple[_SpanEval, int, int]:
        empty_eval = _SpanEval(0.0, 0, 0, 0, 0, 0, 0, self._is_cjk_dominant(query_tokens))
        if not query_tokens or start_pos >= end_pos:
            return empty_eval, start_pos, start_pos

        q_len = len(query_tokens)
        query_set = set(query_tokens)
        stream = self._stream_tokens
        max_len = min(end_pos - start_pos, max(q_len + 2, int(q_len * 1.35)))
        min_len = max(1, min(q_len, end_pos - start_pos))
        ref = self._token_cursor if proximity_ref is None else proximity_ref

        anchor_starts: set[int] = set()
        for pos in range(start_pos, end_pos):
            tok = stream[pos]
            if tok in query_set:
                anchor_starts.add(pos)
                if pos > start_pos:
                    anchor_starts.add(pos - 1)
            elif len(tok) >= 4:
                for qt in query_set:
                    if len(qt) >= 4 and qt[0] == tok[0] and abs(len(qt) - len(tok)) <= 2:
                        anchor_starts.add(pos)
                        break

        if not anchor_starts:
            return empty_eval, start_pos, start_pos

        best_eval = empty_eval
        best_rank = -1.0
        best_start = start_pos
        best_end = start_pos

        candidate_lengths = sorted({min_len, q_len, max_len})
        if q_len >= 4:
            candidate_lengths = sorted({max(2, q_len - 1), q_len, min(max_len, q_len + 1), max_len})

        for s in sorted(anchor_starts):
            for span_len in candidate_lengths:
                e = s + span_len
                if e > end_pos:
                    continue
                ev = self._evaluate_span(query_tokens, stream[s:e])
                if ev.score <= 0.0:
                    continue
                dist_from_ref = abs(s - ref)
                rank = ev.score - min(0.06, dist_from_ref * 0.0012)
                if rank > best_rank or (abs(rank - best_rank) < 1e-6 and e > best_end):
                    best_rank = rank
                    best_eval = ev
                    best_start = s
                    best_end = e

        return best_eval, best_start, best_end

    def _trim_leading_junk_for_range(
        self,
        query_tokens: list[str],
        start_pos: int,
        end_pos: int,
    ) -> list[str] | None:
        if len(query_tokens) <= 6 or start_pos >= end_pos:
            return None
        range_content = {
            tok
            for tok in self._stream_tokens[start_pos:end_pos]
            if not _is_stopword_or_particle(tok)
        }
        if not range_content:
            return None
        first_hit = next(
            (i for i, qt in enumerate(query_tokens) if qt in range_content),
            None,
        )
        if first_hit is None or first_hit == 0:
            return None
        suffix = query_tokens[first_hit:]
        if len(suffix) < 4:
            return None
        return suffix

    def _match_range_with_cross_sentence(
        self,
        chunk_tokens: list[str],
        start_pos: int,
        end_pos: int,
        *,
        allow_leading_trim: bool = True,
        proximity_ref: int | None = None,
    ) -> tuple[_SpanEval, int, int, list[str]]:
        best_eval, m_start, m_end = self._find_best_span(
            chunk_tokens,
            start_pos,
            end_pos,
            proximity_ref=proximity_ref,
        )
        match_tokens = chunk_tokens

        if allow_leading_trim and best_eval.score < 0.72:
            trimmed_q = self._trim_leading_junk_for_range(chunk_tokens, start_pos, end_pos)
            if trimmed_q is not None:
                t_eval, t_start, t_end = self._find_best_span(
                    trimmed_q,
                    start_pos,
                    end_pos,
                    proximity_ref=proximity_ref,
                )
                if t_eval.score > best_eval.score + 0.05:
                    best_eval, m_start, m_end, match_tokens = t_eval, t_start, t_end, trimmed_q

        return best_eval, m_start, m_end, match_tokens

    def _trim_span_end(self, query_tokens: list[str], start: int, end: int) -> int:
        q_set = set(query_tokens)
        last_matched = end
        for pos in range(end - 1, start - 1, -1):
            tok = self._stream_tokens[pos]
            if tok in q_set:
                last_matched = pos + 1
                break
            if (
                len(tok) >= 4
                and not _is_stopword_or_particle(tok)
                and any(len(qt) >= 4 and self._tokens_match(qt, tok) for qt in q_set)
            ):
                last_matched = pos + 1
                break
        return max(start + 1, last_matched)

    def _local_threshold(self, ev: _SpanEval, match_tokens: list[str], hit_sent: int) -> float:
        if hit_sent > self.current_index:
            return 0.50
        if ev.is_cjk:
            return 0.48
        if len(match_tokens) <= 2:
            return 0.62
        return 0.48

    def _make_cue(
        self,
        *,
        matched_text: str,
        confidence: float,
        off_script: bool,
        jumped_from: int | None = None,
        cursor_pos: int | None = None,
    ) -> TeleprompterCue:
        pos = self._token_cursor if cursor_pos is None else cursor_pos
        progress, rel_tok = self._compute_sentence_progress(self.current_index, pos)
        return TeleprompterCue(
            current_index=self.current_index,
            next_index=self.next_index,
            matched_text=matched_text,
            confidence=confidence,
            off_script=off_script,
            tracking_state=self.tracking_state,
            jumped_from=jumped_from,
            jump_epoch=self.jump_epoch,
            intra_sentence_progress=progress,
            matched_token_index=rel_tok,
        )

    def _should_advance_from_current(self, effective_cursor: int) -> bool:
        """Advances smoothly when progress >= advance_tail_ratio OR final distinctive token spoken."""
        if self._next_speakable_after(self.current_index) == self.current_index:
            return False
        s_start, s_end = self._sent_ranges[self.current_index]
        sent_len = max(1, s_end - s_start)
        progress = (effective_cursor - s_start) / float(sent_len)
        if progress >= self.advance_tail_ratio and (s_end - effective_cursor) <= 2:
            return True
        last_dist = self._sent_last_dist_pos[self.current_index]
        if last_dist is not None and effective_cursor > last_dist and progress >= 0.72:
            return True
        return False

    def _has_next_boundary_entry(self, chunk_tokens: list[str]) -> bool:
        """Detects when speech clearly crosses into the opening tokens of next speakable sentence."""
        next_idx = self._next_speakable_after(self.current_index)
        if next_idx == self.current_index:
            return False
        next_tokens = self._sent_tokens[next_idx]
        if not next_tokens:
            return False
        opening = next_tokens[: min(6, len(next_tokens))]
        is_cjk = self._is_cjk_dominant(chunk_tokens)
        if is_cjk:
            op_set = set(opening)
            hits = sum(1 for t in chunk_tokens if t in op_set)
            dist_hits = sum(1 for t in chunk_tokens if t in op_set and t not in _ALL_PARTICLE_CHARS)
            return hits >= 3 and dist_hits >= 2
        op_content = {t for t in opening if not _is_stopword_or_particle(t)}
        matched = {t for t in chunk_tokens if t in op_content}
        return len(matched) >= 2

    def process_transcript(self, spoken_text: str, *, is_final: bool = True) -> TeleprompterCue:
        """Processes a spoken utterance with bidirectional nearby tracking and hysteresis.

        Interim hypotheses (``is_final=False``) are strictly read-only and never mutate state.
        """
        if not self.sentences or not self._stream_tokens:
            return TeleprompterCue(
                current_index=0,
                next_index=0,
                matched_text="",
                confidence=0.0,
                off_script=True,
                tracking_state=self.tracking_state,
                jumped_from=None,
                jump_epoch=self.jump_epoch,
                intra_sentence_progress=0.0,
                matched_token_index=None,
            )

        if not is_final:
            return self._make_cue(
                matched_text="",
                confidence=0.0,
                off_script=(self.tracking_state != "tracking"),
                jumped_from=None,
            )

        chunk_tokens = _extract_stream_tokens(spoken_text, self.language)
        if len(chunk_tokens) < 2 or self._is_short_filler_only(chunk_tokens):
            # Ignore ultra-short / filler-only utterances for miss counting and hold calmly.
            return self._make_cue(
                matched_text="",
                confidence=0.0,
                off_script=(self.tracking_state == "off_script"),
                jumped_from=None,
            )

        now_ts = time.monotonic()
        self._final_step += 1

        # Build cumulative deduplicated rolling buffer (~3.0s) before local evaluation so
        # fragmented 1.4s chunks across sentence boundaries can still accumulate evidence.
        cutoff = now_ts - self._rolling_window_seconds
        while self._recent_entries and self._recent_entries[0][0] < cutoff:
            self._recent_entries.popleft()
        combined_tokens = _merge_overlapping_tokens(self._recent_tokens, chunk_tokens)[
            -self._rolling_buffer_size :
        ]

        # 1. Forward local window: current speakable sentence (allowing repeats) and next speakable (+1)
        cur_start, _cur_end = self._sent_ranges[self.current_index]
        cur_progress, _cur_rel = self._compute_sentence_progress(
            self.current_index, self._token_cursor
        )
        prev_sp = self._prev_speakable_before(self.current_index)
        if prev_sp != self.current_index and self._token_cursor < cur_start:
            prev_start = self._sent_ranges[prev_sp][0]
            local_start = max(prev_start, self._token_cursor - 6)
        else:
            local_start = cur_start
        next_idx = self._next_speakable_after(self.current_index)
        local_end = self._sent_ranges[next_idx][1]

        best_eval, m_start, m_end, match_tokens = self._match_range_with_cross_sentence(
            chunk_tokens,
            local_start,
            local_end,
            allow_leading_trim=True,
        )

        # Rolling speech buffer continuation (only when current chunk itself overlaps the local window)
        if self._recent_tokens and best_eval.score >= 0.25:
            buf_start = max(local_start, self._token_cursor - len(self._recent_tokens))
            buf_eval, b_start, b_end = self._find_best_span(combined_tokens, buf_start, local_end)
            if b_end > self._token_cursor and buf_eval.score > best_eval.score + 0.03:
                chunk_hits_in_span = self._matched_span_tokens(chunk_tokens, b_start, b_end)
                if chunk_hits_in_span:
                    best_eval, m_start, m_end = buf_eval, b_start, b_end
                    m_end = self._trim_span_end(chunk_tokens, b_start, b_end)
                    match_tokens = chunk_tokens

        local_matched = False
        if m_end > m_start and best_eval.score > 0.0:
            trimmed_end = self._trim_span_end(match_tokens, m_start, m_end)
            hit_sent = self._stream_sent_idx[
                max(0, min(len(self._stream_sent_idx) - 1, trimmed_end - 1))
            ]
            threshold = self._local_threshold(best_eval, match_tokens, hit_sent)
            ev_sent = min(max(hit_sent, 0), len(self.sentences) - 1)
            if best_eval.score >= threshold and self._has_content_evidence(
                best_eval, ev_sent, for_jump=False, allow_short_adjacent=True
            ):
                if match_tokens is not chunk_tokens and best_eval.is_cjk:
                    direct_ev = self._evaluate_span(chunk_tokens, self._stream_tokens[m_start:m_end])
                    local_matched = direct_ev.score >= 0.30
                else:
                    local_matched = True

        if local_matched:
            trimmed_end = self._trim_span_end(match_tokens, m_start, m_end)
            hit_sent = self._stream_sent_idx[
                max(0, min(len(self._stream_sent_idx) - 1, trimmed_end - 1))
            ]

            # Unified EN/JA guard when Step 1 lands in next_idx directly
            if hit_sent > self.current_index:
                cand_next = self._next_speakable_after(self.current_index)
                dist_en, dist_cjk, first_p, _last_p = self._span_distinctive_info(
                    match_tokens, cand_next, m_start, trimmed_end
                )
                is_cjk_chunk = self._is_cjk_dominant(match_tokens)
                cur_full_set = set(self._sent_tokens[self.current_index])
                blocked_early = False
                if cur_progress < 0.85:
                    if not self._has_early_next_guard(
                        cand_next,
                        dist_en,
                        dist_cjk,
                        first_p,
                        is_cjk=is_cjk_chunk,
                        cur_shared_set=cur_full_set,
                    ):
                        blocked_early = True
                elif (
                    not self._is_short_sentence(cand_next)
                    and first_p > 0.55
                    and self._is_tail_echo_of_recent_sent(match_tokens, dist_en, dist_cjk)
                ):
                    blocked_early = True

                if blocked_early:
                    # Fall back to matching strictly inside current sentence so tail chunks
                    # (e.g. 'この配信にな。') still advance cursor inside current instead of jumping early.
                    cur_end = self._sent_ranges[self.current_index][1]
                    c_ev, c_s, c_e, c_toks = self._match_range_with_cross_sentence(
                        chunk_tokens,
                        local_start,
                        cur_end,
                        allow_leading_trim=True,
                    )
                    tail_ok = (
                        cur_progress >= 0.65
                        and c_e > c_s
                        and c_ev.score >= 0.55
                        and (
                            (c_ev.is_cjk and c_ev.matched_cjk_chars >= 2 and c_ev.matched_cjk_bigrams >= 1)
                            or ((not c_ev.is_cjk) and (c_ev.matched_content_words >= 1 or c_ev.score >= 0.72))
                        )
                    )
                    if c_e > c_s and (
                        (
                            c_ev.score >= self._local_threshold(c_ev, c_toks, self.current_index)
                            and self._has_content_evidence(
                                c_ev, self.current_index, for_jump=False, allow_short_adjacent=True
                            )
                        )
                        or tail_ok
                    ):
                        best_eval, m_start, m_end, match_tokens = c_ev, c_s, c_e, c_toks
                        trimmed_end = self._trim_span_end(match_tokens, m_start, m_end)
                        hit_sent = self.current_index
                    else:
                        local_matched = False

        # Allow short tail completion chunks (e.g. 'になります。' when cursor is already >= 0.65)
        # to advance/finish current sentence cleanly instead of stalling or falling into Step 1b.
        if not local_matched and cur_progress >= 0.65:
            cur_end = self._sent_ranges[self.current_index][1]
            tail_start = max(cur_start, self._token_cursor - 2)
            t_ev, t_s, t_e, t_toks = self._match_range_with_cross_sentence(
                chunk_tokens,
                tail_start,
                cur_end,
                allow_leading_trim=False,
                proximity_ref=self._token_cursor,
            )
            if t_e > t_s and t_ev.score >= 0.55 and (
                (t_ev.is_cjk and t_ev.matched_cjk_chars >= 2 and t_ev.matched_cjk_bigrams >= 1)
                or ((not t_ev.is_cjk) and (t_ev.matched_content_words >= 1 or t_ev.score >= 0.72))
            ):
                best_eval, m_start, m_end, match_tokens = t_ev, t_s, t_e, t_toks
                local_matched = True

        if local_matched:
            trimmed_end = self._trim_span_end(match_tokens, m_start, m_end)
            effective_cursor = max(self._token_cursor, trimmed_end)
            old_idx = self.current_index
            self._token_cursor = effective_cursor
            self._consecutive_misses = 0
            self._pending_candidate = None
            self._pending_nearby = None
            self.tracking_state = "tracking"

            hit_sent = self._stream_sent_idx[
                max(0, min(len(self._stream_sent_idx) - 1, effective_cursor - 1))
            ]
            advanced_from_finishing_cur = False
            if hit_sent > self.current_index:
                cand_next = self._next_speakable_after(self.current_index)
                self.current_index = cand_next
                # Prevent tail-echo / late-landing inside next_idx from priming cursor at prog=1.00
                _de, _dc, first_p, _lp = self._span_distinctive_info(
                    match_tokens, cand_next, m_start, trimmed_end
                )
                if cur_progress >= 0.85 and not self._is_short_sentence(cand_next) and first_p > 0.55:
                    self._token_cursor = self._sent_ranges[cand_next][0]
                    effective_cursor = self._token_cursor
            elif hit_sent == self.current_index and (
                self._should_advance_from_current(effective_cursor)
                or self._has_next_boundary_entry(chunk_tokens)
            ):
                cand_next = self._next_speakable_after(self.current_index)
                if cand_next != self.current_index:
                    self.current_index = cand_next
                    advanced_from_finishing_cur = True

            if advanced_from_finishing_cur:
                # Reset next_idx cursor to s_start (prog=0.00) unless opening tokens were spoken
                next_start = self._sent_ranges[self.current_index][0]
                _de, _dc, first_p, last_p = self._span_distinctive_info(
                    chunk_tokens, self.current_index
                )
                if (_de or _dc) and first_p <= 0.55:
                    sent_len = max(1, self._sent_ranges[self.current_index][1] - next_start)
                    self._token_cursor = max(next_start, next_start + int(round(last_p * sent_len)))
                else:
                    self._token_cursor = next_start
                effective_cursor = self._token_cursor

            if self.current_index > old_idx:
                self._record_forward_advance(old_idx, self.current_index, now_ts, chunk_tokens)
            else:
                self._append_recent_tokens(chunk_tokens, now_ts)

            return self._make_cue(
                matched_text=self.sentences[self.current_index],
                confidence=best_eval.score,
                off_script=False,
                jumped_from=None,
                cursor_pos=effective_cursor,
            )

        # 1b. Rolling-buffer / next-sentence advance check (eliminates prog=0.71..1.00 stalls)
        if next_idx != self.current_index:
            adv_ok, adv_conf, adv_cursor = self._check_next_sentence_advance(
                chunk_tokens,
                combined_tokens,
                cur_progress,
            )
            if adv_ok:
                old_idx = self.current_index
                self.current_index = next_idx
                next_start = self._sent_ranges[next_idx][0]
                self._token_cursor = max(next_start, adv_cursor)
                self._consecutive_misses = 0
                self._pending_candidate = None
                self._pending_nearby = None
                self.tracking_state = "tracking"
                self._record_forward_advance(old_idx, self.current_index, now_ts, chunk_tokens)
                return self._make_cue(
                    matched_text=self.sentences[self.current_index],
                    confidence=adv_conf,
                    off_script=False,
                    jumped_from=None,
                    cursor_pos=self._token_cursor,
                )

        # Keep recent tokens rolling across short/fragmented misses (cleared at 4 consecutive misses)
        self._append_recent_tokens(chunk_tokens, now_ts)

        # 2. Strict Lock mode never auto-skips (+2+) or auto-rewinds (-1/-2)
        if self.tracking_mode == "strict_lock":
            self._consecutive_misses += 1
            if self._consecutive_misses >= 4:
                self._clear_recent_tokens()
                self.tracking_state = "off_script"
            elif self.tracking_state != "off_script":
                self.tracking_state = "tracking"
            self._pending_candidate = None
            self._pending_nearby = None
            return self._make_cue(
                matched_text="",
                confidence=best_eval.score,
                off_script=(self.tracking_state == "off_script"),
                jumped_from=None,
            )

        in_backward_cooldown = self._is_in_backward_cooldown(now_ts)

        # 3. Presentation mode — Step A: Check pending far-jump 2-chunk confirmation FIRST.
        if self._pending_candidate is not None:
            cand_idx, cand_end_tok, proposed_at = self._pending_candidate
            if (
                self._final_step - proposed_at <= 2
                and 0 <= cand_idx < len(self.sentences)
                and self._speakable_mask[cand_idx]
                and not (cand_idx < self.current_index and in_backward_cooldown)
            ):
                confirm_start = self._sent_ranges[cand_idx][0]
                confirm_end_idx = self._next_speakable_after(cand_idx)
                confirm_end = self._sent_ranges[confirm_end_idx][1]
                c_eval, c_start, c_end, c_tokens = self._match_range_with_cross_sentence(
                    chunk_tokens,
                    confirm_start,
                    confirm_end,
                    allow_leading_trim=True,
                    proximity_ref=cand_end_tok,
                )
                if c_end > c_start:
                    c_trimmed_end = self._trim_span_end(c_tokens, c_start, c_end)
                    c_hit_sent = self._stream_sent_idx[
                        max(0, min(len(self._stream_sent_idx) - 1, c_trimmed_end - 1))
                    ]
                    if (
                        c_eval.score >= 0.48
                        and c_trimmed_end >= cand_end_tok - 4
                        and self._has_content_evidence(c_eval, c_hit_sent, for_jump=False)
                    ):
                        old_idx = self.current_index
                        confirmed_sent_idx = self._snap_to_speakable(max(cand_idx, c_hit_sent))
                        if confirmed_sent_idx == cand_idx and cand_idx >= old_idx:
                            cs_start, cs_end = self._sent_ranges[cand_idx]
                            progress = (c_trimmed_end - cs_start) / float(max(1, cs_end - cs_start))
                            next_after_cand = self._next_speakable_after(cand_idx)
                            if (
                                progress >= self.advance_tail_ratio
                                and (cs_end - c_trimmed_end) <= 1
                                and next_after_cand != cand_idx
                            ):
                                confirmed_sent_idx = next_after_cand
                        self.current_index = confirmed_sent_idx
                        self._token_cursor = max(cand_end_tok, c_trimmed_end)
                        self._consecutive_misses = 0
                        self._pending_candidate = None
                        self._pending_nearby = None
                        self._reset_next_hit_streak()
                        self.tracking_state = "tracking"
                        if self.current_index > old_idx:
                            self._record_forward_advance(old_idx, self.current_index, now_ts, chunk_tokens)
                        else:
                            self._clear_recent_tokens()
                            self._append_recent_tokens(chunk_tokens, now_ts)
                        old_rank = self._pos_in_speakable.get(old_idx, 0)
                        new_rank = self._pos_in_speakable.get(self.current_index, 0)
                        jumped_from = (
                            old_idx
                            if (abs(new_rank - old_rank) >= 2 or self.current_index < old_idx)
                            else None
                        )
                        return self._make_cue(
                            matched_text=self.sentences[self.current_index],
                            confidence=c_eval.score,
                            off_script=False,
                            jumped_from=jumped_from,
                        )
            else:
                self._pending_candidate = None

        # 4. Presentation mode — Step B: Unified Bidirectional Nearby Window in SPEAKABLE-RANK coordinates
        #    [max(0, cur_rank - lookbehind) .. min(S-1, cur_rank + lookahead)]
        #    Handles catch-up (+2, +3) and guarded backward repeat/rewind (-1, -2).
        cur_rank = self._pos_in_speakable.get(self.current_index, 0)
        win_rank_min = max(0, cur_rank - self.lookbehind_window)
        win_rank_max = min(len(self._speakable_indices) - 1, cur_rank + self.lookahead_window)
        win_speakable = self._speakable_indices[win_rank_min : win_rank_max + 1]
        win_min_sent = win_speakable[0]
        win_max_sent = win_speakable[-1]
        nearby_targets = [
            idx for idx in win_speakable if idx not in {self.current_index, next_idx}
        ]

        best_nearby_eval: _SpanEval | None = None
        best_nearby_idx = -1
        best_nearby_end = 0
        best_nearby_strong = False
        best_nearby_rank = -1.0
        best_nearby_tokens: frozenset[str] = frozenset()

        if nearby_targets:
            n_start = self._sent_ranges[win_min_sent][0]
            n_end = self._sent_ranges[win_max_sent][1]
            for idx in nearby_targets:
                if idx < self.current_index and in_backward_cooldown:
                    continue
                r_start = self._sent_ranges[idx][0]
                if idx < self.current_index:
                    # Backward rewind must match strictly inside the backward sentence itself,
                    # never inside current_index (which previously caused phantom 25->24 jumps).
                    r_end = self._sent_ranges[idx][1]
                else:
                    idx_next = min(win_max_sent, self._next_speakable_after(idx))
                    r_end = self._sent_ranges[idx_next][1]
                nb_eval, nm_start, nm_end, nb_tokens = self._match_range_with_cross_sentence(
                    chunk_tokens,
                    max(n_start, r_start),
                    min(n_end, r_end),
                    allow_leading_trim=True,
                    proximity_ref=r_start,
                )
                if nm_end <= nm_start or nb_eval.score < 0.52:
                    continue
                trimmed_nb_end = self._trim_span_end(nb_tokens, nm_start, nm_end)
                span_sent_end = self._stream_sent_idx[
                    max(0, min(len(self._stream_sent_idx) - 1, trimmed_nb_end - 1))
                ]
                if span_sent_end not in nearby_targets:
                    continue
                target_sent = span_sent_end
                if target_sent < self.current_index and in_backward_cooldown:
                    continue
                is_backward = target_sent < self.current_index
                ev_strong = (
                    (not is_backward)
                    and nb_eval.score >= 0.72
                    and self._has_content_evidence(
                        nb_eval, target_sent, for_jump=True, allow_short_adjacent=True
                    )
                    and self._has_single_frame_skip_evidence(nb_eval)
                )
                ev_agree = nb_eval.score >= 0.52 and self._has_content_evidence(
                    nb_eval, target_sent, for_jump=False, allow_short_adjacent=True
                )
                if not (ev_strong or ev_agree):
                    continue
                target_rank = self._pos_in_speakable.get(target_sent, cur_rank)
                dist = abs(target_rank - cur_rank)
                rank = nb_eval.score - dist * 0.015
                if rank > best_nearby_rank:
                    best_nearby_rank = rank
                    best_nearby_eval = nb_eval
                    best_nearby_idx = target_sent
                    best_nearby_end = trimmed_nb_end
                    best_nearby_strong = ev_strong
                    best_nearby_tokens = self._matched_span_tokens(nb_tokens, nm_start, trimmed_nb_end)

        if best_nearby_idx >= 0 and best_nearby_eval is not None:
            is_backward = best_nearby_idx < self.current_index
            if is_backward:
                # For ALL nearby backward moves (-1, -2): NEVER commit on a single overlapping frame.
                # Require 2 consecutive frames agreeing on the target where Frame 2 advances forward
                # within that backward sentence or introduces new non-echo tokens of it.
                agreed_two_frames = (
                    not in_backward_cooldown
                    and self._pending_nearby is not None
                    and self._pending_nearby[0] == best_nearby_idx
                    and (self._final_step - self._pending_nearby[2]) <= 2
                    and (
                        best_nearby_end > self._pending_nearby[1]
                        or bool(best_nearby_tokens - self._pending_nearby[3])
                    )
                )
                should_commit_nearby = agreed_two_frames
            else:
                agreed_two_frames = (
                    self._pending_nearby is not None
                    and self._pending_nearby[0] == best_nearby_idx
                    and (self._final_step - self._pending_nearby[2]) <= 2
                )
                should_commit_nearby = best_nearby_strong or agreed_two_frames

            if should_commit_nearby:
                old_idx = self.current_index
                self.current_index = best_nearby_idx
                self._token_cursor = best_nearby_end
                self._consecutive_misses = 0
                self._pending_candidate = None
                self._pending_nearby = None
                self._reset_next_hit_streak()
                self.tracking_state = "tracking"
                if self.current_index > old_idx:
                    self._record_forward_advance(old_idx, self.current_index, now_ts, chunk_tokens)
                else:
                    self._clear_recent_tokens()
                    self._append_recent_tokens(chunk_tokens, now_ts)
                jumped_from = old_idx if self.current_index != old_idx else None
                return self._make_cue(
                    matched_text=self.sentences[self.current_index],
                    confidence=best_nearby_eval.score,
                    off_script=False,
                    jumped_from=jumped_from,
                )
            self._pending_nearby = (
                best_nearby_idx,
                best_nearby_end,
                self._final_step,
                best_nearby_tokens,
            )
            self.tracking_state = "relocking"
            return self._make_cue(
                matched_text="",
                confidence=best_nearby_eval.score,
                off_script=True,
                jumped_from=None,
            )

        self._pending_nearby = None

        # 5. Presentation mode — Step C: Full-script background scan over SPEAKABLE sentences for far jumps (|delta| >= 4).
        excluded = set(win_speakable)
        best_cand_rank = -1.0
        best_cand_idx = -1
        best_cand_score = 0.0
        best_cand_end = 0

        for idx in self._speakable_indices:
            if idx in excluded:
                continue
            if idx < self.current_index and in_backward_cooldown:
                continue
            r_start = self._sent_ranges[idx][0]
            next_sp = self._next_speakable_after(idx)
            r_end = self._sent_ranges[next_sp][1]
            cand_eval, cm_start, cm_end, cand_tokens = self._match_range_with_cross_sentence(
                chunk_tokens,
                r_start,
                r_end,
                allow_leading_trim=False,
                proximity_ref=r_start,
            )
            if cm_end <= cm_start or cand_eval.score < 0.62:
                continue
            c_trimmed_end = self._trim_span_end(cand_tokens, cm_start, cm_end)
            end_sent = self._stream_sent_idx[
                max(0, min(len(self._stream_sent_idx) - 1, c_trimmed_end - 1))
            ]
            target_idx = end_sent if end_sent not in excluded and self._speakable_mask[end_sent] else idx
            if target_idx < self.current_index and in_backward_cooldown:
                continue
            if not self._has_content_evidence(cand_eval, target_idx, for_jump=True):
                continue
            target_rank = self._pos_in_speakable.get(target_idx, cur_rank)
            dist = abs(target_rank - cur_rank)
            rank = cand_eval.score - min(0.05, dist * 0.002)
            if rank > best_cand_rank:
                best_cand_rank = rank
                best_cand_idx = target_idx
                best_cand_score = cand_eval.score
                best_cand_end = c_trimmed_end

        self._consecutive_misses += 1
        if self._consecutive_misses >= 4:
            self._clear_recent_tokens()

        if best_cand_idx >= 0:
            self._pending_candidate = (best_cand_idx, best_cand_end, self._final_step)
            self.tracking_state = "relocking"
            return self._make_cue(
                matched_text="",
                confidence=best_cand_score,
                off_script=True,
                jumped_from=None,
            )

        self._pending_candidate = None
        if self._consecutive_misses >= 4:
            self.tracking_state = "off_script"
            return self._make_cue(
                matched_text="",
                confidence=best_eval.score,
                off_script=True,
                jumped_from=None,
            )

        # Stay calm in tracking state until sustained unmatched speech (>= 4 consecutive misses)
        if self.tracking_state != "off_script":
            self.tracking_state = "tracking"
        return self._make_cue(
            matched_text="",
            confidence=best_eval.score,
            off_script=(self.tracking_state == "off_script"),
            jumped_from=None,
        )
