"""Deterministic Traditional vs. Simplified Chinese script normalization via OpenCC."""

from __future__ import annotations

from functools import lru_cache

from opencc import OpenCC


@lru_cache(maxsize=4)
def _get_converter(profile: str) -> OpenCC:
    return OpenCC(profile)


def normalize_chinese_script(text: str, language: str) -> str:
    """Normalizes Chinese transcripts to Traditional (zh-Hant) or Simplified (zh-Hans).

    Leaves English ('en') and Japanese ('ja') text untouched.
    """
    if not text:
        return text
    if language == "zh-Hant":
        return str(_get_converter("s2t").convert(text))
    if language == "zh-Hans":
        return str(_get_converter("t2s").convert(text))
    return text
