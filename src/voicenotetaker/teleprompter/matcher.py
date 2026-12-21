"""Forgiving forward-only word-level teleprompter matcher for EN, JA, zh-Hant, and zh-Hans."""

from __future__ import annotations

import re
import unicodedata
from collections import deque
from dataclasses import asdict, dataclass
from difflib import SequenceMatcher
from typing import Any

from ..audio.chinese import normalize_chinese_script

CJK_CHAR_RE = re.compile(r"[\u4e00-\u9fff\u3040-\u30ff\u31f0-\u31ff]")
LATIN_WORD_RE = re.compile(r"[a-z0-9]+(?:'[a-z0-9]+)?")
STREAM_TOKEN_RE = re.compile(
    r"[a-z0-9]+(?:'[a-z0-9]+)?|[\u4e00-\u9fff\u3040-\u30ff\u31f0-\u31ff]"
)
_ALNUM_CJK_RE = re.compile(r"[^\w\u4e00-\u9fff\u3040-\u30ff]+")


def split_script_sentences(text: str, language: str = "en") -> list[str]:
    """Splits a Markdown or plain script into clean speakable sentences."""
    if not text or not text.strip():
        return []

    cleaned_lines: list[str] = []
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        # Strip Markdown heading / bullet decorations for natural speech cues
        line = re.sub(r"^#{1,6}\s+", "", line)
        line = re.sub(r"^[-*+]\s+", "", line)
        line = re.sub(r"^\d+\.\s+", "", line)
        if line:
            cleaned_lines.append(line)

    sentences: list[str] = []
    for line in cleaned_lines:
        # Split on English or CJK sentence terminators while keeping punctuation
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


def _extract_tokens(text: str, language: str) -> list[str]:
    """Extracts Latin words plus CJK unigrams and bigrams for resilient fuzzy scoring."""
    norm = _normalize_for_match(text, language)
    if not norm:
        return []
    tokens: list[str] = []
    tokens.extend(LATIN_WORD_RE.findall(norm))
    cjk_chars = CJK_CHAR_RE.findall(norm)
    tokens.extend(cjk_chars)
    for i in range(len(cjk_chars) - 1):
        tokens.append(cjk_chars[i] + cjk_chars[i + 1])
    return tokens


@dataclass
class TeleprompterCue:
    current_index: int
    next_index: int
    matched_text: str
    confidence: float
    off_script: bool

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


class ForgivingTeleprompterMatcher:
    """Forward-only word-stream fuzzy matcher that tracks long sentences incrementally."""

    def __init__(
        self,
        sentences: list[str],
        *,
        language: str = "en",
        current_index: int = 0,
        lookahead_window: int = 5,
        advance_tail_ratio: float = 0.70,
        rolling_buffer_size: int = 10,
    ) -> None:
        self.sentences = list(sentences)
        self.language = language
        self.lookahead_window = max(1, lookahead_window)
        self.advance_tail_ratio = max(0.5, min(0.95, advance_tail_ratio))
        self.current_index = max(0, min(current_index, max(0, len(self.sentences) - 1)))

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

        self._token_cursor: int = (
            self._sent_ranges[self.current_index][0] if self._sent_ranges else 0
        )
        self._rolling_buffer_size: int = max(4, rolling_buffer_size)
        self._recent_tokens: deque[str] = deque(maxlen=self._rolling_buffer_size)
        self._consecutive_misses: int = 0

    @property
    def next_index(self) -> int:
        if not self.sentences:
            return 0
        return min(self.current_index + 1, len(self.sentences) - 1)

    @property
    def token_cursor(self) -> int:
        return self._token_cursor

    def context_hint(self) -> str:
        """Returns current + upcoming sentences for whisper-tiny --prompt hinting."""
        if not self.sentences:
            return ""
        end = min(len(self.sentences), self.current_index + 3)
        return " ".join(self.sentences[self.current_index : end])

    def jump(self, index: int) -> TeleprompterCue:
        """Manual override (click/arrow keys) allowing jump to any valid sentence."""
        self._recent_tokens.clear()
        self._consecutive_misses = 0
        if not self.sentences:
            self.current_index = 0
            self._token_cursor = 0
            return TeleprompterCue(0, 0, "", 1.0, False)
        self.current_index = max(0, min(index, len(self.sentences) - 1))
        self._token_cursor = self._sent_ranges[self.current_index][0]
        return TeleprompterCue(
            current_index=self.current_index,
            next_index=self.next_index,
            matched_text=self.sentences[self.current_index],
            confidence=1.0,
            off_script=False,
        )

    def _tokens_match(self, a: str, b: str) -> bool:
        if a == b:
            return True
        if len(a) >= 4 and len(b) >= 4 and abs(len(a) - len(b)) <= 2:
            return SequenceMatcher(None, a, b).ratio() >= 0.72
        return False

    def _score_span(self, query_tokens: list[str], span_tokens: list[str]) -> float:
        if not query_tokens or not span_tokens:
            return 0.0

        # Exact or per-token fuzzy match (handles STT typos like "exposur" vs "exposure"
        # without letting unrelated English sentences score high on scattered letters)
        used_span: set[int] = set()
        matched_q = 0.0
        for qt in query_tokens:
            # Prefer exact match first
            exact_idx = next(
                (i for i, st in enumerate(span_tokens) if i not in used_span and st == qt),
                None,
            )
            if exact_idx is not None:
                used_span.add(exact_idx)
                matched_q += 1.0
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
                matched_q += 0.85

        token_recall = matched_q / float(len(query_tokens))
        if token_recall <= 0.0:
            return 0.0

        tok_seq_ratio = SequenceMatcher(None, query_tokens, span_tokens).ratio()
        if self._is_cjk_dominant(query_tokens):
            q_str = "".join(query_tokens)
            s_str = "".join(span_tokens)
            char_ratio = SequenceMatcher(None, q_str, s_str).ratio() if q_str and s_str else 0.0
            return min(1.0, max(token_recall * 0.6 + tok_seq_ratio * 0.4, char_ratio * 0.92))

        return min(1.0, token_recall * 0.65 + tok_seq_ratio * 0.35)

    def _find_best_span(
        self,
        query_tokens: list[str],
        start_pos: int,
        end_pos: int,
    ) -> tuple[float, int, int]:
        """Finds the best-matching contiguous span inside _stream_tokens[start_pos:end_pos]."""
        if not query_tokens or start_pos >= end_pos:
            return 0.0, start_pos, start_pos

        q_len = len(query_tokens)
        query_set = set(query_tokens)
        stream = self._stream_tokens
        max_len = min(end_pos - start_pos, max(q_len + 2, int(q_len * 1.35)))
        min_len = max(1, min(q_len, end_pos - start_pos))

        # Collect anchor positions: tokens matching query tokens, plus dense fallback if needed
        anchor_starts: set[int] = set()
        for pos in range(start_pos, end_pos):
            tok = stream[pos]
            if tok in query_set:
                anchor_starts.add(pos)
                if pos > start_pos:
                    anchor_starts.add(pos - 1)
            elif len(tok) >= 4:
                # Light typo anchor for longer Latin words
                for qt in query_set:
                    if len(qt) >= 4 and qt[0] == tok[0] and abs(len(qt) - len(tok)) <= 2:
                        anchor_starts.add(pos)
                        break

        if not anchor_starts:
            return 0.0, start_pos, start_pos

        best_score = 0.0
        best_rank = -1.0
        best_start = start_pos
        best_end = start_pos

        candidate_lengths = sorted({min_len, q_len, max_len})
        # Also include intermediate length when query is longer
        if q_len >= 4:
            candidate_lengths = sorted({max(2, q_len - 1), q_len, min(max_len, q_len + 1), max_len})

        for s in sorted(anchor_starts):
            for span_len in candidate_lengths:
                e = s + span_len
                if e > end_pos:
                    continue
                score = self._score_span(query_tokens, stream[s:e])
                if score <= 0.0:
                    continue
                # Slight proximity preference keeps cursor steady when duplicate phrases appear ahead
                dist_from_cursor = max(0, s - self._token_cursor)
                rank = score - min(0.06, dist_from_cursor * 0.0012)
                if rank > best_rank or (abs(rank - best_rank) < 1e-6 and e > best_end):
                    best_rank = rank
                    best_score = score
                    best_start = s
                    best_end = e

        return round(best_score, 3), best_start, best_end

    def _trim_span_end(self, query_tokens: list[str], start: int, end: int) -> int:
        """Trims trailing unmatched tokens from the matched span so cursor stays accurate."""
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

    def _is_cjk_dominant(self, tokens: list[str]) -> bool:
        if not tokens:
            return False
        cjk_count = sum(1 for tok in tokens if len(tok) == 1 and CJK_CHAR_RE.match(tok))
        return cjk_count >= len(tokens) * 0.6

    def _score_with_tail(
        self,
        chunk_tokens: list[str],
        search_start: int,
        search_end: int,
    ) -> tuple[float, int, int, list[str]]:
        """Scores full chunk plus trailing 5-8 token tail windows so long chunks don't dilute recall."""
        best_score, m_start, m_end = self._find_best_span(chunk_tokens, search_start, search_end)
        match_tokens = chunk_tokens

        if len(chunk_tokens) > 8:
            tail_sizes = sorted({min(8, max(5, sz)) for sz in (5, 6, 8) if sz < len(chunk_tokens)})
            for tail_len in tail_sizes:
                tail = chunk_tokens[-tail_len:]
                t_score, t_start, t_end = self._find_best_span(tail, search_start, search_end)
                if t_end > self._token_cursor and t_score > best_score + 0.01:
                    best_score, m_start, m_end = t_score, t_start, t_end
                    match_tokens = tail
                elif t_score > best_score + 0.04 and t_end > m_end:
                    best_score, m_start, m_end = t_score, t_start, t_end
                    match_tokens = tail

        return best_score, m_start, m_end, match_tokens

    def process_transcript(self, spoken_text: str, *, is_final: bool = True) -> TeleprompterCue:
        """Processes a spoken chunk forward-only; tracks word-by-word and ignores tangents.

        When ``is_final=False`` (tentative interim hypothesis), stricter confidence is required,
        multi-sentence jumps are damped, and ``_recent_tokens`` / ``_token_cursor`` are not locked
        prematurely.
        """
        if not self.sentences or not self._stream_tokens:
            return TeleprompterCue(0, 0, "", 0.0, True)

        chunk_tokens = _extract_stream_tokens(spoken_text, self.language)
        if len(chunk_tokens) < 2:
            return TeleprompterCue(
                current_index=self.current_index,
                next_index=self.next_index,
                matched_text="",
                confidence=0.0,
                off_script=True,
            )

        max_sent_idx = min(len(self.sentences) - 1, self.current_index + self.lookahead_window)
        search_end = self._sent_ranges[max_sent_idx][1]
        # Allow a small backward overlap tolerance (up to 6 tokens) so minor chunk overlap never
        # zeroes out recall, while keeping _token_cursor strictly forward-only.
        overlap_back = min(6, self._token_cursor)
        search_start = max(0, self._token_cursor - overlap_back)

        best_score, m_start, m_end, match_tokens = self._score_with_tail(
            chunk_tokens, search_start, search_end
        )

        # Also check rolling buffer continuation to catch phrases split across audio chunks,
        # requiring that the *new* chunk itself contributes a real match past the current cursor.
        if self._recent_tokens and best_score >= 0.25:
            combined = (list(self._recent_tokens) + chunk_tokens)[-self._rolling_buffer_size :]
            buf_start = max(0, self._token_cursor - len(self._recent_tokens))
            buf_score, b_start, b_end = self._find_best_span(combined, buf_start, search_end)
            if b_end > self._token_cursor and buf_score > best_score + 0.03:
                best_score, m_start, m_end = buf_score, b_start, b_end
                m_end = self._trim_span_end(chunk_tokens, b_start, b_end)
                match_tokens = chunk_tokens

        # Slightly stricter threshold for very short 2-token Latin chunks to avoid common-word tangents.
        if self._is_cjk_dominant(match_tokens):
            threshold = 0.45
        elif len(match_tokens) <= 2:
            threshold = 0.62
        else:
            threshold = 0.46

        if not is_final:
            threshold += 0.08

        matched = best_score >= threshold and m_end > m_start

        # Adaptive skip recovery: after 2 consecutive final misses, run one wider forward scan (+12).
        if not matched and is_final:
            self._consecutive_misses += 1
            if self._consecutive_misses >= 2:
                wide_max_idx = min(len(self.sentences) - 1, self.current_index + 12)
                wide_end = self._sent_ranges[wide_max_idx][1]
                if wide_end > search_end:
                    w_score, w_start, w_end, w_tokens = self._score_with_tail(
                        chunk_tokens, search_start, wide_end
                    )
                    if w_score >= 0.62 and w_end > w_start:
                        best_score, m_start, m_end, match_tokens = (
                            w_score,
                            w_start,
                            w_end,
                            w_tokens,
                        )
                        matched = True

        if not matched:
            return TeleprompterCue(
                current_index=self.current_index,
                next_index=self.next_index,
                matched_text="",
                confidence=best_score,
                off_script=True,
            )

        trimmed_end = self._trim_span_end(match_tokens, m_start, m_end)
        effective_cursor = max(self._token_cursor, trimmed_end)
        if is_final:
            # Enforce strict forward-only token cursor and commit rolling context.
            self._token_cursor = effective_cursor
            self._recent_tokens.extend(chunk_tokens)
            self._consecutive_misses = 0

        hit_sent = self._stream_sent_idx[max(0, effective_cursor - 1)]

        if hit_sent > self.current_index:
            if not is_final and hit_sent > self.current_index + 1 and best_score < 0.78:
                # Damp tentative interim jumps to at most +1 sentence unless confidence is very high.
                self.current_index = min(self.current_index + 1, len(self.sentences) - 1)
            else:
                self.current_index = min(hit_sent, len(self.sentences) - 1)
        elif hit_sent == self.current_index:
            # Advance smoothly once matched word cursor reaches the last ~25-30% of current sentence.
            s_start, s_end = self._sent_ranges[self.current_index]
            sent_len = max(1, s_end - s_start)
            progress = (effective_cursor - s_start) / float(sent_len)
            if progress >= self.advance_tail_ratio and self.current_index + 1 < len(self.sentences):
                self.current_index = self.current_index + 1

        return TeleprompterCue(
            current_index=self.current_index,
            next_index=self.next_index,
            matched_text=self.sentences[self.current_index],
            confidence=best_score,
            off_script=False,
        )
