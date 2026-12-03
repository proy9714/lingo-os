"""Adaptive vocabulary test (docs/LEVEL_LAB.md, ARCHITECTURE §6.12).

Each word is shown with four meanings and "I don't know"; one tap answers it. The words come from the frequency list
(app/level/items.py): no cognates you can read from English, no compounds you can work out from their parts, no names,
so a word's difficulty really is its frequency rank.

Model. You know the word at rank r with probability p = 1 / (1 + (r / r50)^k): r50 is your frontier (the rank where you
know half the words), k how sharply your knowledge falls off past it. Both are estimated, on a grid, from every answer:

    you know it (p)           right 1 − slip − blank · wrong slip · "don't know" blank
    you don't (1 − p)         right ε + (1 − ε)·γ/4 · wrong (1 − ε)·γ·3/4 · "don't know" (1 − ε)(1 − γ)

γ is how often you guess rather than say "I don't know", measured on made-up words (picking any meaning for one is a
guess); ε the chance of working out a word you haven't learned (a related word, its parts). How long a right answer
took counts too: known words are recognised quickly, worked-out ones take longer, so a slow right answer is weaker
evidence. Each next word is the one whose answer is expected to tell the most about (r50, k) (the largest expected
information gain), and the test stops once the 90% range of your vocabulary is narrow enough (usually 35–45 words).
The result is a range, never a single exact number.
"""

from __future__ import annotations

import json
import math
import random
import statistics
import threading
from typing import Any

import numpy as np
from sqlalchemy import Connection, text

from app.config import AppConfig
from app.engine.profile import apply_measurement, band_for_size, get_profile
from app.engine.vocab_model import DEFAULT_K, expected_vocabulary, solve_r50
from app.level import items as item_source
from app.services import vocab
from app.timeutil import to_iso, utc_now

VERSION = 2
GRID = np.linspace(math.log(50), math.log(40_000), 161)  # log r50
K_GRID = np.array([1.2, 1.6, 2.0, 2.5, 3.2, 4.0])
K_PRIOR_SD = 0.35  # in log k, around 2.5
PRIOR_SD = 1.4  # in log r50, around what the app thought before the test
PRIOR_RANGE = (300.0, 12_000.0)  # a profile from an earlier, broken measurement can't pull the prior to an extreme
SLIP, BLANK, INFER = 0.04, 0.03, 0.08
GUESS_PRIOR = (1.0, 5.0)  # Beta prior on guessing instead of "I don't know" (about one guess in six)
FAST_KNOWN, FAST_INFERRED = 0.85, 0.35  # P(a right answer is quick | known), P(… | worked out)
SLOW_MS, SLOW_RANGE = 7000, (4500, 12000)  # a right answer slower than this (or 2.2 × your usual) counts as slow
OPTIONS = 4
PSEUDO_AT = {5, 12, 19, 26, 33, 40, 47}
LADDER = (700, 2500, 8000)  # the first three words, before anything is known
CANDIDATES = np.geomspace(80, 30_000, 50)
MIN_REAL, MAX_REAL, TARGET_RATIO = 30, 50, 1.9
MIN_TO_SAVE = 12
TYPICAL = 45
BANDS = ((1, 1000), (1001, 2000), (2001, 4000), (4001, 8000), (8001, 16000), (16001, 32000))
CATEGORIES = ("right", "wrong", "skip")


class TestError(ValueError):
    pass


# ------------------------------------------------------------------ the model


_SIZES: np.ndarray | None = None


def sizes() -> np.ndarray:
    """Expected vocabulary for every (k, r50) on the grid."""
    global _SIZES
    if _SIZES is None:
        _SIZES = np.array([[expected_vocabulary(round(math.exp(g), 3), float(k)) for g in GRID] for k in K_GRID])
    return _SIZES


_WARMING: set[str] = set()
_WARM_LOCK = threading.Lock()


def warm_in_background(lang: str) -> None:
    """Called when the Level Lab opens: by the time you press Start, the word lists and the model's table are loaded."""
    with _WARM_LOCK:
        if lang in _WARMING:
            return
        _WARMING.add(lang)

    def run() -> None:
        try:
            sizes()
            item_source.warm(lang)
        except Exception:  # noqa: BLE001 - warming is only a head start; the test loads what it needs anyway
            with _WARM_LOCK:
                _WARMING.discard(lang)

    threading.Thread(target=run, name=f"vocab-test-warm-{lang}", daemon=True).start()


def _p_known(rank: float | np.ndarray) -> np.ndarray:
    """P(known) for each (k, r50) on the grid; with an array of ranks, shape (ranks, k, r50)."""
    r50 = np.exp(GRID)[None, :]
    k = K_GRID[:, None]
    ranks = np.atleast_1d(np.asarray(rank, dtype=float))[:, None, None]
    return np.squeeze(1.0 / (1.0 + (ranks / r50) ** k), axis=0) if np.ndim(rank) == 0 else 1.0 / (1.0 + (ranks / r50) ** k)


def _likelihoods(p: np.ndarray, guess: float) -> dict[str, np.ndarray]:
    unknown_right = INFER + (1 - INFER) * guess / OPTIONS
    return {
        "right": p * (1 - SLIP - BLANK) + (1 - p) * unknown_right,
        "wrong": p * SLIP + (1 - p) * (1 - INFER) * guess * (OPTIONS - 1) / OPTIONS,
        "skip": p * BLANK + (1 - p) * (1 - INFER) * (1 - guess),
    }


def guess_rate(answers: list[dict[str, Any]]) -> tuple[float, int, int]:
    """(γ, made-up words shown, made-up words you chose a meaning for)."""
    pseudo = [a for a in answers if a["pseudo"] and a.get("category")]
    claimed = sum(1 for a in pseudo if a["category"] != "skip")
    return (GUESS_PRIOR[0] + claimed) / (GUESS_PRIOR[0] + GUESS_PRIOR[1] + len(pseudo)), len(pseudo), claimed


def slow_after(answers: list[dict[str, Any]]) -> float:
    """How long a right answer may take and still count as recognised: 2.2 × your usual time on the commonest words
    you got right (the ones you surely know), so a slow reader or a slow phone isn't marked down everywhere."""
    right = sorted((a for a in answers if not a["pseudo"] and a.get("category") == "right" and a.get("ms") and a.get("rank")),
                   key=lambda a: a["rank"])
    times = [a["ms"] for a in right[: max(4, len(right) // 2)]]
    if len(times) < 4:
        return SLOW_MS
    return float(min(SLOW_RANGE[1], max(SLOW_RANGE[0], 2.2 * statistics.median(times))))


def posterior(answers: list[dict[str, Any]], prior_mu: float) -> tuple[np.ndarray, float]:
    """Weights over the (k, r50) grid, and γ. `answers`: {pseudo, rank, category, ms} (see _answers)."""
    guess, _, _ = guess_rate(answers)
    log_k = np.log(K_GRID)[:, None]
    log_w = -0.5 * ((GRID[None, :] - prior_mu) / PRIOR_SD) ** 2 - 0.5 * ((log_k - math.log(DEFAULT_K)) / K_PRIOR_SD) ** 2
    log_w = np.broadcast_to(log_w, (len(K_GRID), len(GRID))).copy()
    slow = slow_after(answers)
    for answer in answers:
        if answer["pseudo"] or answer.get("category") not in CATEGORIES or not answer.get("rank"):
            continue
        p = _p_known(answer["rank"])
        likelihood = _likelihoods(p, guess)[answer["category"]]
        if answer["category"] == "right" and answer.get("ms"):
            fast = answer["ms"] <= slow
            known = p * (1 - SLIP - BLANK) * (FAST_KNOWN if fast else 1 - FAST_KNOWN)
            unknown = (1 - p) * (INFER + (1 - INFER) * guess / OPTIONS) * (FAST_INFERRED if fast else 1 - FAST_INFERRED)
            likelihood = known + unknown
        log_w += np.log(likelihood + 1e-12)
    w = np.exp(log_w - log_w.max())
    return w / w.sum(), guess


def _quantiles(w: np.ndarray, values: np.ndarray, qs: tuple[float, ...]) -> list[float]:
    order = np.argsort(values, axis=None)
    flat_values, flat_w = values.ravel()[order], w.ravel()[order]
    cumulative = np.cumsum(flat_w)
    return [float(flat_values[min(int(np.searchsorted(cumulative, q)), len(flat_values) - 1)]) for q in qs]


def information(w: np.ndarray, guess: float, ranks: np.ndarray) -> np.ndarray:
    """Expected information gain (in nats) about (k, r50) from asking a word at each of these ranks."""
    p = _p_known(ranks)  # (ranks, k, r50)
    tables = _likelihoods(p, guess)
    stacked = np.stack([tables[c] for c in CATEGORIES])  # (category, ranks, k, r50)
    predictive = np.einsum("cnkg,kg->cn", stacked, w)
    entropy = -np.sum(predictive * np.log(predictive + 1e-12), axis=0)
    expected = -np.einsum("cnkg,kg->n", stacked * np.log(stacked + 1e-12), w)
    return entropy - expected


# ------------------------------------------------------------------ state


def _load(conn: Connection, assessment_id: int) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    row = conn.execute(
        text("SELECT id, language_code, status, result_json, method FROM assessments WHERE id = :id"), {"id": assessment_id}
    ).first()
    if not row or row[4] != "vocab_adaptive":
        raise TestError("no such vocabulary test")
    assessment = {"id": row[0], "lang": row[1], "status": row[2], "meta": json.loads(row[3])}
    rows = conn.execute(
        text("SELECT id, seq, item_type, prompt_json, response, score, response_ms FROM assessment_items "
             "WHERE assessment_id = :id ORDER BY seq"),
        {"id": assessment_id},
    ).all()
    items = [
        {"id": r[0], "seq": r[1], "type": r[2], "pseudo": r[2] == "pseudo_word", "prompt": json.loads(r[3]),
         "response": json.loads(r[4]) if r[4] else None, "score": r[5], "ms": r[6]}
        for r in rows
    ]
    return assessment, items


def _answers(items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Answered items as {pseudo, rank, category, ms}. Tests from before version 2 (a yes/no, then a meaning for each
    yes) map onto the same categories: yes and the right meaning → right; yes and a wrong one → wrong; no, or yes and
    then "not sure" → don't know."""
    out = []
    for item in items:
        response = item["response"] or {}
        category = response.get("category")
        if category in ("yes_right", "yes_wrong", "no"):  # version 1
            category = {"yes_right": "right", "no": "skip"}.get(category) or ("wrong" if response.get("choice") is not None else "skip")
        if category not in CATEGORIES:
            continue
        out.append({"pseudo": item["pseudo"], "rank": item["prompt"].get("rank"), "category": category,
                    "ms": response.get("ms"), "item": item})
    return out


# ------------------------------------------------------------------ flow


def _prior_mu(conn: Connection, lang: str) -> float:
    profile = get_profile(conn, lang)
    r50 = profile["r50"] if profile and profile.get("r50") else 800.0
    return math.log(min(PRIOR_RANGE[1], max(PRIOR_RANGE[0], r50)))


def start(conn: Connection, dict_conn: Connection, lang: str) -> dict[str, Any]:
    has_dictionary = dict_conn.execute(
        text("SELECT 1 FROM dictionaries WHERE language_code = :l AND enabled = 1"), {"l": lang}
    ).first()
    if not has_dictionary:
        raise TestError("The vocabulary test needs a dictionary for this language. Run `lingo dict import` first.")
    meta = {"version": VERSION, "prior_mu": _prior_mu(conn, lang), "seed": random.randrange(1 << 30)}
    assessment_id = conn.execute(
        text("INSERT INTO assessments (language_code, skill, method, result_json) VALUES (:l, 'vocabulary', 'vocab_adaptive', :meta)"),
        {"l": lang, "meta": json.dumps(meta)},
    ).lastrowid
    return {"assessment_id": assessment_id, **_next(conn, dict_conn, assessment_id)}


def answer(conn: Connection, dict_conn: Connection, cfg: AppConfig, assessment_id: int, item_id: int,
           choice: int | None, ms: int | None = None) -> dict[str, Any]:
    """One tap: the meaning chosen (an index into the options), or None for "I don't know"."""
    assessment, items = _load(conn, assessment_id)
    if assessment["status"] != "in_progress":
        raise TestError("this test is already finished")
    if assessment["meta"].get("version") != VERSION:
        raise TestError("this test was started by an older version of the app: start a new one")
    item = next((i for i in items if i["id"] == item_id), None)
    if not item:
        raise TestError("no such word in this test")
    if item["response"]:
        raise TestError("this word was already answered")
    options = item["prompt"].get("options") or []
    if choice is not None and not 0 <= choice < len(options):
        raise TestError("no such option")
    if choice is None:
        category = "skip"
    else:
        category = "right" if choice == item["prompt"].get("correct") else "wrong"
    ms = int(ms) if ms and 150 <= ms <= 120_000 else None  # a tap faster than that, or after a long pause, isn't timed
    conn.execute(
        text("UPDATE assessment_items SET response = :r, score = :s, response_ms = :ms WHERE id = :id"),
        {"r": json.dumps({"choice": choice, "category": category, "ms": ms}), "s": 1.0 if category == "right" else 0.0,
         "ms": ms, "id": item_id},
    )
    return _advance(conn, dict_conn, cfg, assessment_id)


def finish(conn: Connection, cfg: AppConfig, assessment_id: int) -> dict[str, Any]:
    assessment, items = _load(conn, assessment_id)
    if assessment["status"] != "in_progress":
        raise TestError("this test is already finished")
    real = [a for a in _answers(items) if not a["pseudo"]]
    if len(real) < MIN_TO_SAVE:
        conn.execute(
            text("UPDATE assessments SET status = 'abandoned', finished_at = :t WHERE id = :id"),
            {"t": to_iso(utc_now()), "id": assessment_id},
        )
        return {"done": True, "abandoned": True, "reason": f"Fewer than {MIN_TO_SAVE} words answered, so nothing was saved."}
    return _finalize(conn, cfg, assessment, items)


def _advance(conn: Connection, dict_conn: Connection, cfg: AppConfig, assessment_id: int) -> dict[str, Any]:
    assessment, items = _load(conn, assessment_id)
    answers = _answers(items)
    w, _guess = posterior(answers, assessment["meta"]["prior_mu"])
    mean_log_r50 = float(np.sum(w * GRID[None, :]))
    conn.execute(text("UPDATE assessment_items SET theta_after = :t WHERE id = :id"), {"t": mean_log_r50, "id": items[-1]["id"]})
    real = [a for a in answers if not a["pseudo"]]
    low, high = _quantiles(w, sizes(), (0.05, 0.95))
    if len(real) >= MAX_REAL or (len(real) >= MIN_REAL and high / max(low, 1.0) <= TARGET_RATIO):
        return _finalize(conn, cfg, assessment, items)
    return _next(conn, dict_conn, assessment_id)


def _next(conn: Connection, dict_conn: Connection, assessment_id: int) -> dict[str, Any]:
    assessment, items = _load(conn, assessment_id)
    lang, meta = assessment["lang"], assessment["meta"]
    seq = len(items) + 1
    rng = random.Random(meta["seed"] + seq * 7919)
    used = {i["prompt"]["word"].lower() for i in items}
    prompt: dict[str, Any] | None = None
    item_type = "meaning_choice"
    if seq in PSEUDO_AT:
        fake = item_source.pseudo_word(dict_conn, lang, rng)
        options = item_source.pseudo_options(dict_conn, lang, fake, used, rng) if fake else []
        if fake and len(options) == OPTIONS:
            prompt, item_type = {"word": fake, "rank": None, "pseudo": True, "options": options, "correct": -1}, "pseudo_word"
    if prompt is None:
        real = sum(1 for i in items if not i["pseudo"])
        if real < len(LADDER):
            target = float(LADDER[real]) * math.exp(rng.gauss(0, 0.2))  # so no two tests open alike
        else:
            w, guess = posterior(_answers(items), meta["prior_mu"])
            gain = information(w, guess, CANDIDATES)
            best = np.argsort(-gain)[:3]  # one of the three most telling ranks, so no two tests are alike
            target = float(CANDIDATES[int(rng.choice(list(best)))] * math.exp(rng.gauss(0, 0.12)))
        candidate = None
        for _ in range(4):  # a word whose wrong options can be found
            candidate = item_source.candidate_near(dict_conn, lang, int(min(max(target, 20), 30_000)), used)
            if candidate is None:
                break
            wrong = item_source.distractors(dict_conn, lang, candidate, used, rng)
            if len(wrong) == OPTIONS - 1:
                break
            used.add(candidate.word.lower())
            candidate = None
        if candidate is None:
            raise TestError("could not find a suitable test word; is the dictionary imported?")
        options = [candidate.gloss, *wrong]
        rng.shuffle(options)
        prompt = {"word": candidate.word, "reading": candidate.reading, "rank": candidate.rank, "gloss": candidate.gloss,
                  "pos": candidate.pos, "options": options, "correct": options.index(candidate.gloss)}
    item_id = conn.execute(
        text("INSERT INTO assessment_items (assessment_id, seq, item_type, difficulty, prompt_json) VALUES (:a, :seq, :type, :d, :p)"),
        {"a": assessment_id, "seq": seq, "type": item_type, "d": math.log(prompt["rank"]) if prompt.get("rank") else None,
         "p": json.dumps(prompt, ensure_ascii=False)},
    ).lastrowid
    answered = sum(1 for i in items if not i["pseudo"] and i["response"])
    return {"done": False, "item": {"id": item_id, "seq": seq, "word": prompt["word"], "options": prompt["options"],
                                    "answered": answered, "typical_length": TYPICAL}}


# ------------------------------------------------------------------ result


def summarise(answers: list[dict[str, Any]], prior_mu: float, cfg: AppConfig, lang: str) -> dict[str, Any]:
    """The result from a set of answers: your vocabulary as a range, the band it suggests, how well you know each
    frequency band, and each word with how you did."""
    w, guess = posterior(answers, prior_mu)
    table = sizes()
    low, median, high = _quantiles(w, table, (0.05, 0.5, 0.95))
    k = float(np.sum(w * K_GRID[:, None]))
    r50 = solve_r50(median, k)
    band, alt = band_for_size(cfg.baselines, lang, median)
    band_low, alt_low = band_for_size(cfg.baselines, lang, low)
    band_high, alt_high = band_for_size(cfg.baselines, lang, high)
    real = [a for a in answers if not a["pseudo"]]
    _, shown, claimed = guess_rate(answers)
    slow = slow_after(answers)
    curve = []
    for lo, hi in BANDS:
        ranks = np.linspace(lo, hi, 40)  # every word of the band counts the same
        known = _p_known(ranks).mean(axis=0)  # (k, r50)
        estimate = float(np.sum(w * known))
        k_low, k_high = _quantiles(w, known, (0.05, 0.95))
        asked = [a for a in real if lo <= a["rank"] <= hi]
        curve.append({"from": lo, "to": hi, "known": round(estimate, 3), "low": round(k_low, 3), "high": round(k_high, 3),
                      "asked": len(asked), "right": sum(1 for a in asked if a["category"] == "right")})
    words = []
    for a in sorted(real, key=lambda a: a["rank"]):
        prompt = a["item"]["prompt"]
        outcome = {"right": "knew" if not a.get("ms") or a["ms"] <= slow else "worked out", "wrong": "missed", "skip": "didn't know"}[a["category"]]
        words.append({"word": prompt["word"], "rank": a["rank"], "meaning": prompt.get("gloss"), "outcome": outcome})
    return {
        "version": VERSION,
        "vocabulary": int(round(median, -1)),
        "low": int(round(low, -1)),
        "high": int(round(high, -1)),
        "band": band, "band_low": band_low, "band_high": band_high,
        "jlpt": alt, "jlpt_low": alt_low, "jlpt_high": alt_high,
        "r50": round(r50, 1),
        "k": round(k, 2),
        "words_answered": len(real),
        "pseudo_shown": shown,
        "pseudo_claimed": claimed,
        "guess_rate": round(guess, 3),
        "false_alarm_rate": round(guess, 3),  # the name older screens read
        "curve": curve,
        "words": words,
        "_w": w,
    }


def _finalize(conn: Connection, cfg: AppConfig, assessment: dict[str, Any], items: list[dict[str, Any]]) -> dict[str, Any]:
    lang, meta = assessment["lang"], assessment["meta"]
    answers = _answers(items)
    result = summarise(answers, meta["prior_mu"], cfg, lang)
    w = result.pop("_w")
    profile = apply_measurement(conn, cfg, lang, r50=result["r50"], k=result["k"], size=result["vocabulary"])
    result["profile_version"] = profile.get("version")
    _save(conn, assessment["id"], lang, meta, result, w)
    _mark_words(conn, lang, answers, slow_after(answers))
    return {"done": True, "result": result}


def _save(conn: Connection, assessment_id: int, lang: str, meta: dict[str, Any], result: dict[str, Any], w: np.ndarray) -> None:
    log_r50 = GRID[None, :]
    mu = float(np.sum(w * log_r50))
    sd = float(math.sqrt(np.sum(w * (log_r50 - mu) ** 2)))
    real = result["words"]
    now = to_iso(utc_now())
    conn.execute(
        text("UPDATE assessments SET status = 'done', theta = :t, theta_se = :se, raw_score = :raw, result_json = :r, "
             "finished_at = :now WHERE id = :id"),
        {"t": mu, "se": sd, "raw": sum(1 for x in real if x["outcome"] in ("knew", "worked out")) / max(1, len(real)),
         "r": json.dumps({**meta, **result}, ensure_ascii=False), "now": now, "id": assessment_id},
    )
    conn.execute(
        text(
            "INSERT INTO skill_estimates (language_code, skill, theta, theta_se, band, band_low, band_high, last_tested_at, "
            "updated_at) VALUES (:l, 'vocabulary', :t, :se, :b, :bl, :bh, :now, :now) ON CONFLICT(language_code, skill) DO "
            "UPDATE SET theta = excluded.theta, theta_se = excluded.theta_se, band = excluded.band, band_low = "
            "excluded.band_low, band_high = excluded.band_high, last_tested_at = excluded.last_tested_at, updated_at = "
            "excluded.updated_at"
        ),
        {"l": lang, "t": mu, "se": sd, "b": result["band"], "bl": result["band_low"], "bh": result["band_high"], "now": now},
    )


def _mark_words(conn: Connection, lang: str, answers: list[dict[str, Any]], slow: float) -> None:
    """Words recognised at once become known; ones worked out slowly, familiar (never lowering a word you already
    have as known); the rest are noted as met, so the app can bring them back in content."""
    now = to_iso(utc_now())
    for answer in answers:
        if answer["pseudo"]:
            continue
        prompt = answer["item"]["prompt"]
        lexeme_id = vocab.ensure_lexeme(conn, lang, prompt["word"], prompt.get("reading", ""), rank=prompt["rank"])
        current = conn.execute(text("SELECT status FROM user_words WHERE lexeme_id = :id"), {"id": lexeme_id}).scalar()
        if answer["category"] == "right":
            status = "known" if not answer.get("ms") or answer["ms"] <= slow else "familiar"
            if current not in ("known", "ignored") and (status == "known" or current in (None, "seen", "learning")):
                vocab.set_status(conn, lang, prompt["word"], prompt.get("reading", ""), status, rank=prompt["rank"],
                                 event="test_known")
            continue
        conn.execute(
            text("INSERT OR IGNORE INTO user_words (lexeme_id, status, p_known, first_seen_at, last_seen_at) VALUES (:id, 'seen', 0.1, :now, :now)"),
            {"id": lexeme_id, "now": now},
        )
        conn.execute(text("INSERT INTO word_events (lexeme_id, event, value) VALUES (:id, 'test_unknown', :c)"),
                     {"id": lexeme_id, "c": answer["category"]})


# ------------------------------------------------------------------ an older test, scored again


def rescore(conn: Connection, dict_conn: Connection, cfg: AppConfig, assessment_id: int, *, apply: bool = False) -> dict[str, Any]:
    """Score a finished test again with this version's model, leaving out the words it would no longer ask (cognates,
    compounds, names …): for a result from before version 2. With `apply`, the new result replaces the old one in your
    profile (your words' statuses are left as they are)."""
    assessment, items = _load(conn, assessment_id)
    if assessment["status"] != "done":
        raise TestError("only a finished test can be scored again")
    lang, meta = assessment["lang"], assessment["meta"]
    kept, left_out = [], []
    for answer in _answers(items):
        if answer["pseudo"]:
            kept.append(answer)
            continue
        candidate = item_source.eligible(dict_conn, lang, answer["rank"])
        if candidate is None or candidate.word.lower() != answer["item"]["prompt"]["word"].lower():
            left_out.append({"word": answer["item"]["prompt"]["word"], "rank": answer["rank"],
                             "why": item_source.why_not(lang, answer["rank"]) or "not a test word now"})
        else:
            answer["item"]["prompt"]["gloss"] = candidate.gloss
            kept.append(answer)
    prior_mu = math.log(min(PRIOR_RANGE[1], max(PRIOR_RANGE[0], math.exp(meta.get("prior_mu", math.log(800))))))
    result = summarise(kept, prior_mu, cfg, lang)
    w = result.pop("_w")
    result["left_out"] = left_out
    result["rescored_from"] = meta.get("version", 1)
    before = {k: meta.get(k) for k in ("vocabulary", "low", "high", "band")}
    if apply:
        if len([a for a in kept if not a["pseudo"]]) < MIN_TO_SAVE:
            raise TestError(f"fewer than {MIN_TO_SAVE} of its words are still test words: take the new test instead")
        profile = apply_measurement(conn, cfg, lang, r50=result["r50"], k=result["k"], size=result["vocabulary"], reason="rescored")
        result["profile_version"] = profile.get("version")
        old = {k: v for k, v in meta.items() if k in ("prior_mu", "seed")}
        _save(conn, assessment_id, lang, {**old, "before_rescoring": before}, result, w)
    return {"assessment_id": assessment_id, "language": lang, "before": before, "after": result, "applied": apply}
