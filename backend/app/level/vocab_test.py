"""The Level Lab test, version 3 (docs/LEVEL_LAB.md, ARCHITECTURE §6.12). It runs only on the computer.

Three kinds of question, in stages (app/level/model.py has the plan and the model):

  1. multiple choice   pick the word's meaning from four or say "I don't know"; made-up words measure guessing and
                       answer time separates recognised words from worked-out ones;
  2. typed meaning     type what the word means; marked by the dictionary, or else by the AI;
  3. translation       translate a sentence written around two test words; the AI judges each word.

Then more multiple-choice words until the result is precise enough, or 100 questions. The words come from the
frequency list (app/level/items.py) with no cognates, transparent compounds or names, so a word's difficulty really is
its rank. The test needs a working AI that passed the marking check (app/level/ai_check.py); its measured error rate is
part of the model. The result is a range with the band it suggests, never a single exact number.
"""

from __future__ import annotations

import json
import math
import random
import threading
from typing import Any

import numpy as np
from sqlalchemy import Connection, text

from app.ai.gateway import AIUnavailable, Gateway
from app.config import AppConfig
from app.engine.profile import apply_measurement, band_for_size, get_profile
from app.engine.vocab_model import solve_r50
from app.languages.registry import get as language_spec
from app.level import ai_check, grading
from app.level import items as item_source
from app.level import model as m
from app.services import vocab
from app.timeutil import to_iso, utc_now

# the model's names, as older code and tests know them
GRID, K_GRID, PRIOR_RANGE, CANDIDATES, BANDS, OPTIONS = m.GRID, m.K_GRID, m.PRIOR_RANGE, m.CANDIDATES, m.BANDS, m.OPTIONS
sizes, posterior, information, guess_rate, slow_after, _quantiles = (
    m.sizes, m.posterior, m.information, m.guess_rate, m.slow_after, m.quantiles)

VERSION = 3
PLAN = m.PLAN
MIN_TO_SAVE = 12  # answers before a test ended early is kept
KINDS = {"meaning_choice": "choice", "pseudo_word": "choice", "meaning_typed": "typed", "sentence_translation": "sentence"}
STAGE_NAMES = {"choice": "Pick the meaning", "typed": "Type the meaning", "sentence": "Translate the sentence"}


class TestError(ValueError):
    pass


class Locked(TestError):
    """The Level Lab needs a working AI that passed its marking check."""


class MarkingFailed(Exception):
    """The AI couldn't mark the answer just now: nothing was saved, the learner can send it again."""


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
            m.sizes()
            item_source.warm(lang)
        except Exception:  # noqa: BLE001 - warming is only a head start; the test loads what it needs anyway
            with _WARM_LOCK:
                _WARMING.discard(lang)

    threading.Thread(target=run, name=f"vocab-test-warm-{lang}", daemon=True).start()


def band_table(cfg: AppConfig, lang: str) -> list[tuple[float, str]]:
    spec = language_spec(lang)
    return m.band_table(cfg.baselines, spec.level_alt if spec else None)


# ------------------------------------------------------------------ state


def _load(conn: Connection, assessment_id: int) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    row = conn.execute(
        text("SELECT id, language_code, status, result_json, method FROM assessments WHERE id = :id"), {"id": assessment_id}
    ).first()
    if not row or row[4] != "vocab_adaptive":
        raise TestError("no such Level Lab test")
    assessment = {"id": row[0], "lang": row[1], "status": row[2], "meta": json.loads(row[3])}
    rows = conn.execute(
        text("SELECT id, seq, item_type, prompt_json, response, score, response_ms FROM assessment_items "
             "WHERE assessment_id = :id ORDER BY seq"),
        {"id": assessment_id},
    ).all()
    items = [
        {"id": r[0], "seq": r[1], "type": r[2], "kind": KINDS.get(r[2], "choice"), "pseudo": r[2] == "pseudo_word",
         "prompt": json.loads(r[3]), "response": json.loads(r[4]) if r[4] else None, "score": r[5], "ms": r[6]}
        for r in rows
    ]
    return assessment, items


def _answers(items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Every answer as {pseudo, kind, rank, category, by, ms, item}: one per word, so a translated sentence gives one
    for each of its test words. Tests from before version 2 (a yes/no, then a meaning for each yes) map onto the
    same categories: yes and the right meaning → right; yes and a wrong one → wrong; no, or "not sure" → don't know."""
    out = []
    for item in items:
        response = item["response"] or {}
        kind = item.get("kind") or "choice"
        if kind == "sentence":
            for target in item["prompt"].get("targets", []):
                verdict = (response.get("verdicts") or {}).get(target["word"])
                if verdict in m.OBSERVED:
                    out.append({"pseudo": False, "kind": "sentence", "rank": target["rank"], "category": verdict, "by": "ai",
                                "ms": None, "item": item, "target": target})
            continue
        category = response.get("category")
        if category in ("yes_right", "yes_wrong", "no"):  # version 1
            category = {"yes_right": "right", "no": "skip"}.get(category) or ("wrong" if response.get("choice") is not None else "skip")
        if category not in m.OBSERVED:
            continue
        out.append({"pseudo": item["pseudo"], "kind": kind, "rank": item["prompt"].get("rank"), "category": category,
                    "by": response.get("by"), "ms": response.get("ms"), "item": item})
    return out


def _state(assessment: dict[str, Any], items: list[dict[str, Any]]) -> m.State:
    meta = assessment["meta"]
    asked = [{"kind": i["kind"], "pseudo": i["pseudo"]} for i in items]
    asked += [{"kind": "sentence", "pseudo": False}] * int(meta.get("sentences_skipped", 0))  # ones the AI couldn't write
    return m.State(prior_mu=meta["prior_mu"], seed=meta["seed"], error=meta.get("marker_error", m.MARKER_ERROR),
                   asked=asked, answers=_answers(items))


# ------------------------------------------------------------------ flow


def _prior_mu(conn: Connection, lang: str) -> float:
    profile = get_profile(conn, lang)
    r50 = profile["r50"] if profile and profile.get("r50") else 800.0
    return math.log(min(PRIOR_RANGE[1], max(PRIOR_RANGE[0], r50)))


def start(conn: Connection, dict_conn: Connection, cfg: AppConfig, ai: Gateway, lang: str) -> dict[str, Any]:
    has_dictionary = dict_conn.execute(
        text("SELECT 1 FROM dictionaries WHERE language_code = :l AND enabled = 1"), {"l": lang}
    ).first()
    if not has_dictionary:
        raise TestError("The Level Lab test needs a dictionary for this language. Run `lingo dict import` first.")
    lock = ai_check.state(ai, conn, lang)
    if not lock["ready"]:
        raise Locked(lock["reason"])
    meta = {
        "version": VERSION, "prior_mu": _prior_mu(conn, lang), "seed": random.randrange(1 << 30),
        "marker": lock["marker"], "marker_error": round(ai_check.marker_error(lock["check"]), 4), "sentences_skipped": 0,
    }
    assessment_id = conn.execute(
        text("INSERT INTO assessments (language_code, skill, method, result_json) VALUES (:l, 'vocabulary', 'vocab_adaptive', :meta)"),
        {"l": lang, "meta": json.dumps(meta)},
    ).lastrowid
    assessment = {"id": assessment_id, "lang": lang, "status": "in_progress", "meta": meta}
    return {"assessment_id": assessment_id, **_step(conn, dict_conn, cfg, ai, assessment, [])}


def answer(conn: Connection, dict_conn: Connection, cfg: AppConfig, ai: Gateway, assessment_id: int, item_id: int, *,
           choice: int | None = None, typed: str | None = None, ms: int | None = None) -> dict[str, Any]:
    """One answer: for multiple choice the meaning chosen (an index) or None for "I don't know"; for a typed meaning
    or a translation the text, or None / empty for "I don't know".

    Every AI call (marking this answer, writing the next sentence) comes before anything is written: the AI's own
    log is written on another connection, which would otherwise wait for this request's write lock."""
    assessment, items = _load(conn, assessment_id)
    if assessment["status"] != "in_progress":
        raise TestError("this test is already finished")
    if assessment["meta"].get("version") != VERSION:
        raise TestError("this test was started by an older version of the app: start a new one")
    item = next((i for i in items if i["id"] == item_id), None)
    if not item:
        raise TestError("no such question in this test")
    if item["response"]:
        raise TestError("this question was already answered")
    ms = int(ms) if ms and 150 <= ms <= 600_000 else None  # a tap faster than that, or after a long pause, isn't timed
    lang, prompt = assessment["lang"], item["prompt"]
    if item["kind"] == "choice":
        options = prompt.get("options") or []
        if choice is not None and not 0 <= choice < len(options):
            raise TestError("no such option")
        category = "skip" if choice is None else "right" if choice == prompt.get("correct") else "wrong"
        response: dict[str, Any] = {"choice": choice, "category": category, "ms": ms if ms and ms <= 120_000 else None}
        score = 1.0 if category == "right" else 0.0
    elif item["kind"] == "typed":
        try:
            marked = grading.grade_typed(ai, lang, prompt["word"], prompt.get("reading", ""), prompt.get("meanings") or [],
                                         typed)
        except (AIUnavailable, grading.GradingError) as exc:
            raise MarkingFailed(f"The AI couldn't mark that answer just now ({exc}). Send it again.") from exc
        category = marked["verdict"]
        response = {"text": (typed or "").strip()[:200], "category": category, "by": marked["by"],
                    "reason": marked.get("reason", ""), "ms": ms}
        score = {"right": 1.0, "partial": 0.5}.get(category, 0.0)
    else:
        words = [t["word"] for t in prompt.get("targets", [])]
        try:
            verdicts = grading.grade_sentence(ai, lang, prompt["sentence"], prompt.get("translation", ""), words, typed)
        except (AIUnavailable, grading.GradingError) as exc:
            raise MarkingFailed(f"The AI couldn't mark that translation just now ({exc}). Send it again.") from exc
        response = {"text": (typed or "").strip()[:600], "verdicts": verdicts, "ms": ms}
        score = sum(v == "right" for v in verdicts.values()) / max(1, len(verdicts))
    item["response"], item["score"], item["ms"] = response, score, ms
    state = _state(assessment, items)
    w, _guess = m.posterior(state.answers, state.prior_mu, state.error)

    def save_answer() -> None:
        conn.execute(
            text("UPDATE assessment_items SET response = :r, score = :s, response_ms = :ms, theta_after = :t WHERE id = :id"),
            {"r": json.dumps(response, ensure_ascii=False), "s": score, "ms": ms, "t": float(np.sum(w * GRID[None, :])),
             "id": item_id},
        )

    return _step(conn, dict_conn, cfg, ai, assessment, items, save_answer)


def finish(conn: Connection, cfg: AppConfig, assessment_id: int) -> dict[str, Any]:
    """End the test now. With fewer than MIN_TO_SAVE answers nothing is kept; otherwise the result is kept, marked
    as less precise than a test taken to the end."""
    assessment, items = _load(conn, assessment_id)
    if assessment["status"] != "in_progress":
        raise TestError("this test is already finished")
    real = [a for a in _answers(items) if not a["pseudo"]]
    if len(real) < MIN_TO_SAVE:
        conn.execute(
            text("UPDATE assessments SET status = 'abandoned', finished_at = :t WHERE id = :id"),
            {"t": to_iso(utc_now()), "id": assessment_id},
        )
        return {"done": True, "abandoned": True, "reason": f"Fewer than {MIN_TO_SAVE} answers, so nothing was saved."}
    return _finalize(conn, cfg, assessment, items, stop="early")


def _step(conn: Connection, dict_conn: Connection, cfg: AppConfig, ai: Gateway, assessment: dict[str, Any],
          items: list[dict[str, Any]], save_answer: Any = None) -> dict[str, Any]:
    """Decide what comes next and prepare it (AI calls included), then write: the answer, and the next question or
    the result."""
    stop, why = m.should_stop(_state(assessment, items), PLAN, band_table(cfg, assessment["lang"]))
    prepared = None if stop else _prepare(dict_conn, ai, assessment, items)
    if prepared is None and not stop:
        stop, why = True, "done"
    if save_answer:
        save_answer()
    meta = assessment["meta"]
    if meta.get("_changed"):
        meta.pop("_changed")
        conn.execute(text("UPDATE assessments SET result_json = :m WHERE id = :id"), {"m": json.dumps(meta), "id": assessment["id"]})
    if stop:
        return _finalize(conn, cfg, assessment, items, stop=why)
    item_type, prompt, state = prepared
    seq = len(items) + 1
    rank = prompt.get("rank") or min((t["rank"] for t in prompt.get("targets", [])), default=None)
    item_id = conn.execute(
        text("INSERT INTO assessment_items (assessment_id, seq, item_type, difficulty, prompt_json) VALUES (:a, :seq, :type, :d, :p)"),
        {"a": assessment["id"], "seq": seq, "type": item_type, "d": math.log(rank) if rank else None,
         "p": json.dumps(prompt, ensure_ascii=False)},
    ).lastrowid
    return {"done": False, "item": _public(item_id, seq, KINDS[item_type], prompt, state)}


def _candidate(dict_conn: Connection, lang: str, rank: int, used: set[str], rng: random.Random, *, with_options: bool):
    """A test word near this rank (with three wrong meanings for multiple choice), or None."""
    for _ in range(4):
        candidate = item_source.candidate_near(dict_conn, lang, int(min(max(rank, 20), 30_000)), used)
        if candidate is None:
            return None, []
        if not with_options:
            return candidate, []
        wrong = item_source.distractors(dict_conn, lang, candidate, used, rng)
        if len(wrong) == OPTIONS - 1:
            return candidate, wrong
        used.add(candidate.word.lower())
    return None, []


def _prepare(dict_conn: Connection, ai: Gateway, assessment: dict[str, Any],
             items: list[dict[str, Any]]) -> tuple[str, dict[str, Any], m.State] | None:
    """The next question (item type, prompt) without writing anything; None when the plan has nothing more to ask.
    A sentence the AI can't write in a few tries is counted as asked (meta 'sentences_skipped'), and the test goes on."""
    lang, meta = assessment["lang"], assessment["meta"]
    while True:
        state = _state(assessment, items)
        question = m.next_question(state, PLAN)
        if question is None:
            return None
        seq = len(items) + 1
        rng = random.Random(meta["seed"] + seq * 7919 + 104_729 * int(meta.get("sentences_skipped", 0)))
        used = {w.lower() for i in items for w in ([i["prompt"]["word"]] if "word" in i["prompt"] else
                                                     [t["word"] for t in i["prompt"].get("targets", [])])}
        kind = question["kind"]
        if question["pseudo"]:
            fake = item_source.pseudo_word(dict_conn, lang, rng)
            options = item_source.pseudo_options(dict_conn, lang, fake, used, rng) if fake else []
            if fake and len(options) == OPTIONS:
                return "pseudo_word", {"word": fake, "rank": None, "pseudo": True, "options": options, "correct": -1}, state
            question = {**question, "pseudo": False, "ranks": [int(math.exp(state.prior_mu))]}
        if kind == "choice":
            candidate, wrong = _candidate(dict_conn, lang, question["ranks"][0], used, rng, with_options=True)
            if candidate is None:
                raise TestError("could not find a suitable test word; is the dictionary imported?")
            options = [candidate.gloss, *wrong]
            rng.shuffle(options)
            return "meaning_choice", {"word": candidate.word, "reading": candidate.reading, "rank": candidate.rank,
                                      "gloss": candidate.gloss, "pos": candidate.pos, "options": options,
                                      "correct": options.index(candidate.gloss)}, state
        if kind == "typed":
            candidate, _ = _candidate(dict_conn, lang, question["ranks"][0], used, rng, with_options=False)
            if candidate is None:
                raise TestError("could not find a suitable test word; is the dictionary imported?")
            meanings = list(dict.fromkeys([*item_source.meanings(dict_conn, lang, candidate.word, candidate.reading),
                                           *[p.strip() for p in candidate.gloss.replace(";", ",").split(",")]]))
            return "meaning_typed", {"word": candidate.word, "reading": candidate.reading, "rank": candidate.rank,
                                     "gloss": candidate.gloss, "pos": candidate.pos, "meanings": meanings}, state
        targets: list[grading.Target] = []
        for rank in question["ranks"]:
            candidate, _ = _candidate(dict_conn, lang, rank, used, rng, with_options=False)
            if candidate is not None:
                used.add(candidate.word.lower())
                targets.append(grading.Target(candidate.word, candidate.reading, candidate.rank, candidate.gloss))
        try:
            made = grading.make_sentence(ai, lang, targets, rng) if len(targets) == len(question["ranks"]) else None
        except AIUnavailable as exc:
            raise MarkingFailed(f"The AI couldn't write the next sentence just now ({exc}). Send your answer again.") from exc
        if made is not None:
            return "sentence_translation", {**made, "targets": [{"word": t.word, "reading": t.reading, "rank": t.rank,
                                                                  "gloss": t.gloss} for t in targets]}, state
        meta["sentences_skipped"] = int(meta.get("sentences_skipped", 0)) + 1  # counted as asked: go on
        meta["_changed"] = True


def _public(item_id: int, seq: int, kind: str, prompt: dict[str, Any], state: m.State) -> dict[str, Any]:
    """What the page shows: never the right answer, the meanings or the reference translation."""
    counts = state.counts()
    stage_number = next((n for n, (k, _) in enumerate(PLAN.stages, 1) if counts.get(k, 0) < PLAN.stages[n - 1][1]), None)
    out: dict[str, Any] = {
        "id": item_id, "seq": seq, "kind": kind, "answered": state.real(), "max": PLAN.max_items,
        "stage": {"number": stage_number, "of": len(PLAN.stages), "name": STAGE_NAMES[kind], "extra": stage_number is None},
    }
    if kind == "sentence":
        out["sentence"] = prompt["sentence"]
    else:
        out["word"] = prompt["word"]
        if prompt.get("reading") and prompt["reading"] != prompt["word"]:
            out["reading"] = prompt["reading"]
    if kind == "choice":
        out["options"] = prompt["options"]
    if state.real() >= 10:
        w, _ = m.posterior(state.answers, state.prior_mu, state.error)
        low, high = m.quantiles(w, m.sizes(), (0.05, 0.95))
        out["precision"] = {"ratio": round(high / max(low, 1.0), 2), "target": PLAN.target_ratio}
    return out


# ------------------------------------------------------------------ result

OUTCOMES = {
    "typed": {"right": "knew", "partial": "partly", "wrong": "missed", "skip": "didn't know"},
    "sentence": {"right": "understood", "wrong": "missed", "skip": "didn't know"},
}


def summarise(answers: list[dict[str, Any]], prior_mu: float, cfg: AppConfig, lang: str, error: float = m.MARKER_ERROR,
              stop: str | None = None) -> dict[str, Any]:
    """The result from a set of answers: your vocabulary as a range, the band it suggests and how sure that is, how
    well you know each frequency band, and each word with how you did."""
    w, guess = m.posterior(answers, prior_mu, error)
    table = m.sizes()
    low, median, high = m.quantiles(w, table, (0.05, 0.5, 0.95))
    k = float(np.sum(w * K_GRID[:, None]))
    r50 = solve_r50(median, k)
    band, alt = band_for_size(cfg.baselines, lang, median)
    band_low, alt_low = band_for_size(cfg.baselines, lang, low)
    band_high, alt_high = band_for_size(cfg.baselines, lang, high)
    spread = m.band_spread(w, band_table(cfg, lang))
    real = [a for a in answers if not a["pseudo"]]
    _, shown, claimed = m.guess_rate(answers)
    slow = m.slow_after(answers)
    curve = []
    for lo, hi in BANDS:
        ranks = np.linspace(lo, hi, 40)  # every word of the band counts the same
        known = m.p_known(ranks).mean(axis=0)  # (k, r50)
        estimate = float(np.sum(w * known))
        k_low, k_high = m.quantiles(w, known, (0.05, 0.95))
        asked = [a for a in real if lo <= a["rank"] <= hi]
        curve.append({"from": lo, "to": hi, "known": round(estimate, 3), "low": round(k_low, 3), "high": round(k_high, 3),
                      "asked": len(asked), "right": sum(1 for a in asked if a["category"] == "right")})
    words, kinds = [], {}
    for a in sorted(real, key=lambda a: a["rank"]):
        kind = a.get("kind") or "choice"
        prompt = a.get("target") or a["item"]["prompt"]
        if kind == "choice":
            outcome = {"right": "knew" if not a.get("ms") or a["ms"] <= slow else "worked out", "wrong": "missed",
                       "skip": "didn't know"}[a["category"]]
        else:
            outcome = OUTCOMES[kind].get(a["category"], "missed")
        entry = {"word": prompt["word"], "rank": a["rank"], "meaning": prompt.get("gloss"), "outcome": outcome, "kind": kind}
        response = a["item"].get("response") or {}
        if kind in ("typed", "sentence") and response.get("text"):
            entry["answer"] = response["text"]
        if kind == "sentence":
            entry["sentence"] = a["item"]["prompt"].get("sentence")
        words.append(entry)
        tally = kinds.setdefault(kind, {"asked": 0, "right": 0})
        tally["asked"] += 1
        tally["right"] += a["category"] == "right"
    sentence_words = kinds.get("sentence", {"asked": 0, "right": 0})
    return {
        "version": VERSION,
        "vocabulary": int(round(median, -1)),
        "low": int(round(low, -1)),
        "high": int(round(high, -1)),
        "band": band, "band_low": band_low, "band_high": band_high,
        "jlpt": alt, "jlpt_low": alt_low, "jlpt_high": alt_high,
        "band_probability": spread["p"],
        "r50": round(r50, 1),
        "k": round(k, 2),
        "precision": {"ratio": round(high / max(low, 1.0), 2), "target": PLAN.target_ratio, "stop": stop,
                      "precise": stop == "precise"},
        "by_kind": kinds,
        "in_context": round(sentence_words["right"] / sentence_words["asked"], 3) if sentence_words["asked"] else None,
        "marker_error": round(error, 3),
        "words_answered": len(real),
        "pseudo_shown": shown,
        "pseudo_claimed": claimed,
        "guess_rate": round(guess, 3),
        "false_alarm_rate": round(guess, 3),  # the name older screens read
        "curve": curve,
        "words": words,
        "_w": w,
    }


def _finalize(conn: Connection, cfg: AppConfig, assessment: dict[str, Any], items: list[dict[str, Any]], *,
              stop: str) -> dict[str, Any]:
    lang, meta = assessment["lang"], assessment["meta"]
    answers = _answers(items)
    result = summarise(answers, meta["prior_mu"], cfg, lang, meta.get("marker_error", m.MARKER_ERROR), stop)
    result["marker"] = meta.get("marker")
    w = result.pop("_w")
    profile = apply_measurement(conn, cfg, lang, r50=result["r50"], k=result["k"], size=result["vocabulary"],
                                **({"reason": "test ended early"} if stop == "early" else {}))
    result["profile_version"] = profile.get("version")
    _save(conn, assessment["id"], lang, meta, result, w)
    _mark_words(conn, lang, answers, m.slow_after(answers))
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
        {"t": mu, "se": sd, "raw": sum(1 for x in real if x["outcome"] in ("knew", "worked out", "understood")) / max(1, len(real)),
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
    """Words recognised at once, or whose meaning you typed, become known; ones worked out slowly, partly right or
    understood in a sentence, familiar (never lowering a word you already have as known); the rest are noted as met,
    so the app can bring them back in content."""
    now = to_iso(utc_now())
    for answer in answers:
        if answer["pseudo"]:
            continue
        prompt = answer.get("target") or answer["item"]["prompt"]
        kind = answer.get("kind") or "choice"
        lexeme_id = vocab.ensure_lexeme(conn, lang, prompt["word"], prompt.get("reading", ""), rank=prompt["rank"])
        current = conn.execute(text("SELECT status FROM user_words WHERE lexeme_id = :id"), {"id": lexeme_id}).scalar()
        if answer["category"] in ("right", "partial"):
            if kind == "choice":
                status = "known" if not answer.get("ms") or answer["ms"] <= slow else "familiar"
            elif kind == "typed":
                status = "known" if answer["category"] == "right" else "familiar"
            else:
                status = "familiar"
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
    """Score a finished version 1 or 2 test again with this model, leaving out the words it would no longer ask
    (cognates, compounds, names …). With `apply`, the new result replaces the old one in your profile (your words'
    statuses are left as they are)."""
    assessment, items = _load(conn, assessment_id)
    if assessment["status"] != "done":
        raise TestError("only a finished test can be scored again")
    lang, meta = assessment["lang"], assessment["meta"]
    if meta.get("version") == VERSION:
        raise TestError("this test was taken with the current version: there is nothing to score again")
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
