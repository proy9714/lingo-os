"""How suggestions are ranked: Comprehensible Input Value (docs/RECOMMENDATION.md explains it with examples).

For each item the question is: if you spend your next minutes on it, how much will you learn, how likely are you to
enjoy it, and is it at a level you can follow? A suggestion's score is

    level fit (asymmetric: a bit easy is fine, too hard is not; content_scores.i1_score, calibration.py)
  × confidence (measured items fully; items estimated from their channel or show a little less)
  × taste (channels, sites and shows you engage with, lengths you finish, topics you enjoy: taste.py)
  × exp(Σ weight · part), with the parts:

  learn      learnable new words per minute of your time: words just beyond your vocabulary frontier (not the ones
             you already know, not ones so rare you'll never see them again), counting more when they repeat in the
             item, divided by its minutes (your own reading pace for texts), compared with the other suggestions
  reinforce  words you're learning (or have as familiar) that it brings back, each worth more the more it has faded
             from memory (engine/memory.py): words come back through content, never through flashcards
  speed      a video spoken much faster than the ones you finish is harder than its words alone say
  series     the next episode or volume of something you're following
  recent     news and podcast episodes from the last few weeks
  skipped    a card you scrolled past several times without opening sinks; the evidence fades after a few weeks

The weights start from hand-set values and are then learned from what you do (fit_weights): what each card offered when
you were shown it (kept in your suggestion history, services/history.py) and what it led to (not opened, opened and
left, watched through: outcome()), recent cards counting more (half-life 60 days), with the level fit, your taste and the
place in the list accounted for; a regularised logistic regression pulled toward the hand-set values until there's enough
evidence, refitted at most daily.

Then the list is built place by place (diversify): each place goes to the suggestion with the best score after a
penalty for looking like the ones just placed (same channel, similar topic, same length, same kind), for bringing back
words the list already brings back, for a format or subject past its share of the list (mix_targets) and, within a
screenful, for each item already placed from the same channel or site. The best waiting item of each of the next few channels competes for every place, so a channel far down the list
still reaches the first screen. Exploring places (every 4th to 8th, from the third: as often as new channels tend to
work out for you, taste.py) go to the most promising item the model knows least about (estimated, or a channel or show
you haven't tried), so the model keeps learning what you like. Today's short list also prefers what fits the minutes
left in your daily goal.
"""

from __future__ import annotations

import math
import statistics
from collections import defaultdict
from datetime import timedelta
from functools import lru_cache
from typing import Any

from sqlalchemy import Connection, text

from app.timeutil import from_iso, to_iso, utc_now

WEIGHTS = {"learn": 0.55, "reinforce": 0.5, "speed": 1.0, "series": 0.45, "recent": 0.35, "skipped": 1.0, "named": 1.0}
LEARNED = ("learn", "reinforce", "speed", "series", "recent")  # weights fitted to you (skipped is itself an outcome, a named level a fact)
WEIGHT_RANGE = (0.25, 2.5)  # a fitted weight stays within this multiple of its hand-set value
COMMON_RANK = 5000  # kept for teach_shares (older callers)
UNKNOWN_RANK = 1500
REINFORCE_CAP = 6.0  # more than this many faded words adds nothing
SKIP_FREE = 2  # a card may be passed this many times before it starts to sink
SKIP_STEP, SKIP_FLOOR = 0.2, -1.0
SKIP_HALF_LIFE_DAYS = 21.0  # passing a card by counts half as much three weeks later
SEEN_EVERY = timedelta(hours=6)  # a card on screen counts once per 6 hours, not once per scroll
# how fast being new wears off, in days, by kind: news soonest, a video slowest
RECENT_DAYS = {"article": 14.0, "podcast_episode": 21.0, "youtube": 30.0}
NEW_DAYS = 7.0  # "new this week"
# a title that names a level ("Hörverstehen A2-B1") says what counting words can't (how fast, how idiomatic): within your
# range it counts for the item, outside it against, by how many levels
NAMED_FITS, NAMED_STEP, NAMED_MOST = 0.25, 0.3, 2
READING_WPM = 150.0  # until your own pace is known
MMR_LAMBDA, MMR_WINDOW, MMR_TOP, MMR_LOOKAHEAD = 0.7, 5, 200, 40
TAIL_LOOKAHEAD = 12  # past the top, places are chosen among fewer items, without topic vectors (cheap for long lists)
# Learner and native content both keep a place: whichever the last BALANCE_WINDOW places have less of than its share
# (NATIVE_SHARE for native content) gets up to BALANCE_BONUS added to its log-score.
BALANCE_WINDOW, NATIVE_SHARE, BALANCE_BONUS = 10, 0.5, 1.8
OWNER_WINDOW, OWNER_CAP = 8, 2  # one channel or site: at most 2 of any 8 neighbouring places while others wait
# Channel fatigue: within a screenful (OWNER_SCREEN places), each item already placed from the same channel or site costs
# OWNER_FATIGUE of log-score, so a favourite comes back two or three times a screen, not every fourth place forever.
OWNER_SCREEN, OWNER_FATIGUE = 24, 0.4
OWNER_HEADS = 10  # per place, the best waiting item of the 10 best other channels or sites competes too
RESERVE = 3  # per place, the best 3 waiting items of each audience compete too, however far down they are
EXPLORE_RESERVE = 4  # at an exploring place, the best 4 waiting items the model is unsure about compete too
WORD_OVERLAP_PENALTY = 0.35
EXPLORE_REACH = 1.1  # something to try is worth at least a third (e^-1.1) of what would stand there: new, but still for you
EXPLORE_FIRST, EXPLORE_EVERY, EXPLORE_BONUS = 2, 7, 0.8
FIT_EVERY = timedelta(days=1)
MIN_IMPRESSIONS, MIN_OPENED = 60, 8  # showings, and opened ones among them, before the weights move at all
FIT_VERSION = 2  # 1 was fitted to what the cards were worth afterwards, when a watched item's words are no longer new
# A mixed list: a format or subject may take its share of your time (within MIX_RANGE, more or less if you said so) of the
# last MIX_WINDOW places; each place beyond that costs its next item MIX_COST × the excess share
MIX_WINDOW, MIX_RANGE, MIX_COST, MIX_PRIOR_MINUTES = 12, (0.22, 0.5), 2.0, 20.0
# "More familiar ↔ more surprising" (Settings): (variety penalty, places between exploring ones relative to what's learned)
SURPRISE = {"familiar": (0.5, 3), "balanced": (0.7, 0), "surprising": (0.95, -2)}
FIT_HALF_LIFE_DAYS = 60.0  # a card shown two months ago counts half as much as one shown today when the weights are fitted


# ------------------------------------------------------------------ signals (kept)


def due_words(conn: Connection, lang: str) -> dict[int, float]:
    """Words you're learning, each with how due it is to come back (0 = met recently … 1 = due)."""
    rows = conn.execute(
        text(
            "SELECT w.lexeme_id, COALESCE(w.status_changed_at, w.first_seen_at), w.last_lookup_at, m.last_met, COALESCE(m.days, 0) "
            "FROM user_words w JOIN lexemes l ON l.id = w.lexeme_id "
            "LEFT JOIN (SELECT cl.lexeme_id, MAX(s.started_at) AS last_met, COUNT(DISTINCT substr(s.started_at, 1, 10)) AS days "
            " FROM content_lemmas cl JOIN activity_sessions s ON s.content_item_id = cl.content_item_id "
            " JOIN user_words u ON u.lexeme_id = cl.lexeme_id AND u.status = 'learning' "
            " WHERE s.is_baseline = 0 GROUP BY cl.lexeme_id) m ON m.lexeme_id = w.lexeme_id "
            "WHERE w.status = 'learning' AND l.language_code = :l"
        ),
        {"l": lang},
    ).all()
    now = utc_now()
    out = {}
    for lexeme_id, since, looked_up, met, days in rows:
        last = max((t for t in (met, looked_up, since) if t), default=None)
        if not last:
            out[lexeme_id] = 1.0
            continue
        interval = 2.0 ** min(int(days), 5)  # 1, 2, 4, 8, 16, 32 days
        elapsed = max(0.0, (now - from_iso(last)).total_seconds() / 86400)
        out[lexeme_id] = min(1.0, elapsed / interval)
    return out


def learning_in(conn: Connection, item_ids: list[int], lexemes: set[int]) -> dict[int, list[int]]:
    if not item_ids or not lexemes:
        return {}
    rows = conn.execute(
        text(
            f"SELECT content_item_id, lexeme_id FROM content_lemmas WHERE content_item_id IN ({','.join(map(str, item_ids))}) "
            f"AND lexeme_id IN ({','.join(map(str, lexemes))})"
        )
    ).all()
    out: dict[int, list[int]] = defaultdict(list)
    for item_id, lexeme_id in rows:
        out[item_id].append(lexeme_id)
    return out


def teach_shares(conn: Connection, item_ids: list[int]) -> dict[int, tuple[float, int]]:
    """Per measured item: the share of its probably-unknown words that are common ones, and how many unknown words."""
    if not item_ids:
        return {}
    rows = conn.execute(
        text(
            "SELECT cl.content_item_id, SUM(CASE WHEN COALESCE(l.freq_rank, 999999) <= :common THEN 1 ELSE 0 END), COUNT(*) "
            "FROM content_lemmas cl JOIN lexemes l ON l.id = cl.lexeme_id LEFT JOIN user_words w ON w.lexeme_id = cl.lexeme_id "
            f"WHERE cl.content_item_id IN ({','.join(map(str, item_ids))}) AND l.is_proper = 0 "
            "AND (w.status IN ('seen', 'learning') OR (w.status IS NULL AND COALESCE(l.freq_rank, 999999) > :unknown)) "
            "GROUP BY cl.content_item_id"
        ),
        {"common": COMMON_RANK, "unknown": UNKNOWN_RANK},
    ).all()
    return {item_id: ((useful or 0) / total if total else 0.0, int(total)) for item_id, useful, total in rows}


def comfort_wpm(conn: Connection, lang: str) -> float | None:
    """How fast the videos you finish usually are (words a minute); None until three of them say so."""
    rows = conn.execute(
        text(
            "SELECT ca.speech_wpm FROM content_items ci JOIN content_analysis ca ON ca.content_item_id = ci.id "
            "LEFT JOIN (SELECT content_item_id, SUM(active_seconds) AS secs FROM activity_sessions WHERE is_baseline = 0 "
            " GROUP BY content_item_id) s ON s.content_item_id = ci.id "
            "WHERE ci.language_code = :l AND ca.speech_wpm > 0 AND ci.duration_sec > 0 "
            "AND (ci.status = 'finished' OR COALESCE(s.secs, 0) >= 0.6 * ci.duration_sec)"
        ),
        {"l": lang},
    ).all()
    speeds = sorted(r[0] for r in rows)
    if len(speeds) < 3:
        return None
    return speeds[int(len(speeds) * 0.75)]  # comfortable up to what most of your finished videos reach


def record_seen(conn: Connection, item_ids: list[int], offered: dict[int, dict[str, Any]] | None = None, surface: str = "") -> int:
    """Cards that were on screen. Each counts at most once every 6 hours, and is kept with what the ranking knew of it
    (`offered`: recommend.offered) in your history, which the weights are learned from."""
    from app.services import history

    now = utc_now()
    counted: list[int] = []
    for item_id in dict.fromkeys(item_ids):
        result = conn.execute(
            text(
                "INSERT INTO item_impressions (content_item_id, shown, first_shown_at, last_shown_at) "
                "SELECT :i, 1, :now, :now WHERE EXISTS (SELECT 1 FROM content_items WHERE id = :i) "
                "ON CONFLICT(content_item_id) DO UPDATE SET shown = shown + 1, last_shown_at = :now "
                "WHERE item_impressions.last_shown_at IS NULL OR item_impressions.last_shown_at < :before"
            ),
            {"i": item_id, "now": to_iso(now), "before": to_iso(now - SEEN_EVERY)},
        )
        if result.rowcount:
            counted.append(item_id)
    history.record(conn, counted, offered or {}, surface)
    return len(counted)


def skipped_owners(conn: Connection, lang: str) -> dict[str, float]:
    """Channels and sites whose cards you keep passing by: weight of evidence against them."""
    from app.services.catalog import name_key
    from app.services.taste import owner_of

    rows = conn.execute(
        text(
            "SELECT ci.type, ci.creator, json_extract(ci.metadata_json, '$.site'), ii.shown FROM item_impressions ii "
            "JOIN content_items ci ON ci.id = ii.content_item_id WHERE ci.language_code = :l AND ii.shown > :free "
            "AND ci.last_opened_at IS NULL AND NOT EXISTS (SELECT 1 FROM activity_sessions s WHERE s.content_item_id = ci.id)"
        ),
        {"l": lang, "free": SKIP_FREE},
    ).all()
    out: dict[str, float] = defaultdict(float)
    for item_type, creator, site, shown in rows:
        owner = owner_of(item_type, creator, site)
        if owner:
            out[name_key(owner)] += 0.15 * min(shown - SKIP_FREE, 4)
    return dict(out)


# ------------------------------------------------------------------ new signals


def learn_values(conn: Connection, item_ids: list[int], r50: float) -> dict[int, float]:
    """Per measured item: how many new words it can teach you, roughly.

    Each word you don't know yet counts by three things: how likely you are not to know it (from its frequency rank
    relative to your frontier r50, or what you've told the app), whether it repeats in the item (once: you may not
    even notice it; three times: you'll likely pick it up) and whether it's worth learning now (within about 8× your
    frontier; rarer words count a little). Words you're learning are left out here: they count under `reinforce`."""
    if not item_ids:
        return {}
    rows = conn.execute(
        text(
            "SELECT cl.content_item_id, SUM("
            " (1.0 - CASE WHEN w.status IN ('known', 'ignored', 'learning', 'familiar') THEN 1.0 "
            "   WHEN w.status = 'seen' THEN MIN(w.p_known, 0.5) "
            "   WHEN l.freq_rank IS NULL THEN 0.05 WHEN l.freq_rank <= :r1 THEN 0.85 WHEN l.freq_rank <= :r2 THEN 0.45 "
            "   WHEN l.freq_rank <= :r4 THEN 0.18 ELSE 0.05 END) "
            " * CASE WHEN cl.count >= 3 THEN 1.0 WHEN cl.count = 2 THEN 0.7 ELSE 0.35 END "
            " * CASE WHEN l.freq_rank IS NULL THEN 0.1 WHEN l.freq_rank <= :r8 THEN 1.0 WHEN l.freq_rank <= 20000 THEN 0.4 ELSE 0.1 END"
            ") FROM content_lemmas cl JOIN lexemes l ON l.id = cl.lexeme_id LEFT JOIN user_words w ON w.lexeme_id = cl.lexeme_id "
            f"WHERE cl.content_item_id IN ({','.join(map(str, item_ids))}) AND l.is_proper = 0 GROUP BY cl.content_item_id"
        ),
        {"r1": r50, "r2": 2 * r50, "r4": 4 * r50, "r8": 8 * r50},
    ).all()
    return {item_id: float(value or 0.0) for item_id, value in rows}


def reading_wpm(conn: Connection, lang: str) -> float:
    """How fast you read (words a minute), from texts you read most of; 150 until there are three of them."""
    rows = conn.execute(
        text(
            "SELECT ci.word_count * MIN(1.0, MAX(ci.progress, CASE WHEN ci.status = 'finished' THEN 1.0 ELSE 0 END)) / (SUM(s.active_seconds) / 60.0) "
            "FROM content_items ci JOIN activity_sessions s ON s.content_item_id = ci.id "
            "WHERE ci.language_code = :l AND ci.type IN ('article', 'text', 'epub', 'pdf') AND ci.word_count > 0 AND s.is_baseline = 0 "
            "AND (ci.status = 'finished' OR ci.progress >= 0.6) GROUP BY ci.id HAVING SUM(s.active_seconds) >= 120"
        ),
        {"l": lang},
    ).all()
    speeds = sorted(r[0] for r in rows if r[0])
    if len(speeds) < 3:
        return READING_WPM
    return max(40.0, min(400.0, statistics.median(speeds)))


def minutes_of(item: dict[str, Any], wpm: float) -> float | None:
    if item.get("duration_sec"):
        return item["duration_sec"] / 60
    if item.get("word_count"):
        return item["word_count"] / wpm
    return None


def series_next(conn: Connection, lang: str, item_ids: list[int]) -> set[int]:
    """Items that are the next episode or volume after the last one you watched or read in a series."""
    if not item_ids:
        return set()
    rows = conn.execute(
        text(
            "SELECT ci.id FROM content_items ci JOIN ("
            " SELECT c.collection_id, MAX(c.collection_index) AS last FROM content_items c "
            " WHERE c.language_code = :l AND c.collection_id IS NOT NULL AND c.collection_index IS NOT NULL "
            " AND (c.status = 'finished' OR c.progress >= 0.5 OR EXISTS (SELECT 1 FROM activity_sessions s WHERE s.content_item_id = c.id "
            "  AND s.is_baseline = 0 AND s.active_seconds >= 120)) GROUP BY c.collection_id) done ON done.collection_id = ci.collection_id "
            f"WHERE ci.id IN ({','.join(map(str, item_ids))}) AND ci.collection_index > done.last "
            "AND ci.collection_index <= done.last + 1"
        ),
        {"l": lang},
    ).all()
    return {r[0] for r in rows}


def published_ages(conn: Connection, item_ids: list[int]) -> dict[int, float]:
    """Days since publication, for articles, episodes and videos that say when they came out."""
    if not item_ids:
        return {}
    rows = conn.execute(
        text(
            f"SELECT id, published_at FROM content_items WHERE id IN ({','.join(map(str, item_ids))}) "
            "AND type IN ('article', 'podcast_episode', 'youtube') AND published_at IS NOT NULL"
        )
    ).all()
    now = utc_now()
    out = {}
    for item_id, published in rows:
        try:
            out[item_id] = max(0.0, (now - from_iso(published)).total_seconds() / 86400)
        except ValueError:
            continue
    return out


def tried_owners(conn: Connection, lang: str) -> set[str]:
    """Channels, sites and shows you've spent time on (the others are new to you: worth exploring)."""
    from app.services.catalog import name_key
    from app.services.taste import owner_of

    rows = conn.execute(
        text(
            "SELECT DISTINCT ci.type, ci.creator, json_extract(ci.metadata_json, '$.site') FROM content_items ci "
            "JOIN activity_sessions s ON s.content_item_id = ci.id WHERE ci.language_code = :l AND s.is_baseline = 0"
        ),
        {"l": lang},
    ).all()
    return {name_key(owner) for t, c, site in rows if (owner := owner_of(t, c, site))}


def recall_of_learning(conn: Connection, lang: str) -> dict[int, float]:
    """How well you'd recognise each word you're learning right now (the memory model), 0..1."""
    try:
        from app.engine import memory

        return memory.recall_now(conn, lang)
    except Exception:  # noqa: BLE001 - the ranking must never fail over the memory model: fall back to the schedule
        return {lexeme: 1.0 - due for lexeme, due in due_words(conn, lang).items()}


# ------------------------------------------------------------------ scoring


def your_levels(conn: Connection, lang: str) -> tuple[str, str] | None:
    """The range your level is thought to be in, as CEFR levels."""
    from app.config import load_config
    from app.engine.profile import band_for_size, get_profile, words_range

    profile = get_profile(conn, lang)
    if not profile:
        return None
    baselines = load_config().baselines
    low, high = (band_for_size(baselines, lang, w)[0] for w in words_range(profile["vocab_size"], profile["confidence"]))
    return (low, high) if low and high else None


@lru_cache(maxsize=20_000)
def named_fit(lang: str | None, title: str, creator: str | None, yours: tuple[str, str] | None) -> float:
    """What a level named in the title says about the item for you; 0 when it names none."""
    from app.services.podcasts import LEVELS, named_level

    if not lang or not yours:
        return 0.0
    named = named_level(lang, title, creator)
    if not named:
        return 0.0
    low, high = LEVELS.index(yours[0]), LEVELS.index(yours[1])
    first, last = LEVELS.index(named[0]), LEVELS.index(named[-1])
    away = max(0, first - high, low - last)
    return NAMED_FITS if away == 0 else -NAMED_STEP * min(NAMED_MOST, away)


def parts(item: dict[str, Any], ctx: dict[str, Any]) -> dict[str, float]:
    """Each part's contribution (0 = neutral) for one suggestion."""
    out = {"learn": 0.0, "reinforce": 0.0, "speed": 0.0, "series": 0.0, "recent": 0.0, "skipped": 0.0, "named": 0.0}
    learn = ctx.get("learn", {}).get(item["id"])
    median = ctx.get("learn_median")
    if not item["estimated"] and learn is not None and median:
        out["learn"] = 0.5 * max(-1.0, min(1.0, math.log2(max(learn, 1e-3) / median)))
    recall = ctx.get("recall", {})
    faded = [1.0 - recall.get(lex, 0.0) for lex in ctx.get("learning", {}).get(item["id"], [])]
    need = sum(faded)
    if need:
        out["reinforce"] = math.log1p(min(need, REINFORCE_CAP)) / math.log1p(REINFORCE_CAP)
    comfort, wpm = ctx.get("comfort"), item.get("speech_wpm")
    if comfort and wpm:
        out["speed"] = -min(0.5, max(0.0, (wpm - comfort * 1.15) / comfort))
    if item["id"] in ctx.get("series", ()):
        out["series"] = 1.0
    age = ctx.get("ages", {}).get(item["id"])
    if age is not None:
        out["recent"] = math.exp(-age / RECENT_DAYS.get(item["type"], 21.0))
    item["_new"] = age is not None and age <= NEW_DAYS
    if item.get("level_basis") != "label":  # (there the named level is the estimate already)
        out["named"] = named_fit(ctx.get("language"), item.get("title") or "", item.get("creator"), ctx.get("your_levels"))
    shown = ctx.get("shown", {}).get(item["id"], 0)
    if shown > SKIP_FREE and item["status"] != "in_progress":
        out["skipped"] = max(SKIP_FLOOR, -SKIP_STEP * (shown - SKIP_FREE))
    item["_due_words"] = sum(1 for f in faded if f >= 0.5)  # words that have faded enough to say so
    item["_learn"] = learn
    item["_need"] = need
    item["_series"] = out["series"] > 0
    return out


def impressions(conn: Connection, item_ids: list[int]) -> dict[int, float]:
    """Times each card was on screen, fading with time (half the weight three weeks later)."""
    if not item_ids:
        return {}
    rows = conn.execute(
        text(f"SELECT content_item_id, shown, last_shown_at FROM item_impressions WHERE content_item_id IN ({','.join(map(str, item_ids))})")
    ).all()
    now = utc_now()
    out = {}
    for item_id, shown, last in rows:
        age = max(0.0, (now - from_iso(last)).total_seconds() / 86400) if last else 0.0
        out[item_id] = shown * 0.5 ** (age / SKIP_HALF_LIFE_DAYS)
    return out


def context(conn: Connection, lang: str, items: list[dict[str, Any]]) -> dict[str, Any]:
    from app.engine.profile import get_profile

    ids = [i["id"] for i in items]
    measured = [i["id"] for i in items if not i["estimated"]]
    profile = get_profile(conn, lang)
    r50 = float(profile["r50"]) if profile else 800.0
    wpm = reading_wpm(conn, lang)
    raw = learn_values(conn, measured, r50)
    by_id = {i["id"]: i for i in items}
    learn = {}
    for item_id, value in raw.items():
        minutes = minutes_of(by_id[item_id], wpm)
        learn[item_id] = value / max(minutes, 1.0) if minutes else value / 10.0
    recall = recall_of_learning(conn, lang)
    ctx = {
        "learn": learn,
        "learn_median": statistics.median(learn.values()) if len(learn) >= 2 else None,
        "recall": recall,
        "learning": learning_in(conn, measured, set(recall)),
        "comfort": comfort_wpm(conn, lang),
        "shown": impressions(conn, ids),
        "series": series_next(conn, lang, ids),
        "ages": published_ages(conn, ids),
        "tried": tried_owners(conn, lang),
        "wpm": wpm,
        "language": lang,
        "your_levels": your_levels(conn, lang),
    }
    ctx["weights"] = fitted_weights(conn, lang)
    return ctx


def boost(item: dict[str, Any], ctx: dict[str, Any]) -> float:
    contributions = parts(item, ctx)
    weights = ctx.get("weights") or WEIGHTS
    item["_parts"] = {k: round(v, 3) for k, v in contributions.items() if v}
    item["_weights"] = {k: round(weights.get(k, WEIGHTS[k]), 3) for k in item["_parts"]}
    return math.exp(sum(weights.get(k, WEIGHTS[k]) * v for k, v in contributions.items()))


# ------------------------------------------------------------------ learning the weights from what you open


def fitted_weights(conn: Connection, lang: str) -> dict[str, float]:
    from app.db import settings_store

    stored = settings_store.get(conn, f"daily.weights.{lang}") or {}
    if stored.get("version") != FIT_VERSION:
        return dict(WEIGHTS)
    return {k: float(stored.get("weights", {}).get(k, v)) for k, v in WEIGHTS.items()}


def outcome(opened: bool, engaged: float | None) -> float:
    """What showing a card led to, 0..1: passed by (0), opened and left at once (≈0.15), watched or read some of it
    (0.4…0.7), finished it or came back to it (1). Engagement as in taste.engagement; None when there's nothing to
    tell how it went (opened, no time recorded yet)."""
    if not opened:
        return 0.0
    if engaged is None:
        return 0.5
    return max(0.1, min(1.0, 0.4 + 0.6 * engaged))


def fit_weights(conn: Connection, lang: str, rows: list[tuple], *, force: bool = False) -> dict[str, Any]:
    """Fit the part weights to what the cards you were shown led to: logistic regression with a Gaussian prior centred
    on the hand-set weights (so a few clicks nudge them, a few hundred can move them), by Newton's method.

    `rows` holds, for each card you were shown, its parts, what it led to (True/False for opened or not, or a soft
    outcome 0..1: see outcome(), so a card you opened and abandoned teaches less than one you finished) and optionally
    a weight (recent cards count more: what you reach for changes, and the weights follow)."""
    import numpy as np

    from app.db import settings_store

    key = f"daily.weights.{lang}"
    stored = settings_store.get(conn, key) or {}
    if stored.get("version") != FIT_VERSION:
        stored = {}
    if not force and stored.get("fitted_at") and utc_now() - from_iso(stored["fitted_at"]) < FIT_EVERY:
        return stored
    labels = [float(row[1]) for row in rows]
    if len(rows) < MIN_IMPRESSIONS or sum(y > 0 for y in labels) < MIN_OPENED or not any(y == 0 for y in labels):
        out = {"version": FIT_VERSION, "fitted_at": to_iso(utc_now()), "weights": dict(WEIGHTS), "impressions": len(rows), "fitted": False}
        settings_store.put_now(conn, key, out)
        return out
    # The level fit, your taste and the place in the list also decide what gets opened: they're in the fit so that the
    # parts aren't credited with their work, and left out of the result.
    names = list(LEARNED)
    beside = {"level": 1.0, "taste": 1.0, "place": -0.3}
    x = np.array([[1.0] + [row[0].get(n, 0.0) for n in (*names, *beside)] for row in rows])
    y = np.array(labels)
    s = np.array([float(row[2]) if len(row) > 2 else 1.0 for row in rows])
    prior = np.array([0.0] + [WEIGHTS[n] for n in names] + list(beside.values()))
    precision = np.array([1e-4] + [4.0] * (len(names) + len(beside)))  # how firmly the weights hold to the hand-set values
    beta = prior.copy()
    base_rate = min(0.95, max(0.05, float((s * y).sum() / max(s.sum(), 1e-9))))
    beta[0] = math.log(base_rate / (1 - base_rate))
    for _ in range(25):
        p = 1.0 / (1.0 + np.exp(-(x @ beta)))
        gradient = x.T @ (s * (y - p)) - precision * (beta - prior)
        hessian = -(x.T * (s * p * (1 - p))) @ x - np.diag(precision)
        step = np.linalg.solve(hessian, gradient)
        beta -= step
        if np.max(np.abs(step)) < 1e-6:
            break
    weights = dict(WEIGHTS)
    for n, value in zip(names, beta[1:]):
        low, high = WEIGHTS[n] * WEIGHT_RANGE[0], WEIGHTS[n] * WEIGHT_RANGE[1]
        weights[n] = round(float(min(high, max(low, value))), 4)
    out = {
        "version": FIT_VERSION,
        "fitted_at": to_iso(utc_now()),
        "weights": weights,
        "impressions": len(rows),
        "opened": int((y > 0).sum()),
        "engaged": round(float(y.sum()), 1),
        "effective": round(float(s.sum()), 1),  # impressions after recent ones count more
        "fitted": True,
    }
    settings_store.put_now(conn, key, out)
    return out


# ------------------------------------------------------------------ building the list: variety and exploring


def _cosine(a: dict[int, float] | None, b: dict[int, float] | None) -> float:
    if not a or not b:
        return 0.0
    if len(a) > len(b):
        a, b = b, a
    return sum([v * b[k] for k, v in a.items() if k in b])


def _traits(item: dict[str, Any], vectors: dict[int, dict[int, float]] | None) -> tuple:
    """What similarity() compares, worked out once per item: owner, its key, topic vector, length, kind, format and
    audience (services/variety.py)."""
    from app.services.catalog import name_key
    from app.services.taste import length_bucket, owner_of

    owner = owner_of(item["type"], item.get("creator"), item.get("site"))
    bucket = length_bucket(item["type"], item.get("duration_sec"), item.get("word_count"))
    vector = vectors.get(item["id"]) if vectors else None
    return owner, name_key(owner or ""), vector, bucket, item.get("kind"), item.get("format"), item.get("audience"), item.get("subject")


def _alike(a: tuple, b: tuple) -> float:
    owner, key, vector, bucket, kind, fmt, audience, subject = a
    sim = 0.0
    if owner and key == b[1]:
        sim += 1.0
    if vector and b[2]:
        sim += 0.6 * max(0.0, _cosine(vector, b[2]))
    if bucket and bucket == b[3]:
        sim += 0.25
    if kind and kind == b[4]:
        sim += 0.15
    if fmt and fmt == b[5]:
        sim += 0.3
    if subject and subject == b[7]:
        sim += 0.35
    if audience and audience == b[6]:
        sim += 0.1
    return sim


def similarity(a: dict[str, Any], b: dict[str, Any], vectors: dict[int, dict[int, float]]) -> float:
    return _alike(_traits(a, vectors), _traits(b, vectors))


def is_uncertain(item: dict[str, Any], tried: set[str]) -> bool:
    """An item the model knows little about: its level is only estimated, or it's from a channel or show you haven't
    spent time on yet."""
    from app.services.catalog import name_key
    from app.services.taste import owner_of

    if item.get("estimated"):
        return True
    owner = owner_of(item["type"], item.get("creator"), item.get("site"))
    return bool(owner) and name_key(owner) not in tried


def mix_targets(minutes: dict[str, dict[str, float]], wishes: dict[str, dict[str, float]]) -> dict[str, dict[str, float]]:
    """The share of a list each format and subject may take before its next item starts to cost: a bit more than its
    share of your recent time, within MIX_RANGE. {trait: {name: share, "": the share of one you haven't spent time on}}"""
    out: dict[str, dict[str, float]] = {}
    for trait in ("format", "subject"):
        spent, said = minutes.get(trait, {}), wishes.get(trait, {})
        total = sum(spent.values()) + MIX_PRIOR_MINUTES * (len(spent) + 1)
        targets = {"": MIX_RANGE[0]}
        for name in {*spent, *said}:
            share = 1.3 * (spent.get(name, 0.0) + MIX_PRIOR_MINUTES) / total
            wish = said.get(name, 0)
            targets[name] = max(MIX_RANGE[0], min(MIX_RANGE[1], share)) * (1.4 if wish > 0 else 0.5 if wish < 0 else 1.0)
        out[trait] = targets
    return out


def diversify(
    items: list[dict[str, Any]],
    score_of,  # noqa: ANN001
    vectors: dict[int, dict[int, float]],
    ctx: dict[str, Any] | None = None,
    *,
    explore: bool = True,
    balance: bool = False,
    whole: bool = False,
) -> list[dict[str, Any]]:
    """Build the list place by place: the best part (MMR_TOP items) carefully, and with `whole` the rest too, more
    cheaply (fewer items looked at per place, no topic vectors); without `whole` the rest keeps its order.

    Each place goes to the item with the best log-score after penalties for resembling the last few placed items and
    for words the list already brings back (the value of meeting a word you're learning shrinks with each item that
    already brings it back). With `balance`, learner and native content (services/variety.py) each get a bonus while
    the recent places have less of them than their share, and one channel or site takes at most OWNER_CAP of any
    OWNER_WINDOW neighbouring places while others are waiting. Exploring places (the 3rd, 10th, 17th…) go to the best
    item the model is unsure about, with a bonus: the way it keeps learning what you like and keeps estimated finds
    from never being tried."""
    if whole:  # one pass over everything, so a kind of content scored lower than the top still gets its places
        return _place(items, score_of, vectors, ctx, explore=explore, balance=balance)
    head, tail = items[:MMR_TOP], items[MMR_TOP:]
    return _place(head, score_of, vectors, ctx, explore=explore, balance=balance) + tail


def _place(
    pool: list[dict[str, Any]],
    score_of,  # noqa: ANN001
    vectors: dict[int, dict[int, float]] | None,
    ctx: dict[str, Any] | None,
    *,
    explore: bool,
    balance: bool,
) -> list[dict[str, Any]]:
    """Choose each place among the next MMR_LOOKAHEAD items (TAIL_LOOKAHEAD past the first MMR_TOP places, where topics
    are no longer compared, to keep long lists quick), plus items brought in from further down so that variety has
    something to choose from: with `balance`, the best few of each audience and the best waiting item of each of the
    OWNER_HEADS best other channels or sites; at an exploring place, the best few items the model is unsure about. A
    lower-scored kind of content can only win a place it's allowed to compete for.

    With `balance`, a channel or site also tires within a screenful (OWNER_SCREEN places): each of its items already
    placed there costs OWNER_FATIGUE. Without it, the one channel you like most (or the one channel made for native
    speakers that measures near your level) would take its OWNER_CAP of every OWNER_WINDOW places, all the way down.

    `ctx` may carry what was learned about you: `native_share` (the share of native content you engage with),
    `explore_every` (how often a place explores), `mix` (mix_targets: how much of a list each format and subject may
    take) and `variety` (how much looking like its neighbours costs). Every other exploring place goes to something
    whose level is only estimated, when there is one: measured finds from new channels would take them all."""
    import heapq
    from collections import Counter, deque
    from itertools import islice

    order = list({id(item): item for item in pool}.values())  # each item once, even if it was given twice
    placed: set[int] = set()
    learning = (ctx or {}).get("learning", {})
    tried = (ctx or {}).get("tried", set())
    native_share = float((ctx or {}).get("native_share", NATIVE_SHARE))
    explore_every = max(2, int((ctx or {}).get("explore_every", EXPLORE_EVERY)))
    variety_cost = float((ctx or {}).get("variety", MMR_LAMBDA))
    mix = (ctx or {}).get("mix") if balance else None
    covered: set[int] = set()
    out: list[dict[str, Any]] = []
    # each pair is compared several times as the list is built: remember the traits and the comparisons
    traits = {id(item): _traits(item, vectors) for item in order}
    plain_traits = {key: value[:2] + (None,) + value[3:] for key, value in traits.items()} if vectors else traits
    keep = max(MMR_WINDOW, OWNER_WINDOW, BALANCE_WINDOW, MIX_WINDOW)
    compared: dict[tuple[int, int, bool], float] = {}

    def owner_key(item: dict[str, Any]) -> str:
        found = traits[id(item)]
        return found[1] if found[0] else ""

    def resemblance(item: dict[str, Any], recent: list[dict[str, Any]], topics: bool) -> float:
        best = 0.0
        table = traits if topics else plain_traits
        for other in recent:
            pair = (id(item), id(other), topics)
            sim = compared.get(pair)
            if sim is None:
                sim = compared[pair] = _alike(table[pair[0]], table[pair[1]])
            if sim > best:
                best = sim
        return best

    value_of = {id(item): math.log(max(score_of(item), 1e-6)) for item in order}
    uncertain = {id(item) for item in order if is_uncertain(item, tried)} if explore and ctx is not None else set()
    unsure: deque = deque(item for item in order if id(item) in uncertain)  # best first, like `order`
    unmeasured: deque = deque(item for item in unsure if item.get("estimated"))
    by_audience: dict[str, deque] = {}
    by_owner: dict[str, deque] = {}  # each channel or site's items, best first: where an uncrowded one is found
    for item in order:
        if item.get("audience"):
            by_audience.setdefault(item["audience"], deque()).append(item)
        by_owner.setdefault(owner_key(item), deque()).append(item)
    # the channels and sites by the value of their best waiting item (an entry goes stale when that item is placed: it
    # is put back with the owner's next best when it comes up, which can only be lower)
    heads = [(-value_of[id(queue[0])], key) for key, queue in by_owner.items() if key and queue]
    heapq.heapify(heads)

    def head_of(key: str) -> dict[str, Any] | None:
        queue = by_owner.get(key)
        while queue and id(queue[0]) in placed:
            queue.popleft()
        return queue[0] if queue else None

    def best_owners(count: int) -> list[dict[str, Any]]:
        """The best waiting item of each of the `count` channels or sites whose best waiting item is best."""
        found: list[tuple[float, str]] = []
        items: list[dict[str, Any]] = []
        while heads and len(found) < count:
            negative, key = heapq.heappop(heads)
            head = head_of(key)
            if head is None:
                continue
            if -value_of[id(head)] != negative:  # its best was placed since: back in with the next best
                heapq.heappush(heads, (-value_of[id(head)], key))
                continue
            found.append((negative, key))
            items.append(head)
        for entry in found:
            heapq.heappush(heads, entry)
        return items

    screen: deque = deque()  # the owners of the last OWNER_SCREEN places
    on_screen: Counter = Counter()
    balancing = balance and len(by_audience) > 1
    first = 0  # order[:first] are all placed
    while len(out) < len(order):
        recent_all = out[-keep:]
        position = len(out)
        topics = position < MMR_TOP
        lookahead = MMR_LOOKAHEAD if topics else TAIL_LOOKAHEAD
        exploring = explore and ctx is not None and position >= EXPLORE_FIRST and (position - EXPLORE_FIRST) % explore_every == 0
        recent = recent_all[-MMR_WINDOW:]
        while first < len(order) and id(order[first]) in placed:
            first += 1
        window: list[dict[str, Any]] = []
        scan = first
        while scan < len(order) and len(window) < lookahead:
            if id(order[scan]) not in placed:
                window.append(order[scan])
            scan += 1
        in_window = {id(i) for i in window}

        def bring(items: Any) -> None:
            for item in items:
                if id(item) not in in_window:
                    window.append(item)
                    in_window.add(id(item))

        only_estimated = False
        if exploring:
            while unsure and id(unsure[0]) in placed:
                unsure.popleft()
            bring(list(islice((i for i in unsure if id(i) not in placed), EXPLORE_RESERVE)))
            while unmeasured and id(unmeasured[0]) in placed:
                unmeasured.popleft()
            if ((position - EXPLORE_FIRST) // explore_every) % 2 == 1 and unmeasured:
                only_estimated = True
                bring(list(islice((i for i in unmeasured if id(i) not in placed), EXPLORE_RESERVE)))
        crowded: set[str] = set()
        bonus = {"learner": 0.0, "native": 0.0}
        if balance:
            bring(best_owners(OWNER_HEADS))
            owners = [traits[id(i)][1] for i in recent_all[-(OWNER_WINDOW - 1):] if traits[id(i)][0]]
            crowded = {key for key in set(owners) if owners.count(key) >= OWNER_CAP}
            if balancing:
                for queue in by_audience.values():
                    while queue and id(queue[0]) in placed:
                        queue.popleft()
                    # (items deeper in the queue may have been placed already: only waiting ones are reserved)
                    bring(list(islice((i for i in queue if id(i) not in placed), RESERVE)))
            if crowded and all(traits[id(i)][1] in crowded for i in window if traits[id(i)][0]):
                # nothing near the top is from another channel or site: the best waiting item of another one
                extra = None
                for owner in list(by_owner):
                    head = head_of(owner)
                    if head is None:
                        del by_owner[owner]
                    elif owner not in crowded and (extra is None or value_of[id(head)] > value_of[id(extra)]):
                        extra = head
                if extra is not None:
                    bring([extra])
                else:
                    crowded = set()  # nothing else waiting: the cap gives way
            if balancing:
                seen = [i.get("audience") for i in recent_all[-BALANCE_WINDOW:] if i.get("audience")]
                if seen:
                    native = sum(1 for a in seen if a == "native") / len(seen)
                    bonus["native"] = BALANCE_BONUS * 2 * max(0.0, native_share - native)
                    bonus["learner"] = BALANCE_BONUS * 2 * max(0.0, native - native_share)
        over: dict[tuple[str, str], float] = {}  # what a format or subject already past its share costs here
        if mix and position >= 3:
            for trait in ("format", "subject"):
                last = [i.get(trait) for i in recent_all[-(MIX_WINDOW - 1):]]
                targets = mix.get(trait, {})
                for name in {n for n in last if n}:
                    excess = (last.count(name) + 1) / (len(last) + 1) - targets.get(name, targets.get("", MIX_RANGE[0]))
                    if excess > 0:
                        over[(trait, name)] = MIX_COST * excess * min(1.0, len(last) / 6)
        best, best_value = None, -math.inf
        plain, plain_value = None, -math.inf
        for item in window:
            key = traits[id(item)]
            if crowded and key[0] and key[1] in crowded:
                continue
            words = learning.get(item["id"], [])
            overlap = (sum(1 for w in words if w in covered) / len(words)) if words else 0.0
            value = (value_of[id(item)] - variety_cost * resemblance(item, recent, topics) - WORD_OVERLAP_PENALTY * overlap
                     + bonus.get(item.get("audience") or "", 0.0))
            if over:
                value -= over.get(("format", item.get("format") or ""), 0.0) + over.get(("subject", item.get("subject") or ""), 0.0)
            if balance and key[0]:
                value -= OWNER_FATIGUE * on_screen[key[1]]
            if value > plain_value:
                plain, plain_value = item, value
            if exploring and id(item) in uncertain and (item.get("estimated") or not only_estimated) and value + EXPLORE_BONUS > best_value:
                best, best_value = item, value + EXPLORE_BONUS
        if best is not None and best_value - EXPLORE_BONUS < plain_value - EXPLORE_REACH:
            best = None  # nothing uncertain here fits you well enough to be worth trying
        if best is None:  # not an exploring place, or nothing uncertain near the top: an ordinary place
            best, exploring = plain, False
        if best is None and window:
            best = window[0]
        if best is None:  # the same item given twice: nothing is left to place
            break
        placed.add(id(best))
        best["_explore"] = exploring
        covered.update(learning.get(best["id"], []))
        out.append(best)
        key = owner_key(best)
        screen.append(key)
        if key:
            on_screen[key] += 1
        if len(screen) > OWNER_SCREEN:
            gone = screen.popleft()
            if gone:
                on_screen[gone] -= 1
    return out


# ------------------------------------------------------------------ today: the time you have left


def time_fit(item: dict[str, Any], minutes_left: float | None, wpm: float = READING_WPM) -> float:
    """×1.15 for what fits in the minutes left today, ×0.8 for what's more than twice as long."""
    if not minutes_left or minutes_left < 5:
        return 1.0
    minutes = minutes_of(item, wpm)
    if minutes is None:
        return 1.0
    if minutes <= minutes_left * 1.25:
        return 1.15
    return 0.8 if minutes > minutes_left * 2 else 1.0
