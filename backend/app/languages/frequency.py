"""Word frequency ranks from wordfreq (lists are lowercase; rank 1 = most frequent)."""

from __future__ import annotations

from functools import lru_cache

LIST_SIZE = 50_000


@lru_cache(maxsize=None)
def top_words(lang: str) -> tuple[str, ...]:
    from wordfreq import top_n_list  # half a second to import: only when the first text is analysed

    return tuple(top_n_list(lang, LIST_SIZE))


@lru_cache(maxsize=None)
def _ranks(lang: str) -> dict[str, int]:
    return {word: index + 1 for index, word in enumerate(top_words(lang))}


def key(word: str) -> str:
    """A word as the lists write it: in lower case, and German ß as ss (gross, heissen)."""
    return word.lower().replace("ß", "ss")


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
