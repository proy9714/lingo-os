"""Marking the Level Lab's typed meanings and translations, and writing its sentences (docs/LEVEL_LAB.md).

A typed meaning is checked against the dictionary first: an answer whose every part is one of the word's meanings is
right without asking anyone. Everything else, and every translation, is marked by the AI chosen in Settings, at
temperature 0, against a fixed set of verdicts (right, partly right, wrong). How often that AI agrees with known
verdicts is measured before the Level Lab unlocks (app/level/ai_check.py), and the test's model counts that error
rate in, so a less reliable marker gives a wider range instead of a confident wrong one.

A test sentence is written by the AI around target words of known frequency, but its difficulty is checked here, not
taken on trust: every other word must be in the frequency list and much commoner than the targets, or the sentence
is written again.
"""

from __future__ import annotations

import random
import re
import unicodedata
from dataclasses import dataclass
from typing import Any, Literal

from pydantic import BaseModel, Field

from app.ai.gateway import Gateway
from app.languages.frequency import rank_of
from app.languages.registry import get as language_spec

GRADE_TASK = "level.grade"
SENTENCE_TASK = "level.sentence"
DONT_KNOW = {"", "?", "??", "-", "idk", "i dont know", "dont know", "no idea", "not sure", "none", "n/a", "pass"}
SENTENCE_WORDS = (5, 16)  # words in a test sentence, counted as the analyser does
OTHER_RANK = (600, 0.45)  # every other content word at most max(600, 0.45 × the commonest target's rank)


class GradingError(Exception):
    """The AI's marks don't fit the question (a word left out): the answer isn't saved, the learner can retry.
    A provider that can't be reached, or answers unusably twice, raises AIUnavailable (app/ai/gateway.py)."""


class TypedVerdict(BaseModel):
    verdict: Literal["right", "partial", "wrong"]
    reason: str = Field(default="", max_length=300)


class WordVerdict(BaseModel):
    word: str
    verdict: Literal["right", "wrong"]


class SentenceVerdicts(BaseModel):
    words: list[WordVerdict]


class MadeSentence(BaseModel):
    sentence: str = Field(max_length=400)
    translation: str = Field(max_length=600)


def language_name(lang: str) -> str:
    spec = language_spec(lang)
    return spec.name if spec else lang


# ------------------------------------------------------------------ typed meanings


def norm(text: str) -> str:
    """An English answer or meaning, compared loosely: case, accents, punctuation, a leading 'to' or article."""
    text = unicodedata.normalize("NFKD", text.replace("’", "'")).encode("ascii", "ignore").decode().lower()
    text = re.sub(r"\([^)]*\)", " ", text)
    text = re.sub(r"[^a-z0-9' -]+", " ", text)
    text = re.sub(r"\s+", " ", text).strip(" -'")
    return re.sub(r"^(?:to|a|an|the|be) ", "", text).strip()


def is_blank(answer: str | None) -> bool:
    return answer is None or norm(answer).replace("'", "") in DONT_KNOW


def dictionary_match(answer: str, meanings: list[str]) -> bool:
    """Every part of the answer ('house, home') is one of the dictionary's meanings."""
    keys = {norm(m) for m in meanings} - {""}
    parts = [norm(p) for p in re.split(r"[;,/]| or ", answer)]
    parts = [p for p in parts if p]
    return bool(parts) and bool(keys) and all(p in keys for p in parts)


def grade_typed(ai: Gateway, lang: str, word: str, reading: str, meanings: list[str], answer: str | None, *,
                cache: bool = True, use_dictionary: bool = True) -> dict[str, Any]:
    """{verdict: right | partial | wrong | skip, by: dictionary | ai | blank, reason}. The marking check passes
    use_dictionary=False, so that every one of its verdicts is the AI's."""
    if is_blank(answer):
        return {"verdict": "skip", "by": "blank", "reason": ""}
    assert answer is not None
    if use_dictionary and dictionary_match(answer, meanings):
        return {"verdict": "right", "by": "dictionary", "reason": ""}
    variables = {
        "language": language_name(lang), "word": word, "reading": f" (read {reading})" if reading and reading != word else "",
        "meanings": "; ".join(meanings[:14]) or "(none in the dictionary)", "answer": answer.strip()[:200],
    }
    result, meta = ai.structured(GRADE_TASK, "level_grade_typed", variables, TypedVerdict, cache=cache)
    return {"verdict": result.verdict, "by": "ai", "reason": result.reason, "model": meta.get("model")}


# ------------------------------------------------------------------ sentences


def grade_sentence(ai: Gateway, lang: str, sentence: str, reference: str, words: list[str], answer: str | None, *,
                   cache: bool = True) -> dict[str, str]:
    """{word: right | wrong | skip} for each target word of the sentence."""
    if is_blank(answer):
        return {w: "skip" for w in words}
    assert answer is not None
    variables = {"language": language_name(lang), "sentence": sentence, "reference": reference,
                 "words": ", ".join(words), "answer": answer.strip()[:600]}
    result, _meta = ai.structured(GRADE_TASK, "level_grade_sentence", variables, SentenceVerdicts, cache=cache)
    by_word = {v.word.strip().lower(): v.verdict for v in result.words}
    out: dict[str, str] = {}
    for n, word in enumerate(words):
        verdict = by_word.get(word.lower())
        if verdict is None and len(result.words) == len(words):
            verdict = result.words[n].verdict  # the same order, the word written a little differently
        if verdict is None:
            raise GradingError(f"the marker left out '{word}'")
        out[word] = verdict
    return out


@dataclass(frozen=True)
class Target:
    word: str
    reading: str
    rank: int
    gloss: str


def _forms(token: Any) -> set[str]:
    return {f.lower() for f in (token.text, token.lemma, token.base, *token.lookup_forms) if f}


def check_sentence(lang: str, sentence: str, targets: list[Target], max_other: int) -> tuple[bool, list[str]]:
    """(usable, words that are too rare). Usable: every target is in it, it has 5–16 words, and every other content
    word is in the frequency list at a rank no higher than `max_other`."""
    from app.languages import analyze

    tokens, _ = analyze(lang, sentence)
    words = [t for t in tokens if t.is_word]
    if not SENTENCE_WORDS[0] <= len(words) <= SENTENCE_WORDS[1]:
        return False, []
    found = {t.word.lower(): False for t in targets}
    too_rare: list[str] = []
    for token in words:
        forms = _forms(token)
        hit = next((t for t in targets if t.word.lower() in forms or (t.reading and t.reading in forms)), None)
        if hit:
            found[hit.word.lower()] = True
            continue
        if not token.learnable:
            continue  # particles, articles, names the analyser knows
        rank = rank_of(lang, *forms)
        if rank is None or rank > max_other:
            too_rare.append(token.text)
    return all(found.values()) and not too_rare, too_rare


def make_sentence(ai: Gateway, lang: str, targets: list[Target], rng: random.Random, attempts: int = 3) -> dict[str, Any] | None:
    """A sentence around these words whose other words are all much commoner, checked here; None if the AI can't
    write one in a few tries. Raises AIUnavailable when the AI can't be reached."""
    max_other = int(max(OTHER_RANK[0], OTHER_RANK[1] * min(t.rank for t in targets)))
    avoid: list[str] = []
    for _ in range(attempts):
        variables = {
            "language": language_name(lang),
            "targets": "\n".join(f"- {t.word}{f' ({t.reading})' if t.reading and t.reading != t.word else ''}: {t.gloss}" for t in targets),
            "avoid": f"Don't use these words, they are too rare for this sentence: {', '.join(avoid)}." if avoid else "",
            "seed": rng.randrange(1, 10_000),
        }
        made, _meta = ai.structured(SENTENCE_TASK, "level_make_sentence", variables, MadeSentence, cache=False)
        sentence = made.sentence.strip()
        usable, too_rare = check_sentence(lang, sentence, targets, max_other)
        if usable:
            return {"sentence": sentence, "translation": made.translation.strip(), "max_other_rank": max_other}
        avoid = list(dict.fromkeys([*avoid, *too_rare]))[:12]
    return None
