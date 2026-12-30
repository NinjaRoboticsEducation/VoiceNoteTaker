"""Lightweight pure-Python BM25 + phrase-boost passage retriever for Ask Wiki."""

from __future__ import annotations

import math
import re
from dataclasses import dataclass
from typing import Any

# CJK/Japanese Unicode ranges (Hiragana, Katakana, CJK Unified Ideographs, Ext A)
_CJK_RE = re.compile(r"[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff]+")
_LATIN_WORD_RE = re.compile(r"[a-z0-9]+(?:['-][a-z0-9]+)*")
_MULTI_SPACE_RE = re.compile(r"\s+")
_FRONTMATTER_RE = re.compile(r"^---\s*\n[\s\S]*?\n---\s*\n")
_FOOTNOTE_DEF_RE = re.compile(r"^\[\^[^\]]+\]:.*$", re.MULTILINE)

_EN_STOPWORDS: frozenset[str] = frozenset(
    {
        "a",
        "about",
        "all",
        "an",
        "and",
        "any",
        "are",
        "as",
        "at",
        "be",
        "been",
        "being",
        "but",
        "by",
        "can",
        "could",
        "did",
        "do",
        "does",
        "for",
        "from",
        "had",
        "has",
        "have",
        "he",
        "her",
        "here",
        "his",
        "how",
        "i",
        "if",
        "in",
        "into",
        "is",
        "it",
        "its",
        "just",
        "me",
        "more",
        "my",
        "no",
        "not",
        "of",
        "on",
        "or",
        "our",
        "out",
        "say",
        "she",
        "should",
        "so",
        "some",
        "than",
        "that",
        "the",
        "their",
        "them",
        "then",
        "there",
        "these",
        "they",
        "this",
        "those",
        "to",
        "up",
        "us",
        "was",
        "we",
        "were",
        "what",
        "when",
        "where",
        "which",
        "who",
        "why",
        "will",
        "with",
        "would",
        "you",
        "your",
    }
)

_BROAD_QUERY_RE = re.compile(
    r"(?:summarize\s+(?:everything|all)|all\s+(?:my\s+)?notes|overview\s+of\s+(?:all|my)|"
    r"recurring\s+themes|compare\s+.*(?:notes|archive)|across\s+all|key\s+takeaways\s+across|"
    r"全体|すべて|全て|まとめ|一覧|比較|總結|总结|全部|所有筆記|所有笔记)",
    re.IGNORECASE,
)


def _count_cjk_chars(text: str) -> int:
    return sum(len(m.group(0)) for m in _CJK_RE.finditer(text or ""))


def estimate_tokens(text: str) -> int:
    """Conservative token estimator for mixed Latin/CJK text.

    Uses ~len/3.2 for Latin characters and ~1.15 tokens per CJK/Japanese character.
    """
    if not text:
        return 0
    cjk_chars = _count_cjk_chars(text)
    latin_chars = max(0, len(text) - cjk_chars)
    est = math.ceil(latin_chars / 3.2 + cjk_chars * 1.15)
    return max(1, est)


def tokenize_multilingual(text: str) -> list[str]:
    """Tokenizes EN (stopword-filtered) and CJK/JA (character unigrams + bigrams)."""
    lowered = (text or "").lower()
    if not lowered.strip():
        return []

    tokens: list[str] = []
    # Strip CJK spans before Latin regex so alphanumeric words stay clean
    non_cjk = _CJK_RE.sub(" ", lowered)
    for word in _LATIN_WORD_RE.findall(non_cjk):
        if len(word) <= 1 and not word.isdigit():
            continue
        if word in _EN_STOPWORDS:
            continue
        tokens.append(word)

    for match in _CJK_RE.finditer(lowered):
        run = match.group(0)
        if not run:
            continue
        for ch in run:
            tokens.append(ch)
        for i in range(len(run) - 1):
            tokens.append(run[i : i + 2])

    return tokens


def _extract_phrases(query: str) -> list[str]:
    """Extracts meaningful exact phrases (2+ words or CJK substrings >= 3 chars)."""
    lowered = _MULTI_SPACE_RE.sub(" ", (query or "").strip().lower())
    if not lowered:
        return []
    phrases: list[str] = []
    # Quoted phrases
    for qm in re.finditer(r'["“]([^"”]{2,80})["”]', lowered):
        p = qm.group(1).strip()
        if p:
            phrases.append(p)
    # Content word bigrams/trigrams
    latin_words = [
        w for w in _LATIN_WORD_RE.findall(_CJK_RE.sub(" ", lowered)) if w not in _EN_STOPWORDS and len(w) > 1
    ]
    for i in range(len(latin_words) - 1):
        phrases.append(f"{latin_words[i]} {latin_words[i + 1]}")
    # CJK runs of length >= 3
    for match in _CJK_RE.finditer(lowered):
        run = match.group(0)
        if len(run) >= 3:
            phrases.append(run)
    # Deduplicate while preserving order
    seen: set[str] = set()
    out: list[str] = []
    for p in phrases:
        if p not in seen:
            seen.add(p)
            out.append(p)
    return out


def _strip_markdown_noise(text: str) -> str:
    cleaned = _FRONTMATTER_RE.sub("", text or "")
    cleaned = _FOOTNOTE_DEF_RE.sub("", cleaned)
    return cleaned.strip()


def _is_cjk_heavy(text: str) -> bool:
    if not text:
        return False
    cjk_len = _count_cjk_chars(text)
    return cjk_len >= max(20, int(len(text) * 0.25))


def chunk_text_overlapping(
    text: str,
    *,
    en_chunk_words: int = 400,
    en_overlap_words: int = 60,
    cjk_chunk_chars: int = 800,
    cjk_overlap_chars: int = 120,
) -> list[str]:
    """Splits text into overlapping passages (~350-450 EN words or ~700-900 CJK chars)."""
    cleaned = (text or "").strip()
    if not cleaned:
        return []

    if _is_cjk_heavy(cleaned):
        if len(cleaned) <= cjk_chunk_chars:
            return [cleaned]
        chunks: list[str] = []
        step = max(1, cjk_chunk_chars - cjk_overlap_chars)
        start = 0
        total = len(cleaned)
        while start < total:
            end = min(total, start + cjk_chunk_chars)
            # Snap softly to sentence boundary if near end
            if end < total:
                snap = cleaned.rfind("。", start + int(cjk_chunk_chars * 0.65), end)
                if snap == -1:
                    snap = cleaned.rfind("\n", start + int(cjk_chunk_chars * 0.65), end)
                if snap != -1:
                    end = snap + 1
            piece = cleaned[start:end].strip()
            if piece:
                chunks.append(piece)
            if end >= total:
                break
            next_start = max(start + 1, end - cjk_overlap_chars)
            if next_start <= start:
                next_start = start + step
            start = next_start
        return chunks

    words = cleaned.split()
    if len(words) <= en_chunk_words:
        return [cleaned]

    chunks = []
    step = max(1, en_chunk_words - en_overlap_words)
    start = 0
    total = len(words)
    while start < total:
        end = min(total, start + en_chunk_words)
        piece = " ".join(words[start:end]).strip()
        if piece:
            chunks.append(piece)
        if end >= total:
            break
        start += step
    return chunks


def _split_markdown_sections(text: str) -> list[tuple[str, str]]:
    """Splits a wiki reference page by level-2/3 headings preserving heading titles."""
    cleaned = _strip_markdown_noise(text)
    if not cleaned:
        return []
    lines = cleaned.splitlines()
    sections: list[tuple[str, str]] = []
    heading = "Overview"
    buf: list[str] = []
    for line in lines:
        if line.startswith("# "):
            # Top-level page title; keep out of duplicated body heading
            continue
        if line.startswith("## ") or line.startswith("### "):
            if buf:
                body = "\n".join(buf).strip()
                if body:
                    sections.append((heading, body))
                buf = []
            heading = line.lstrip("#").strip() or "Section"
        else:
            buf.append(line)
    if buf:
        body = "\n".join(buf).strip()
        if body:
            sections.append((heading, body))
    if not sections:
        sections.append(("Overview", cleaned))
    return sections


@dataclass(frozen=True)
class PassageChunk:
    """Indexed passage belonging to a specific note (from wiki reference or raw transcript)."""

    chunk_id: str
    note_id: str
    title: str
    date: str
    tags: tuple[str, ...]
    source_kind: str  # "wiki_reference" | "ai_tldr" | "raw_transcript"
    section: str
    text: str
    tokens: tuple[str, ...]
    token_estimate: int
    order_index: int


@dataclass(frozen=True)
class ScoredPassage:
    passage: PassageChunk
    score: float


def _short_date(date_str: str) -> str:
    return (date_str or "")[:10] if len(date_str or "") >= 10 else (date_str or "unknown")


def build_passages_for_notes(notes: list[dict[str, Any]]) -> list[PassageChunk]:
    """Builds indexed passages from both wiki references and raw transcripts."""
    passages: list[PassageChunk] = []
    for note in notes:
        note_id = str(note.get("id") or "")
        title = str(note.get("title") or note_id)
        date = _short_date(str(note.get("date") or ""))
        raw_tags = note.get("tags") or []
        tags = tuple(str(t).strip() for t in raw_tags if str(t).strip())
        order_idx = 0

        # 1. Compact AI TL;DR summary if available
        ai_summary = note.get("ai_summary")
        tldr = ""
        if isinstance(ai_summary, dict):
            tldr = str(ai_summary.get("tldr") or "").strip()
        if not tldr:
            tldr = str(note.get("ai_tldr") or note.get("summary") or "").strip()

        wiki_ref_text = str(note.get("wiki_reference_text") or "").strip()
        if wiki_ref_text:
            for heading, sec_body in _split_markdown_sections(wiki_ref_text):
                for sub_i, sub in enumerate(chunk_text_overlapping(sec_body)):
                    cid = f"{note_id}:ref:{order_idx}:{sub_i}"
                    toks = tuple(tokenize_multilingual(f"{title} {' '.join(tags)} {heading} {sub}"))
                    passages.append(
                        PassageChunk(
                            chunk_id=cid,
                            note_id=note_id,
                            title=title,
                            date=date,
                            tags=tags,
                            source_kind="wiki_reference",
                            section=heading,
                            text=sub,
                            tokens=toks,
                            token_estimate=estimate_tokens(sub) + 24,
                            order_index=order_idx,
                        )
                    )
                    order_idx += 1
        elif tldr:
            toks = tuple(tokenize_multilingual(f"{title} {' '.join(tags)} {tldr}"))
            passages.append(
                PassageChunk(
                    chunk_id=f"{note_id}:tldr:{order_idx}",
                    note_id=note_id,
                    title=title,
                    date=date,
                    tags=tags,
                    source_kind="ai_tldr",
                    section="Overview",
                    text=tldr,
                    tokens=toks,
                    token_estimate=estimate_tokens(tldr) + 20,
                    order_index=order_idx,
                )
            )
            order_idx += 1

        # 2. Overlapping raw transcript passages
        transcript = str(note.get("final_transcript") or "").strip()
        if transcript:
            for sub_i, sub in enumerate(chunk_text_overlapping(transcript)):
                cid = f"{note_id}:raw:{sub_i}"
                toks = tuple(tokenize_multilingual(f"{title} {' '.join(tags)} {sub}"))
                passages.append(
                    PassageChunk(
                        chunk_id=cid,
                        note_id=note_id,
                        title=title,
                        date=date,
                        tags=tags,
                        source_kind="raw_transcript",
                        section=f"Transcript Part {sub_i + 1}",
                        text=sub,
                        tokens=toks,
                        token_estimate=estimate_tokens(sub) + 24,
                        order_index=order_idx,
                    )
                )
                order_idx += 1

    return passages


def retrieve_passages(
    query: str,
    notes: list[dict[str, Any]],
    *,
    token_budget: int,
    max_passages_per_note: int = 3,
    max_total_passages: int = 24,
) -> list[ScoredPassage]:
    """Ranks passages using BM25 + title/tag/phrase boosts with per-note diversity cap.

    Automatically falls back to compact per-note overview/TL;DR passages on broad or
    zero-lexical-match queries instead of dumping full transcripts.
    """
    if not notes or token_budget <= 0:
        return []

    passages = build_passages_for_notes(notes)
    if not passages:
        return []

    query_tokens = tokenize_multilingual(query)
    phrases = _extract_phrases(query)
    query_lower = (query or "").strip().lower()
    is_broad = bool(_BROAD_QUERY_RE.search(query or ""))

    # Build BM25 corpus statistics
    n_docs = len(passages)
    avg_dl = sum(len(p.tokens) for p in passages) / float(max(1, n_docs))
    df: dict[str, int] = {}
    doc_tf: list[dict[str, int]] = []
    for p in passages:
        tf: dict[str, int] = {}
        for tok in p.tokens:
            tf[tok] = tf.get(tok, 0) + 1
        doc_tf.append(tf)
        for tok in tf:
            df[tok] = df.get(tok, 0) + 1

    k1 = 1.5
    b = 0.75
    scored: list[ScoredPassage] = []
    unique_q_tokens = list(dict.fromkeys(query_tokens))

    for p, tf in zip(passages, doc_tf, strict=True):
        dl = len(p.tokens)
        score = 0.0
        for tok in unique_q_tokens:
            freq = tf.get(tok, 0)
            if freq == 0:
                continue
            doc_freq = df.get(tok, 0)
            idf = math.log((n_docs - doc_freq + 0.5) / (doc_freq + 0.5) + 1.0)
            # Slightly emphasize bigrams and multi-char Latin terms over single CJK unigrams
            tok_weight = 1.35 if len(tok) >= 2 else 0.55
            denom = freq + k1 * (1.0 - b + b * (dl / max(1.0, avg_dl)))
            score += tok_weight * idf * ((freq * (k1 + 1.0)) / denom)

        title_lower = p.title.lower()
        tags_lower = [t.lower() for t in p.tags]
        body_lower = p.text.lower()

        # Title / tag / exact-phrase boosts
        if query_tokens:
            title_hits = sum(1 for tok in unique_q_tokens if len(tok) >= 2 and tok in title_lower)
            tag_hits = sum(
                1 for tok in unique_q_tokens if len(tok) >= 2 and any(tok in tg for tg in tags_lower)
            )
            score += title_hits * 1.4
            score += tag_hits * 1.1

        for phrase in phrases:
            if phrase in title_lower:
                score += 4.5
            elif phrase in body_lower:
                score += 2.2

        if query_lower and len(query_lower) >= 4 and query_lower in title_lower:
            score += 5.0

        # Prefer high-signal compiled wiki reference sections on close ties
        if score > 0 and p.source_kind == "wiki_reference":
            score *= 1.15
        elif score > 0 and p.source_kind == "ai_tldr":
            score *= 1.05

        scored.append(ScoredPassage(passage=p, score=round(score, 4)))

    positive = [sp for sp in scored if sp.score > 0.0]

    # Broad / overview / zero-match fallback: compact overview/TL;DR per note first
    if is_broad or not positive:
        by_note: dict[str, list[PassageChunk]] = {}
        for p in passages:
            by_note.setdefault(p.note_id, []).append(p)
        fallback_list: list[ScoredPassage] = []
        # Round-robin pick best overview / reference / first chunk per note
        for note in notes:
            nid = str(note.get("id") or "")
            note_chunks = by_note.get(nid, [])
            if not note_chunks:
                continue
            ref_chunks = [c for c in note_chunks if c.source_kind == "wiki_reference"]
            tldr_chunks = [c for c in note_chunks if c.source_kind == "ai_tldr"]
            primary = ref_chunks[0] if ref_chunks else (tldr_chunks[0] if tldr_chunks else note_chunks[0])
            fallback_list.append(ScoredPassage(passage=primary, score=1.0))
        # If budget still has room, append second chunk from wiki_reference/raw
        if positive:
            positive.sort(key=lambda sp: sp.score, reverse=True)
            seen_ids = {sp.passage.chunk_id for sp in fallback_list}
            for sp in positive:
                if sp.passage.chunk_id not in seen_ids:
                    fallback_list.append(sp)
                    seen_ids.add(sp.passage.chunk_id)
        ranked = fallback_list
    else:
        positive.sort(key=lambda sp: sp.score, reverse=True)
        ranked = positive

    # Greedy pack within token_budget enforcing per-note diversity cap
    selected: list[ScoredPassage] = []
    deferred: list[ScoredPassage] = []
    per_note_counts: dict[str, int] = {}
    used_tokens = 0

    for sp in ranked:
        if len(selected) >= max_total_passages:
            break
        nid = sp.passage.note_id
        if per_note_counts.get(nid, 0) >= max_passages_per_note:
            deferred.append(sp)
            continue
        est = sp.passage.token_estimate
        if selected and used_tokens + est > token_budget:
            continue
        if not selected and est > token_budget:
            # Hard-trim single oversized passage to fit safely inside budget
            char_cap = max(240, int(token_budget * 2.2))
            trimmed_text = sp.passage.text[:char_cap].rstrip() + "..."
            trimmed_chunk = PassageChunk(
                chunk_id=sp.passage.chunk_id,
                note_id=sp.passage.note_id,
                title=sp.passage.title,
                date=sp.passage.date,
                tags=sp.passage.tags,
                source_kind=sp.passage.source_kind,
                section=sp.passage.section,
                text=trimmed_text,
                tokens=sp.passage.tokens,
                token_estimate=estimate_tokens(trimmed_text) + 24,
                order_index=sp.passage.order_index,
            )
            selected.append(ScoredPassage(passage=trimmed_chunk, score=sp.score))
            used_tokens += trimmed_chunk.token_estimate
            per_note_counts[nid] = per_note_counts.get(nid, 0) + 1
            break
        selected.append(sp)
        used_tokens += est
        per_note_counts[nid] = per_note_counts.get(nid, 0) + 1

    # Second pass: only relax per-note cap if a single note matched and budget remains
    if len(selected) < max_total_passages and deferred and len(per_note_counts) <= 1:
        for sp in deferred:
            if len(selected) >= max_total_passages:
                break
            est = sp.passage.token_estimate
            if used_tokens + est > token_budget:
                continue
            selected.append(sp)
            used_tokens += est

    return selected
