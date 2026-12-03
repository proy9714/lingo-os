"""How much of a sentence was said (or typed) back: the share of its words matched in order.

Shadowing scores a recording's transcript against the line with it. Case, accents and punctuation don't count;
Japanese is compared by kana (so kanji and kana spellings match), Chinese character by character.
"""

from __future__ import annotations

import unicodedata
from difflib import SequenceMatcher


def _fold(value: str) -> str:
    value = unicodedata.normalize("NFKC", value).lower().replace("ß", "ss")
    value = "".join(c for c in unicodedata.normalize("NFD", value) if unicodedata.category(c) != "Mn")
    # punctuation and symbols become spaces; vowel signs of Hindi and Bengali (Mc) stay part of their word
    return "".join(" " if unicodedata.category(c)[0] in "PS" else c for c in value)


def _kana(value: str) -> str:
    from app.languages import get_pack
    from app.languages.ja import to_hiragana

    tagger = get_pack("ja").tagger  # reuse the loaded MeCab tagger
    parts = []
    for word in tagger(unicodedata.normalize("NFKC", value)):
        if word.feature.pos1 in {"補助記号", "記号", "空白"}:
            continue
        parts.append(to_hiragana(word.feature.kana or word.surface))
    return "".join(parts)


def _share(want: str | list[str], got: str | list[str]) -> float:
    if not want:
        return 0.0
    matched = sum(block.size for block in SequenceMatcher(None, want, got, autojunk=False).get_matching_blocks())
    return round(matched / len(want), 3)


def score(lang: str, expected: str, typed: str) -> float:
    """0–1: how much of `expected` is in `typed`, in order."""
    if lang == "ja":
        return _share(_kana(expected), _kana(typed))
    from app.languages.registry import get

    spec = get(lang)
    if spec and not spec.spaced:  # Chinese: compare character by character
        return _share(_fold(expected).replace(" ", ""), _fold(typed).replace(" ", ""))
    return _share(_fold(expected).split(), _fold(typed).split())
