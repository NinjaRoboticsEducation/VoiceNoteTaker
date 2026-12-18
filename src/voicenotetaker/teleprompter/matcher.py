"""Forgiving forward-only fuzzy sentence matcher for EN, JA, zh-Hant, and zh-Hans."""

from __future__ import annotations

import re
import unicodedata
from dataclasses import asdict, dataclass
from difflib import SequenceMatcher
from typing import Any

from ..audio.chinese import normalize_chinese_script

CJK_CHAR_RE = re.compile(r"[\u4e00-\u9fff\u3040-\u30ff\u31f0-\u31ff]")
LATIN_WORD_RE = re.compile(r"[a-z0-9]+(?:'[a-z0-9]+)?")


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


def _extract_tokens(text: str, language: str) -> list[str]:
    norm = _normalize_for_match(text, language)
    if not norm:
        return []
    tokens: list[str] = []
    # Collect Latin/numeric words
    tokens.extend(LATIN_WORD_RE.findall(norm))
    # Collect CJK character unigrams and bigrams for resilient JA/ZH fuzzy matching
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
    """Forward-only fuzzy matcher that cues the NEXT sentence and ignores improvisation."""

    def __init__(
        self,
        sentences: list[str],
        *,
        language: str = "en",
        current_index: int = 0,
        lookahead_window: int = 3,
    ) -> None:
        self.sentences = list(sentences)
        self.language = language
        self.lookahead_window = max(1, lookahead_window)
        self.current_index = max(0, min(current_index, max(0, len(self.sentences) - 1)))

    @property
    def next_index(self) -> int:
        if not self.sentences:
            return 0
        return min(self.current_index + 1, len(self.sentences) - 1)

    def context_hint(self) -> str:
        """Returns current + upcoming sentences for whisper-tiny --prompt hinting."""
        if not self.sentences:
            return ""
        end = min(len(self.sentences), self.current_index + 3)
        return " ".join(self.sentences[self.current_index : end])

    def jump(self, index: int) -> TeleprompterCue:
        """Manual override (click/arrow keys) allowing jump to any valid sentence."""
        if not self.sentences:
            self.current_index = 0
            return TeleprompterCue(0, 0, "", 1.0, False)
        self.current_index = max(0, min(index, len(self.sentences) - 1))
        return TeleprompterCue(
            current_index=self.current_index,
            next_index=self.next_index,
            matched_text=self.sentences[self.current_index],
            confidence=1.0,
            off_script=False,
        )

    def _score_alignment(self, spoken: str, candidate: str) -> tuple[float, bool]:
        spoken_tokens = _extract_tokens(spoken, self.language)
        cand_tokens = _extract_tokens(candidate, self.language)
        if not spoken_tokens or not cand_tokens:
            return 0.0, False

        spoken_set = set(spoken_tokens)
        cand_set = set(cand_tokens)
        overlap = len(spoken_set & cand_set) / float(max(1, min(len(spoken_set), len(cand_set))))

        spoken_norm = re.sub(r"[^\w\u4e00-\u9fff\u3040-\u30ff]+", "", _normalize_for_match(spoken, self.language))
        cand_norm = re.sub(r"[^\w\u4e00-\u9fff\u3040-\u30ff]+", "", _normalize_for_match(candidate, self.language))
        seq_ratio = SequenceMatcher(None, spoken_norm, cand_norm).ratio() if spoken_norm and cand_norm else 0.0

        # Check if spoken slice matches the tail half of candidate (ready for next-line cue)
        tail_tokens = set(cand_tokens[len(cand_tokens) // 2 :]) if len(cand_tokens) >= 2 else cand_set
        tail_hit = bool(spoken_set & tail_tokens) and (
            len(spoken_set & tail_tokens) / float(max(1, len(tail_tokens))) >= 0.45
        )

        score = max(overlap * 0.7 + seq_ratio * 0.3, seq_ratio)
        return round(min(1.0, score), 3), tail_hit

    def process_transcript(self, spoken_text: str) -> TeleprompterCue:
        """Processes a spoken chunk forward-only; never jumps backward or errors on tangents."""
        if not self.sentences:
            return TeleprompterCue(0, 0, "", 0.0, True)

        spoken_tokens = _extract_tokens(spoken_text, self.language)
        if len(spoken_tokens) < 2:
            return TeleprompterCue(
                current_index=self.current_index,
                next_index=self.next_index,
                matched_text="",
                confidence=0.0,
                off_script=True,
            )

        best_idx: int | None = None
        best_score = 0.0
        best_tail = False

        max_idx = min(len(self.sentences), self.current_index + self.lookahead_window + 1)
        for idx in range(self.current_index, max_idx):
            score, tail_hit = self._score_alignment(spoken_text, self.sentences[idx])
            if score > best_score:
                best_score = score
                best_idx = idx
                best_tail = tail_hit

        threshold = 0.36
        if best_idx is None or best_score < threshold:
            # Off-script improvisation or tangent: stay calm on current cue
            return TeleprompterCue(
                current_index=self.current_index,
                next_index=self.next_index,
                matched_text="",
                confidence=best_score,
                off_script=True,
            )

        if best_idx > self.current_index:
            self.current_index = best_idx
        elif best_idx == self.current_index and best_tail and self.current_index + 1 < len(self.sentences):
            self.current_index = self.current_index + 1

        return TeleprompterCue(
            current_index=self.current_index,
            next_index=self.next_index,
            matched_text=self.sentences[self.current_index],
            confidence=best_score,
            off_script=False,
        )
