"""Word frequency ranks from wordfreq (lists are lowercase; rank 1 = most frequent)."""

from __future__ import annotations

import re
import unicodedata
from functools import lru_cache

LIST_SIZE = 50_000
ARABIC_MARKS = "[\u064b-\u065f\u0670\u0640]"  # vowel marks, as texts for learners have them: the list is written without
_MARKS = re.compile(ARABIC_MARKS)

# What a word no list and no table knows is most likely a form of: (beginning, ending, what replaces the ending). A guess
# counts only when the result is itself a word of the list, and only to tell how common the word is, never what it is.
GUESSES: dict[str, list[tuple[str, str, list[str]]]] = {
    "de": [("", "e", ["en"]), ("", "st", ["en"]), ("", "t", ["en"])],
    "es": [("", "o", ["ar", "er", "ir"]), ("", "a", ["ar", "er", "ir"]), ("", "s", [""]), ("", "es", [""])],
    "pt": [("", "o", ["ar", "er", "ir"]), ("", "a", ["ar", "er", "ir"]), ("", "s", [""])],
    "it": [("", "o", ["are", "ere", "ire"]), ("", "a", ["are"]), ("", "i", ["o", "e", "a"])],
    "fr": [("", "e", ["er"]), ("", "es", ["er", ""]), ("", "s", [""])],
    "ro": [("", "ez", ["a"]), ("", "esc", ["i"]), ("", "i", ["", "e"])],
    "ru": [("", "аю", ["ать"]), ("", "яю", ["ять"]), ("", "ает", ["ать"]), ("", "яет", ["ять"]), ("", "ят", ["ить", "еть"]), ("", "ит", ["ить", "еть"]),
           ("", "жу", ["зать", "дить", "зить", "жить"]), ("", "чу", ["тить", "чить"]), ("", "щу", ["стить", "скать"]), ("", "шу", ["сить", "сать"]),
           ("", "ю", ["ить", "ять"]), ("", "у", ["а"]), ("", "ов", [""]), ("", "ы", ["", "а"]), ("", "е", ["а", ""])],
    "hi": [("", "ता", ["ना"]), ("", "ती", ["ना"]), ("", "ते", ["ना"]), ("", "ियाँ", ["ी"]), ("", "ें", [""]), ("", "े", ["ा"])],
    "ko": [("", "하다", ["하", ""]), ("", "아하다", [""]), ("", "어하다", [""])],
    "ar": [("سأ", "", [""]), ("سي", "", [""]), ("أ", "", [""]), ("ي", "", [""]), ("ت", "", [""]), ("ن", "", [""]),
           ("", "ان", ["", "ة"]), ("", "تان", ["ة"]), ("", "ون", [""]), ("", "ين", [""]), ("", "اء", [""])],
}


@lru_cache(maxsize=None)
def top_words(lang: str) -> tuple[str, ...]:
    from wordfreq import top_n_list  # half a second to import: only when the first text is analysed

    return tuple(top_n_list(lang, LIST_SIZE))


@lru_cache(maxsize=None)
def _ranks(lang: str) -> dict[str, int]:
    return {word: index + 1 for index, word in enumerate(top_words(lang))}


def key(word: str) -> str:
    """A word as the lists write it: in lower case, German ß as ss (gross, heissen), Arabic without vowel marks, and
    letters that can be stored in two ways (Hindi ढ़) in the usual one."""
    return _MARKS.sub("", unicodedata.normalize("NFC", word.lower().replace("ß", "ss")))


def guessed_rank(lang: str, word: str) -> int | None:
    """How common a word is that isn't in the list itself, from the word it's most likely a form of."""
    word, ranks = key(word), _ranks(lang)
    least = {"ko": 1, "ar": 2}.get(lang, 3)
    found = [
        ranks[stem + new] for start, end, swaps in GUESSES.get(lang, [])
        if word.startswith(start) and word.endswith(end) and len(stem := word[len(start):len(word) - len(end)]) >= (3 if start else least)
        for new in swaps if stem + new in ranks
    ]
    return min(found) if found else None


def rank_of(lang: str, *forms: str) -> int | None:
    """Best (lowest) rank among the given forms, or None if none is in the top list."""
    ranks = _ranks(lang)
    keys = [key(f) for f in forms if f]
    if lang == "ko":  # the Korean list has verbs by their stem alone: 먹 for 먹다
        keys = [k if k in ranks or len(k) < 2 or not k.endswith("다") else k[:-1] for k in keys]
    found = [ranks[k] for k in keys if k in ranks]
    return min(found) if found else None


def word_at(lang: str, rank: int) -> str:
    words = top_words(lang)
    return words[max(1, min(rank, len(words))) - 1]
