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

VALID_TRACKING_MODES: frozenset[str] = frozenset({"presentation", "strict_lock"})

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


def split_script_sentences(text: str, language: str = "en") -> list[str]:
    """Splits a Markdown or plain script into clean speakable sentences."""
    if not text or not text.strip():
        return []

    cleaned_lines: list[str] = []
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        line = re.sub(r"^#{1,6}\s+", "", line)
        line = re.sub(r"^[-*+]\s+", "", line)
        line = re.sub(r"^\d+\.\s+", "", line)
        if line:
            cleaned_lines.append(line)

    sentences: list[str] = []
    for line in cleaned_lines:
        parts = re.split(r"(?<=[.!?。！？])\s*", line)
        for part in parts:
            s = part.strip()
            if s:
                sentences.append(s)
    return sentences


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
        rolling_window_seconds: float = 2.5,
        tracking_mode: TrackingMode = "presentation",
    ) -> None:
        self.sentences = list(sentences)
        self.language = language
        self.lookahead_window = max(1, lookahead_window)
        self.lookbehind_window = max(0, lookbehind_window)
        self.advance_tail_ratio = max(0.5, min(1.0, advance_tail_ratio))
        self.current_index = max(0, min(current_index, max(0, len(self.sentences) - 1)))
        self.tracking_mode: TrackingMode = (
            tracking_mode if tracking_mode in VALID_TRACKING_MODES else "presentation"
        )

        # Build flattened word/token stream mapping each token back to its sentence index
        self._stream_tokens: list[str] = []
        self._stream_sent_idx: list[int] = []
        self._sent_ranges: list[tuple[int, int]] = []
        self._sent_tokens: list[list[str]] = []

        for idx, sentence in enumerate(self.sentences):
            tokens = _extract_stream_tokens(sentence, self.language)
            start = len(self._stream_tokens)
            self._stream_tokens.extend(tokens)
            self._stream_sent_idx.extend([idx] * len(tokens))
            end = len(self._stream_tokens)
            self._sent_ranges.append((start, end))
            self._sent_tokens.append(tokens)

        # Per-script IDF weights over sentence frequencies, downweighting stopwords/particles.
        self._idf: dict[str, float] = {}
        n_sents = max(1, len(self.sentences))
        df: dict[str, int] = {}
        for tokens in self._sent_tokens:
            for tok in set(tokens):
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
        self._recent_entries: deque[tuple[float, list[str]]] = deque()
        self._recent_tokens: list[str] = []
        self._consecutive_misses: int = 0
        self._final_step: int = 0
        # Pending far-jump candidate: (target_sent_idx, end_tok, step_num)
        self._pending_candidate: tuple[int, int, int] | None = None
        # Pending nearby bidirectional confirmation: (target_sent_idx, end_tok, step_num)
        self._pending_nearby: tuple[int, int, int] | None = None
        self.tracking_state: str = "tracking"
        self.jump_epoch: int = 0

    @property
    def next_index(self) -> int:
        if not self.sentences:
            return 0
        return min(self.current_index + 1, len(self.sentences) - 1)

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
        """Returns current + upcoming sentences for STT prompt hinting."""
        if not self.sentences:
            return ""
        end = min(len(self.sentences), self.current_index + 3)
        return " ".join(self.sentences[self.current_index : end])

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
        self.current_index = max(0, min(index, len(self.sentences) - 1))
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
        if allow_short_adjacent and is_short and abs(sent_idx - self.current_index) <= 1:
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
            if len(tok) >= 4 and any(
                len(qt) >= 4 and SequenceMatcher(None, qt, tok).ratio() >= 0.72
                for qt in q_set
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
        if self.current_index + 1 >= len(self.sentences):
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
        """Detects when speech clearly crosses into the opening tokens of current + 1."""
        next_idx = self.current_index + 1
        if next_idx >= len(self.sentences):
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
        if len(chunk_tokens) < 2:
            return self._make_cue(
                matched_text="",
                confidence=0.0,
                off_script=True,
                jumped_from=None,
            )

        now_ts = time.monotonic()
        self._final_step += 1

        # 1. Forward local window: current sentence (allowing repeats) and next sentence (+1)
        cur_start, _cur_end = self._sent_ranges[self.current_index]
        if self.current_index > 0 and self._token_cursor < cur_start:
            prev_start = self._sent_ranges[self.current_index - 1][0]
            local_start = max(prev_start, self._token_cursor - 6)
        else:
            local_start = cur_start
        next_idx = min(len(self.sentences) - 1, self.current_index + 1)
        local_end = self._sent_ranges[next_idx][1]

        best_eval, m_start, m_end, match_tokens = self._match_range_with_cross_sentence(
            chunk_tokens,
            local_start,
            local_end,
            allow_leading_trim=True,
        )

        # Rolling speech buffer continuation (deduplicated across overlapping sliding frames)
        if self._recent_tokens and best_eval.score >= 0.25:
            combined = _merge_overlapping_tokens(self._recent_tokens, chunk_tokens)[
                -self._rolling_buffer_size :
            ]
            buf_start = max(local_start, self._token_cursor - len(self._recent_tokens))
            buf_eval, b_start, b_end = self._find_best_span(combined, buf_start, local_end)
            if b_end > self._token_cursor and buf_eval.score > best_eval.score + 0.03:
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
            effective_cursor = max(self._token_cursor, trimmed_end)
            self._token_cursor = effective_cursor
            self._append_recent_tokens(chunk_tokens, now_ts)
            self._consecutive_misses = 0
            self._pending_candidate = None
            self._pending_nearby = None
            self.tracking_state = "tracking"

            hit_sent = self._stream_sent_idx[
                max(0, min(len(self._stream_sent_idx) - 1, effective_cursor - 1))
            ]
            if hit_sent > self.current_index:
                self.current_index = min(self.current_index + 1, len(self.sentences) - 1)
            elif hit_sent == self.current_index and (
                self._should_advance_from_current(effective_cursor)
                or self._has_next_boundary_entry(chunk_tokens)
            ):
                self.current_index = min(self.current_index + 1, len(self.sentences) - 1)

            return self._make_cue(
                matched_text=self.sentences[self.current_index],
                confidence=best_eval.score,
                off_script=False,
                jumped_from=None,
                cursor_pos=effective_cursor,
            )

        # 2. Strict Lock mode never auto-skips (+2+) or auto-rewinds (-1/-2)
        if self.tracking_mode == "strict_lock":
            self._consecutive_misses += 1
            if self._consecutive_misses >= 2:
                self._clear_recent_tokens()
            self._pending_candidate = None
            self._pending_nearby = None
            self.tracking_state = "off_script"
            return self._make_cue(
                matched_text="",
                confidence=best_eval.score,
                off_script=True,
                jumped_from=None,
            )

        # 3. Presentation mode — Step A: Check pending far-jump 2-chunk confirmation FIRST.
        if self._pending_candidate is not None:
            cand_idx, cand_end_tok, proposed_at = self._pending_candidate
            if self._final_step - proposed_at <= 2 and 0 <= cand_idx < len(self.sentences):
                confirm_start = self._sent_ranges[cand_idx][0]
                confirm_end_idx = min(len(self.sentences) - 1, cand_idx + 1)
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
                        confirmed_sent_idx = min(
                            max(cand_idx, c_hit_sent), len(self.sentences) - 1
                        )
                        if confirmed_sent_idx == cand_idx and cand_idx >= old_idx:
                            cs_start, cs_end = self._sent_ranges[cand_idx]
                            progress = (c_trimmed_end - cs_start) / float(max(1, cs_end - cs_start))
                            if (
                                progress >= self.advance_tail_ratio
                                and (cs_end - c_trimmed_end) <= 1
                                and cand_idx + 1 < len(self.sentences)
                            ):
                                confirmed_sent_idx = cand_idx + 1
                        self.current_index = confirmed_sent_idx
                        self._token_cursor = max(cand_end_tok, c_trimmed_end)
                        self._clear_recent_tokens()
                        self._append_recent_tokens(chunk_tokens, now_ts)
                        self._consecutive_misses = 0
                        self._pending_candidate = None
                        self._pending_nearby = None
                        self.tracking_state = "tracking"
                        jumped_from = (
                            old_idx
                            if (
                                abs(self.current_index - old_idx) >= 2
                                or self.current_index < old_idx
                            )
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

        # 4. Presentation mode — Step B: Unified Bidirectional Nearby Window
        #    [max(0, current - lookbehind) .. min(N-1, current + lookahead)]
        #    Handles catch-up (+2, +3) and backward repeat/rewind (-1, -2) including cross-sentence spans.
        win_min = max(0, self.current_index - self.lookbehind_window)
        win_max = min(len(self.sentences) - 1, self.current_index + self.lookahead_window)
        nearby_targets = [
            idx
            for idx in range(win_min, win_max + 1)
            if idx not in {self.current_index, self.current_index + 1}
        ]

        best_nearby_eval: _SpanEval | None = None
        best_nearby_idx = -1
        best_nearby_end = 0
        best_nearby_strong = False
        best_nearby_rank = -1.0

        if nearby_targets:
            # Score continuous bidirectional range (allowing cross-sentence spans)
            n_start = self._sent_ranges[win_min][0]
            n_end = self._sent_ranges[win_max][1]
            # First score each nearby sentence range allowing cross-sentence spillover into next
            for idx in nearby_targets:
                r_start = self._sent_ranges[idx][0]
                r_end = self._sent_ranges[min(win_max, idx + 1)][1]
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
                target_sent = span_sent_end if span_sent_end in nearby_targets else idx
                # Prefer strong evidence matching target_sent directly
                ev_strong = nb_eval.score >= 0.72 and self._has_content_evidence(
                    nb_eval, target_sent, for_jump=True, allow_short_adjacent=True
                )
                ev_agree = nb_eval.score >= 0.52 and self._has_content_evidence(
                    nb_eval, target_sent, for_jump=False, allow_short_adjacent=True
                )
                if not (ev_strong or ev_agree):
                    continue
                dist = abs(target_sent - self.current_index)
                rank = nb_eval.score - dist * 0.015
                if rank > best_nearby_rank:
                    best_nearby_rank = rank
                    best_nearby_eval = nb_eval
                    best_nearby_idx = target_sent
                    best_nearby_end = trimmed_nb_end
                    best_nearby_strong = ev_strong

        if best_nearby_idx >= 0 and best_nearby_eval is not None:
            # Accept immediately on high-confidence distinctive phrase OR 2 consecutive agreeing frames
            agreed_two_frames = (
                self._pending_nearby is not None
                and self._pending_nearby[0] == best_nearby_idx
                and (self._final_step - self._pending_nearby[2]) <= 2
            )
            if best_nearby_strong or agreed_two_frames:
                old_idx = self.current_index
                self.current_index = best_nearby_idx
                self._token_cursor = best_nearby_end
                self._clear_recent_tokens()
                self._append_recent_tokens(chunk_tokens, now_ts)
                self._consecutive_misses = 0
                self._pending_candidate = None
                self._pending_nearby = None
                self.tracking_state = "tracking"
                jumped_from = old_idx if self.current_index != old_idx else None
                return self._make_cue(
                    matched_text=self.sentences[self.current_index],
                    confidence=best_nearby_eval.score,
                    off_script=False,
                    jumped_from=jumped_from,
                )
            # First moderate frame: stage nearby confirmation & wait for overlapping frame (~0.65s)
            self._pending_nearby = (best_nearby_idx, best_nearby_end, self._final_step)
            self.tracking_state = "relocking"
            return self._make_cue(
                matched_text="",
                confidence=best_nearby_eval.score,
                off_script=True,
                jumped_from=None,
            )

        self._pending_nearby = None

        # 5. Presentation mode — Step C: Full-script background scan for far jumps (|delta| >= 4).
        excluded = set(range(win_min, win_max + 1))
        best_cand_rank = -1.0
        best_cand_idx = -1
        best_cand_score = 0.0
        best_cand_end = 0

        for idx in range(len(self.sentences)):
            if idx in excluded:
                continue
            r_start = self._sent_ranges[idx][0]
            r_end = self._sent_ranges[min(len(self.sentences) - 1, idx + 1)][1]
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
            # Allow cross-sentence spans to assign to the sentence holding the majority/end
            end_sent = self._stream_sent_idx[
                max(0, min(len(self._stream_sent_idx) - 1, c_trimmed_end - 1))
            ]
            target_idx = end_sent if end_sent not in excluded else idx
            if not self._has_content_evidence(cand_eval, target_idx, for_jump=True):
                continue
            dist = abs(target_idx - self.current_index)
            rank = cand_eval.score - min(0.05, dist * 0.002)
            if rank > best_cand_rank:
                best_cand_rank = rank
                best_cand_idx = target_idx
                best_cand_score = cand_eval.score
                best_cand_end = c_trimmed_end

        self._consecutive_misses += 1
        if self._consecutive_misses >= 2:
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
        self.tracking_state = "off_script"
        return self._make_cue(
            matched_text="",
            confidence=best_eval.score,
            off_script=True,
            jumped_from=None,
        )
