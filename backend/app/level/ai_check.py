"""The Level Lab's lock: it opens only when the AI chosen in Settings marks answers reliably (docs/LEVEL_LAB.md).

A ping only shows that a key works. The check here gives the AI 16 answers in the language whose marks are known
(app/level/check_cases.py) and has it write one test sentence. It passes when it agrees on at least 90% of the marks
and the sentence passes the app's own frequency check. The result is kept per language with the provider and model
that took it: choosing another provider or model locks the Level Lab again until it is checked.

How often the marker disagreed is also the error rate the test's model allows for (vocab_test.marker_error), so a
weaker marker widens the result's range instead of narrowing it falsely.
"""

from __future__ import annotations

import random
from concurrent.futures import ThreadPoolExecutor
from typing import Any

from sqlalchemy import Connection, text

from app.ai.gateway import AIUnavailable, Gateway
from app.db import settings_store
from app.level import grading, items
from app.level.check_cases import CASES, verdict_count
from app.timeutil import to_iso, utc_now

PASS_AT = 0.9
KEY = "level.ai_check.{lang}"
SENTENCE_RANKS = (900, 1600)  # the sample sentence's two target words come from about here


def marker(ai: Gateway) -> dict[str, Any] | None:
    """The provider and model that would mark answers now, or None (with no usable AI)."""
    status = ai.status(grading.GRADE_TASK)
    if not status.get("enabled"):
        return None
    return {"provider": status["provider_id"], "label": status["provider"], "model": status["model"]}


def saved(conn: Connection, lang: str) -> dict[str, Any] | None:
    return settings_store.get(conn, KEY.format(lang=lang))


def state(ai: Gateway, conn: Connection, lang: str) -> dict[str, Any]:
    """{ready, reason, where, marker, check}: whether the Level Lab test can start for this language, and why not."""
    now = marker(ai)
    check = saved(conn, lang)
    out: dict[str, Any] = {"ready": False, "where": "computer", "marker": now, "check": check}
    if now is None:
        why = ai.status(grading.GRADE_TASK).get("reason") or "no AI is set up"
        out["reason"] = f"The Level Lab needs a working AI to mark typed answers and translations ({why}). Set one up in Settings → AI."
    elif lang not in CASES:
        out["reason"] = "The Level Lab has no marking check for this language yet."
    elif not check or check.get("provider") != now["provider"] or check.get("model") != now["model"]:
        out["reason"] = (f"Check {now['label']} ({now['model']}) for the Level Lab first, in Settings → AI: "
                         "it shows whether it marks answers reliably in this language.")
    elif not check.get("passed"):
        out["reason"] = (f"{now['label']} ({now['model']}) agreed with {round(100 * check['agreement'])}% of the known marks "
                         f"(it needs {round(100 * PASS_AT)}%){'' if check.get('sentence_ok', True) else ' and could not write a usable test sentence'}. "
                         "Choose a stronger model in Settings → AI and check again.")
    else:
        out["ready"], out["reason"] = True, None
    return out


def marker_error(check: dict[str, Any] | None) -> float:
    """How often the marker gets a verdict wrong, as the test's model counts it: misses + 1 out of checks + 2, so
    even a perfect check allows for some error."""
    if not check:
        return 0.1
    return (int(check.get("misses", 0)) + 1) / (int(check.get("verdicts", 0)) + 2)


def _sample_targets(dict_conn: Connection, lang: str) -> list[grading.Target]:
    out: list[grading.Target] = []
    used: set[str] = set()
    for rank in SENTENCE_RANKS:
        found = items.candidate_near(dict_conn, lang, rank, used, max_scan=200)
        if found:
            used.add(found.word.lower())
            out.append(grading.Target(found.word, found.reading, found.rank, found.gloss))
    return out


def run(ai: Gateway, conn: Connection, dict_conn: Connection, lang: str) -> dict[str, Any]:
    """Run the check for one language and keep its result. Raises AIUnavailable when no AI can be reached."""
    now = marker(ai)
    if now is None:
        raise AIUnavailable(ai.status(grading.GRADE_TASK).get("reason") or "no AI is set up")
    if lang not in CASES:
        raise ValueError(f"no marking check for '{lang}'")
    cases = CASES[lang]
    targets = _sample_targets(dict_conn, lang)
    if len(targets) < 2:
        raise ValueError("The Level Lab needs a dictionary for this language first (Settings → Dictionaries).")

    def typed(case: tuple) -> list[dict[str, Any]]:
        word, reading, meanings, answer, expected = case
        try:
            got = grading.grade_typed(ai, lang, word, reading, meanings, answer, cache=False, use_dictionary=False)["verdict"]
        except (grading.GradingError, AIUnavailable) as exc:  # an unusable answer counts as a wrong mark
            got = f"unusable: {exc}"[:120]
        return [{"kind": "typed", "word": word, "answer": answer, "expected": expected, "got": got}]

    def sentence(case: tuple) -> list[dict[str, Any]]:
        text_, reference, words, answer, expected = case
        try:
            got = grading.grade_sentence(ai, lang, text_, reference, words, answer, cache=False)
        except (grading.GradingError, AIUnavailable) as exc:
            got = {w: f"unusable: {exc}"[:120] for w in words}
        return [{"kind": "sentence", "word": w, "answer": answer, "expected": e, "got": got[w]} for w, e in zip(words, expected)]

    jobs = [(typed, c) for c in cases["typed"]] + [(sentence, c) for c in cases["sentences"]]
    with ThreadPoolExecutor(max_workers=4) as pool:
        results = [row for rows in pool.map(lambda job: job[0](job[1]), jobs) for row in rows]
    if all(str(r["got"]).startswith("unusable") for r in results):
        raise AIUnavailable(str(results[0]["got"]).removeprefix("unusable: "))  # nothing answered at all
    misses = [r for r in results if r["got"] != r["expected"]]
    agreement = 1 - len(misses) / len(results)

    try:
        made = grading.make_sentence(ai, lang, targets, random.Random())
    except AIUnavailable:
        made = None
    sentence_ok, sample = made is not None, (made or {}).get("sentence")
    passed = agreement >= PASS_AT and sentence_ok
    check = {
        "provider": now["provider"], "label": now["label"], "model": now["model"], "passed": passed,
        "agreement": round(agreement, 3), "verdicts": len(results), "misses": len(misses),
        "sentence_ok": sentence_ok, "sample_sentence": sample, "missed": misses, "checked_at": to_iso(utc_now()),
    }
    settings_store.put(conn, KEY.format(lang=lang), check)
    return {"language": lang, **check, "state": state(ai, conn, lang)}


def languages(conn: Connection) -> list[str]:
    return [str(r[0]) for r in conn.execute(text("SELECT code FROM languages WHERE enabled = 1 ORDER BY position"))]


assert all(verdict_count(lang) == 16 for lang in CASES)
