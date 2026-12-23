"""The live User_Proficiency_Profile (proficiency_profiles): the app's best guess of your level in a language.

It starts from the level you chose when you added the language (or a passed exam, or only your hours), and moves with
the time you put in and with the content you're comfortable with (app/engine/evidence.py). You can't set it by hand
later: it follows what you do. Always a range with a confidence value, never one exact number (level_guess)."""

from __future__ import annotations

import json
from typing import Any

from sqlalchemy import Connection, text

from app.engine import exams
from app.config import AppConfig
from app.engine.evidence import blend_with_start, content_evidence
from app.engine.vocab_model import DEFAULT_K, solve_r50
from app.services.estimate import hours_estimate
from app.timeutil import to_iso, utc_now

# older versions had a vocabulary test: a finished one still counts, as a dated starting point like an exam
PAST_TEST_CONFIDENCE = 0.45


def band_for_size(baselines: dict[str, Any], lang: str, size: float) -> tuple[str | None, str | None]:
    """Approximate CEFR band (and JLPT for Japanese) for a receptive vocabulary size."""
    bands = baselines.get("vocab_bands") or {}

    def pick(table: list[list[Any]]) -> str | None:
        label = None
        for threshold, name in table or []:
            if size >= threshold:
                label = name
        return label

    from app.languages.registry import get

    spec = get(lang)
    alt = spec.level_alt if spec else None
    return pick(bands.get("cefr")), pick(bands.get(alt)) if alt else None


def total_seconds(conn: Connection, lang: str) -> int:
    return int(
        conn.execute(
            text("SELECT COALESCE(SUM(active_seconds), 0) FROM activity_sessions WHERE language_code = :l"), {"l": lang}
        ).scalar_one()
    )


def get_profile(conn: Connection, lang: str) -> dict[str, Any] | None:
    row = conn.execute(
        text(
            "SELECT language_code, version, vocab_r50, vocab_k, est_vocab_size, est_level, est_level_alt, "
            "level_confidence, read_cov_min, read_cov_max, listen_cov_min, listen_cov_max, updated_at "
            "FROM proficiency_profiles WHERE language_code = :l"
        ),
        {"l": lang},
    ).first()
    if not row:
        return None
    keys = (
        "language", "version", "r50", "k", "vocab_size", "level", "level_alt", "confidence",
        "read_cov_min", "read_cov_max", "listen_cov_min", "listen_cov_max", "updated_at",
    )
    return dict(zip(keys, row))


# The level you chose when you added the language, as a receptive vocabulary: the middle of the usual range for that
# level. It's chosen once; from there the estimate follows your time and your content.
SELF_LEVEL_WORDS = {
    "A0": 100, "A1": 600, "A2": 1500, "B1": 2700, "B2": 4700, "C1": 8000, "C2": 12000,
    "N5": 1000, "N4": 2200, "N3": 4500, "N2": 7500, "N1": 11000,
}


def self_level(conn: Connection, lang: str) -> str | None:
    from app.db import settings_store

    value = settings_store.get(conn, f"self_level.{lang}")
    return value if value in SELF_LEVEL_WORDS else None


def exam_result(conn: Connection, lang: str) -> dict[str, Any] | None:
    from app.db import settings_store

    value = settings_store.get(conn, f"exam.{lang}")
    return value if isinstance(value, dict) and value.get("level") in SELF_LEVEL_WORDS else None


def past_test(conn: Connection, lang: str) -> dict[str, Any] | None:
    """The vocabulary a finished test of an older version found, with its date."""
    row = conn.execute(
        text(
            "SELECT CAST(json_extract(result_json, '$.vocabulary') AS REAL), finished_at FROM assessments WHERE "
            "language_code = :l AND skill = 'vocabulary' AND status = 'done' AND finished_at IS NOT NULL "
            "AND json_extract(result_json, '$.vocabulary') > 0 ORDER BY finished_at DESC, id DESC LIMIT 1"
        ),
        {"l": lang},
    ).first()
    return {"words": float(row[0]), "at": row[1]} if row else None


def chosen_start(conn: Connection, lang: str) -> dict[str, Any] | None:
    """What your estimate starts from: a passed exam or an older test, whichever is later, until it's old; else the
    level you chose. {kind, words, label, since, weight}: `since` is when it was true, `weight` how much an exam or
    test still counts. None if there's none: then only your hours count."""
    dated = []
    exam = exam_result(conn, lang)
    if exam and exams.weight(exam.get("passed_on")) > 0:
        label = f"{exam.get('name') or 'exam'} {exam.get('label') or exam['level']}"
        since = exam.get("passed_on") or _saved_at(conn, f"exam.{lang}")
        dated.append({"kind": "exam", "words": float(SELF_LEVEL_WORDS[exam["level"]]), "label": label, "since": since,
                      "weight": exams.weight(exam.get("passed_on"))})
    test = past_test(conn, lang)
    if test and exams.weight(test["at"]) > 0:
        dated.append({"kind": "test", "words": test["words"], "label": "an earlier vocabulary test", "since": test["at"],
                      "weight": exams.weight(test["at"])})
    if dated:
        return max(dated, key=lambda d: d["since"] or "")
    chosen = self_level(conn, lang)
    if not chosen:
        return None
    return {"kind": "level", "words": float(SELF_LEVEL_WORDS[chosen]), "label": chosen,
            "since": _saved_at(conn, f"self_level.{lang}"), "weight": 0.0}


def _saved_at(conn: Connection, key: str) -> str | None:
    return conn.execute(text("SELECT updated_at FROM app_settings WHERE key = :k"), {"k": key}).scalar()


def seconds_since(conn: Connection, lang: str, since: str | None) -> int:
    """Time in the language since then (hours from before Lingo OS don't count: the start already holds them)."""
    if not since:
        return 0
    return int(
        conn.execute(
            text("SELECT COALESCE(SUM(active_seconds), 0) FROM activity_sessions WHERE language_code = :l "
                 "AND is_baseline = 0 AND started_at >= :s"),
            {"l": lang, "s": since},
        ).scalar_one()
    )


def starting_estimate(conn: Connection, cfg: AppConfig, lang: str) -> dict[str, Any]:
    """The roadmap estimate from your hours, moved up to the level you started from when that is further."""
    start = chosen_start(conn, lang)
    return hours_estimate(
        lang,
        total_seconds(conn, lang) / 3600,
        cfg.baselines,
        start_words=start["words"] if start else None,
        start_label=start["label"] if start else None,
        hours_since=seconds_since(conn, lang, start["since"]) / 3600 if start else 0.0,
    )


def sync_baselines(conn: Connection, cfg: AppConfig, *, only_missing: bool = False) -> None:
    """Create missing profiles; refresh the others from what's there now (after an import, say). `only_missing`: leave
    existing profiles for later (the app refreshes them in the background right after it starts)."""
    for lang in cfg.language_codes:
        if only_missing and get_profile(conn, lang):
            continue
        sync_language(conn, cfg, lang)


def sync_language(conn: Connection, cfg: AppConfig, lang: str) -> bool:
    """Work out the best guess for one language afresh: where you started plus the hours since, blended with the
    content you're comfortable with. True if it changed."""
    profile = get_profile(conn, lang)
    start = chosen_start(conn, lang)
    if start:  # your own word (or a certificate) for where you were outranks what your hours alone would suggest
        since = seconds_since(conn, lang, start["since"]) / 3600
        prior = hours_estimate(lang, 0.0, cfg.baselines, start_words=start["words"], hours_since=since)
        prior_words = max(start["words"], prior.get("words_prior") or 0)
    else:
        estimate = hours_estimate(lang, total_seconds(conn, lang) / 3600, cfg.baselines)
        prior_words = max(100, estimate.get("words_prior") or 100)
    evidence = content_evidence(conn, lang)
    counts = {"items_used": evidence["items_used"], "items_rated": evidence["items_rated"]}
    words, confidence = blend_with_start(prior_words, evidence)
    if start and start["weight"] > 0:
        firm = exams.EXAM_CONFIDENCE if start["kind"] == "exam" else PAST_TEST_CONFIDENCE
        confidence = round(max(confidence, confidence + (firm - confidence) * start["weight"]), 3)
    words = round(words)
    r50 = solve_r50(words, DEFAULT_K)
    level, alt = band_for_size(cfg.baselines, lang, words)
    if profile and abs(profile["vocab_size"] - words) < 5 and abs(profile["confidence"] - confidence) < 0.01:
        if _evidence_counts(conn, lang) != counts:  # the same guess, on more to go on: nothing needs scoring again
            conn.execute(
                text("UPDATE proficiency_profiles SET profile_json = json_set(profile_json, '$.evidence', json(:e)) WHERE language_code = :l"),
                {"e": json.dumps(counts), "l": lang},
            )
        return False
    reason = start["kind"] if start and start["weight"] > 0 else "baseline" if confidence <= 0.2 else "recompute"
    _write(conn, lang, r50=r50, k=DEFAULT_K, size=words, level=level, alt=alt, confidence=confidence, reason=reason,
           evidence=counts)
    return True


def reestimate(conn: Connection, cfg: AppConfig, lang: str) -> bool:
    """sync_language() after something that says how comfortable you are (a rating, say); what's suggested is scored
    again in the background if the guess moved."""
    changed = sync_language(conn, cfg, lang)
    if changed:
        from app.jobs.runner import enqueue

        enqueue(conn, "rescore", {"lang": lang})
    return changed


def words_range(size: float, confidence: float) -> tuple[float, float]:
    """The range the guess stands for: about a third either way at low confidence, a quarter at the most we claim."""
    spread = round(1.6 - 1.2 * (min(0.5, max(0.2, confidence)) - 0.2), 4)
    return size / spread, size * spread


def level_guess(conn: Connection, cfg: AppConfig, lang: str) -> dict[str, Any] | None:
    """The app's best guess of your level, as Settings and Today show it: a range, how sure it is, and what from."""
    profile = get_profile(conn, lang)
    if not profile:
        return None
    size = profile["vocab_size"]
    low, high = words_range(size, profile["confidence"])
    (low_level, low_alt), (high_level, high_alt) = (band_for_size(cfg.baselines, lang, w) for w in (low, high))
    start = chosen_start(conn, lang)
    return {
        "level": profile["level"], "level_low": low_level, "level_high": high_level,
        "alt": profile["level_alt"], "alt_low": low_alt, "alt_high": high_alt,
        "words": round_words(size), "words_low": round_words(low), "words_high": round_words(high),
        "confidence": profile["confidence"], "updated_at": profile["updated_at"],
        "start_kind": start["kind"] if start else "hours", "start_label": start["label"] if start else None,
        "hours_since": round(seconds_since(conn, lang, start["since"]) / 3600, 1) if start else None,
        **_evidence_counts(conn, lang),
    }


def _evidence_counts(conn: Connection, lang: str) -> dict[str, int]:
    """How many items the saved guess rests on (kept with it: a phone has the guess but not every item's words)."""
    raw = conn.execute(text("SELECT profile_json FROM proficiency_profiles WHERE language_code = :l"), {"l": lang}).scalar()
    found = json.loads(raw or "{}").get("evidence") or {}
    return {k: int(found.get(k) or 0) for k in ("items_used", "items_rated")}


def round_words(words: float) -> int:
    """To the nearest 50 (100 above 2,000): a vocabulary is never known to the word."""
    step = 100 if words >= 2000 else 50
    return int(round(words / step)) * step


def _write(
    conn: Connection,
    lang: str,
    *,
    r50: float,
    k: float,
    size: float,
    level: str | None,
    alt: str | None,
    confidence: float,
    reason: str,
    evidence: dict[str, int],
) -> None:
    now = to_iso(utc_now())
    existing = get_profile(conn, lang)
    version = (existing["version"] + 1) if existing else 1
    document = {
        "language": lang,
        "version": version,
        "updated_at": now,
        "level": {"cefr": level, "jlpt": alt, "confidence": confidence, "basis": reason},
        "vocabulary": {"estimated_size": round(size), "model": {"r50": round(r50, 1), "k": k}},
        "evidence": evidence,
    }
    conn.execute(
        text(
            "INSERT INTO proficiency_profiles (language_code, version, vocab_r50, vocab_k, est_vocab_size, est_level, "
            "est_level_alt, level_confidence, profile_json, updated_at) VALUES (:l, :v, :r50, :k, :size, :lvl, :alt, "
            ":conf, :doc, :now) ON CONFLICT(language_code) DO UPDATE SET version = excluded.version, "
            "vocab_r50 = excluded.vocab_r50, vocab_k = excluded.vocab_k, est_vocab_size = excluded.est_vocab_size, "
            "est_level = excluded.est_level, est_level_alt = excluded.est_level_alt, "
            "level_confidence = excluded.level_confidence, profile_json = excluded.profile_json, "
            "updated_at = excluded.updated_at"
        ),
        {
            "l": lang, "v": version, "r50": r50, "k": k, "size": int(round(size)), "lvl": level, "alt": alt,
            "conf": confidence, "doc": json.dumps(document), "now": now,
        },
    )
    conn.execute(
        text(
            "INSERT OR IGNORE INTO profile_snapshots (language_code, profile_version, reason, profile_json) "
            "VALUES (:l, :v, :reason, :doc)"
        ),
        {"l": lang, "v": version, "reason": reason, "doc": json.dumps(document)},
    )
