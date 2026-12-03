"""What to watch and read next: matched to your level and your taste, never something you've already watched.

score = level fit × freshness × confidence × taste × what it's worth to you now (Comprehensible Input Value)
  level fit      how close the item is to your "just right" coverage, calibrated by your difficulty ratings; a bit too
                 easy costs less than a bit too hard (services/calibration.py)
  freshness      unfinished books and manga you started get a boost
  confidence     measured items count fully; items whose level is estimated from their channel count a little less
  taste          what you tend to finish, come back to or dismiss: channels (sampled, so new ones get tried), sites,
                 formats, length, and topics (long-term, lately, and close to one thing you enjoyed: "because you
                 watched …"; a likely re-upload of something you watched sinks) (services/taste.py)
  worth          learnable new words per minute, words you're learning that have started to fade, speech speed, the
                 next episode of a series, how recent news and podcasts are, cards you keep passing by; the weights
                 are learned from how much of each card you watched, recent ones counting most (services/ranker.py)
The list is then built place by place for variety (channel, topic, length, kind, format, learner and native content,
words brought back), with some places for exploring and regular places for content above or below your level, which is
never dropped (services/variety.py); Today keeps that order and prefers what fits the minutes left in your daily goal.
docs/RECOMMENDATION.md explains it all with examples.
Never suggested: videos you've watched (tracked in the app or imported from the Immersion Tracker CSVs) and anything
you've finished, dismissed or archived.

Three views of the same ranking:
  up_next  a short mixed list (Today): each kind (video, podcast, reading, manga) gets places in proportion to your
           recent time on it (kind_quotas), at most 2 per creator, one stretch and one comfortable pick if any exist.
  feed     one shelf (videos, episodes, or things to read) as a long, paged list for infinite scrolling. A channel or
           site never fills a screen, and learner and native content share it in the proportion you take to them.
  related  Up next beside a video or episode and after a text: the next in its series, more from its channel, show
           or site, and things on a similar topic (a podcast or article on the same subject mixed in).
"""

from __future__ import annotations

import json
import logging
import math
import threading
import time
from collections import Counter, defaultdict
from concurrent.futures import Future, ThreadPoolExecutor, TimeoutError as NotReady
from dataclasses import dataclass, field
from typing import Any

from sqlalchemy import Connection, Engine, text

from app.services import content, ranker, taste, variety
from app.services.catalog import CONFIDENCE
from app.services.content import MANGA_TYPES, PODCAST_TYPES, READ_TYPES, SHELVES, WATCH_TYPES

WATCHED_TYPES = ", ".join(f"'{t}'" for t in WATCH_TYPES)

KIND_LIMIT, CREATOR_LIMIT = 4, 2
# Today's places per kind follow your recent minutes on each (kind_quotas): 30 minutes of every kind are assumed, so
# a kind you haven't tried still gets a place, and no kind takes more than three quarters of the list.
KIND_PRIOR_MINUTES, KIND_MAX_SHARE = 30.0, 0.75
CREATOR_GAP = 3  # in a feed, the same creator appears at most once in any 3 neighbouring places when possible
RANK_CACHE_SECONDS = 90.0

_KEYS = (
    "id", "type", "title", "creator", "source", "external_id", "url", "duration_sec", "word_count", "status",
    "progress", "origin", "metadata", "coverage", "i1_score", "band", "expected_unknown", "estimated", "learning_words",
    "watched", "speech_wpm", "collection_id", "collection_index",
)


def candidates(conn: Connection, lang: str, shelf: str | None = None, *, shown_only: bool = False) -> list[dict[str, Any]]:
    """Everything that may be suggested, with its score inputs. `shelf` limits it to 'watch', 'listen', 'read' or
    'manga'. `shown_only` instead lists every card you've been shown, whatever became of it (to learn from)."""
    types = SHELVES.get(shelf) if shelf else WATCH_TYPES + READ_TYPES + MANGA_TYPES
    type_list = ", ".join(f"'{t}'" for t in types or ())
    rows = conn.execute(
        text(
            "SELECT ci.id, ci.type, ci.title, ci.creator, ci.source, ci.external_id, ci.source_url, ci.duration_sec, "
            "ci.word_count, ci.status, ci.progress, ci.origin, ci.metadata_json, cs.coverage, cs.i1_score, cs.band, "
            "cs.expected_unknown, cs.estimated, "
            "CASE WHEN cs.estimated = 1 THEN 0 ELSE (SELECT COUNT(*) FROM content_lemmas cl JOIN user_words w "
            " ON w.lexeme_id = cl.lexeme_id WHERE cl.content_item_id = ci.id AND w.status IN ('learning', 'familiar')) END AS learning_words, "
            "(SELECT COUNT(*) FROM activity_sessions s WHERE s.content_item_id = ci.id AND s.is_baseline = 0) AS watched, "
            "ca.speech_wpm, ci.collection_id, ci.collection_index"
            + (", (ci.last_opened_at IS NOT NULL OR EXISTS (SELECT 1 FROM activity_sessions s2 WHERE s2.content_item_id = ci.id)), "
               "(SELECT COALESCE(SUM(s3.active_seconds), 0) FROM activity_sessions s3 WHERE s3.content_item_id = ci.id), "
               "(SELECT ii2.last_shown_at FROM item_impressions ii2 WHERE ii2.content_item_id = ci.id) " if shown_only else " ")
            + "FROM content_items ci JOIN content_scores cs ON cs.content_item_id = ci.id "
            "LEFT JOIN content_analysis ca ON ca.content_item_id = ci.id "
            f"WHERE ci.language_code = :l AND ci.type IN ({type_list}) "
            + (
                "AND EXISTS (SELECT 1 FROM item_impressions ii WHERE ii.content_item_id = ci.id) "
                if shown_only
                else "AND ci.status NOT IN ('dismissed', 'archived', 'finished') "
                "AND COALESCE(json_extract(ci.metadata_json, '$.opinion'), '') <> 'dislike' "
                "AND (ci.analysis_status = 'done' OR cs.estimated = 1) "
                f"AND NOT (ci.type IN ({WATCHED_TYPES}) AND {content.WATCHED_SQL})"
            )
        ),
        {"l": lang},
    ).all()
    out = []
    for row in rows:
        item = dict(zip(_KEYS + ("opened", "seconds", "last_shown_at"), row)) if shown_only else dict(zip(_KEYS, row))
        meta = json.loads(item.pop("metadata") or "{}")
        if shown_only:
            item["_dismissed"] = bool(meta.get("dismissed_by_you"))
            item["_marked"] = bool(meta.get("marked_watched"))
            item["_opinion"] = meta.get("opinion")
        item["image"] = meta.get("image")
        item["site"] = meta.get("site")
        item["later"] = bool(meta.get("saved_at"))  # saved to watch, read or listen to later
        item["estimated"] = bool(item["estimated"])
        item["level_basis"] = meta.get("level_basis") if item["estimated"] else None
        item["kind"] = kind_of(item)
        item["_meta_audience"] = meta.get("audience")  # set by discovery for feeds marked as made for learners
        out.append(item)
    return out


def kind_of(item: dict[str, Any]) -> str:
    if item["type"] in MANGA_TYPES:
        return "manga"
    if item["type"] in PODCAST_TYPES:
        return "podcast"
    return "reading" if item["type"] in READ_TYPES else "video"


def _base(item: dict[str, Any]) -> float:
    fit = item["i1_score"] or 0.0
    freshness = 1.25 if item["status"] == "in_progress" and (item["progress"] or 0) < 0.9 else 1.0
    confidence = CONFIDENCE.get(item["level_basis"] or "", 0.8) if item["estimated"] else 1.0
    return fit * freshness * confidence


def _score(item: dict[str, Any]) -> float:
    return item.get("_score", _base(item))


def _reasons(item: dict[str, Any]) -> list[str]:
    reasons = [f"≈ {round((item['coverage'] or 0) * 100)}% known"]
    if item["status"] == "in_progress" and (item["progress"] or 0) < 0.9:
        reasons.append("continue where you left off")
    if item.get("_series"):
        reasons.append("the next one in a series you're following")
    reasons += item.get("_taste_reasons", [])
    faded = item.get("_due_words", 0)
    if faded:
        reasons.append(f"brings back {faded} {'word' if faded == 1 else 'words'} you're learning, just as they start to fade")
    elif item["learning_words"]:
        reasons.append(f"brings back {item['learning_words']} of your saved words")
    if (item.get("_parts") or {}).get("learn", 0) >= 0.2:
        reasons.append("teaches more new words you're ready for than most")
    if (item.get("_parts") or {}).get("recent", 0) >= 0.5:
        reasons.append("new this week")
    if item.get("_explore"):
        reasons.append("something new to try: it helps the suggestions learn what you like")
    if item.get("_time_fit"):
        reasons.append("fits the time left in today's goal")
    if item.get("_fill"):
        reasons.append("the closest to your level found so far")
    elif item.get("reach") == "challenge":
        reasons.append("a challenge above your level: worth a try when you want to stretch")
    elif item.get("reach") == "easy":
        reasons.append("easy for you: relaxed practice")
    if item["estimated"]:
        if item["type"] in PODCAST_TYPES:
            reasons.append("level estimated from the show's other episodes" if item["level_basis"] in ("channel1", "channel3")
                           else "level not measured yet (no transcript)")
        else:
            reasons.append({"label": "level estimated from the channel's label", "language": "a learner channel, level not measured yet"}
                           .get(item["level_basis"] or "", "level estimated from the channel"))
    return reasons


def explain(item: dict[str, Any]) -> dict[str, Any]:
    """The score taken apart: level fit × freshness × confidence × taste × exp(Σ weight · part)."""
    freshness = 1.25 if item["status"] == "in_progress" and (item["progress"] or 0) < 0.9 else 1.0
    confidence = CONFIDENCE.get(item["level_basis"] or "", 0.8) if item["estimated"] else 1.0
    return {
        "fit": round(item["i1_score"] or 0.0, 3),
        "freshness": freshness,
        "confidence": confidence,
        "taste": item.get("_taste", 1.0),
        "parts": item.get("_parts", {}),
        "weights": item.get("_weights", {}),
        "explore": bool(item.get("_explore")),
    }


def _present(item: dict[str, Any]) -> dict[str, Any]:
    clean = {k: v for k, v in item.items() if not k.startswith("_")}
    return {**clean, "kind": kind_of(item), "score": round(_score(item), 4), "reasons": _reasons(item), "explain": explain(item)}


def _apply_taste(conn: Connection, lang: str, items: list[dict[str, Any]]) -> tuple[dict[int, dict[int, float]], dict[str, Any]]:
    """Score every item; returns the topic vectors and the ranking context, which the list building uses too."""
    prof = taste.profile(conn, lang)
    measured = [i["id"] for i in items if not i["estimated"] and i["type"] not in MANGA_TYPES]
    vecs = taste.item_vectors(conn, measured, prof.idf) if prof.idf else {}
    ctx = ranker.context(conn, lang, items)
    for item in items:
        factor, reasons = prof.multiplier(item, vecs.get(item["id"]))
        item["_score"] = _base(item) * factor * ranker.boost(item, ctx)
        item["_taste"] = round(factor, 3)
        item["_taste_reasons"] = reasons
    # what was learned about the kind of content you consume shapes the lists built from these scores
    ctx["native_share"] = prof.native_share
    ctx["explore_every"] = prof.explore_every
    ctx["kind_minutes"] = dict(prof.kind_minutes)
    return vecs, ctx


def spread_creators(items: list[dict[str, Any]], gap: int = CREATOR_GAP) -> list[dict[str, Any]]:
    """Keep the ranking, but don't let one creator take neighbouring places while others are waiting."""
    remaining = list(items)
    out: list[dict[str, Any]] = []
    while remaining:
        recent = {i["creator"] for i in out[-(gap - 1):] if i["creator"]} if gap > 1 else set()
        index = next((n for n, i in enumerate(remaining) if not i["creator"] or i["creator"] not in recent), 0)
        out.append(remaining.pop(index))
    return out


@dataclass
class Ranking:
    """One worked-out order, with what it was worked out from."""

    at: float
    version: tuple | None  # None: known to be out of date (mark_stale)
    items: list[dict[str, Any]]  # what's shown, best first
    everything: list[dict[str, Any]]  # every candidate, also the ones far from your level that the lists leave out
    vectors: dict[int, dict[int, float]]
    ctx: dict[str, Any]
    up_next: dict[tuple, dict[str, Any]] = field(default_factory=dict)  # Today's short list, by minutes left and length
    building: threading.Lock = field(default_factory=threading.Lock)  # building Today's list marks the items
    trimmed: tuple[frozenset, "Ranking"] | None = None  # this order without what's gone since (_still_wanted)


# Ranked lists are kept, so the pages of an infinite scroll come from the same order and opening a page doesn't wait for
# the ranking. In the running app (refresh_behind) an order that went out of date is worked out again in the background:
# requests wait for it a moment (PATIENCE) and otherwise get the previous order, without what you've since finished or
# dismissed. Something you did yourself that must show at once (invalidate) is always waited for.
_RANKED: dict[tuple[str, str], Ranking] = {}
_LOCKS: dict[tuple[str, str], threading.RLock] = defaultdict(threading.RLock)  # Today asks for the same order several times at once
PATIENCE = 0.25
_behind: Engine | None = None
_pool: ThreadPoolExecutor | None = None
_refreshing: dict[tuple[str, str], Future] = {}


def refresh_behind(engine: Engine | None) -> None:
    """Work out-of-date orders out again in the background, on this engine (None: always wait for them)."""
    global _behind, _pool
    _behind = engine
    if engine is not None and _pool is None:
        _pool = ThreadPoolExecutor(1, thread_name_prefix="lingo-rank")


def _version(conn: Connection, lang: str) -> tuple:
    """What the ranking depends on: when any of it changes, the cached order is rebuilt (cards being shown are left out
    on purpose, so scrolling through a list never reshuffles it)."""
    return tuple(
        conn.execute(
            text(
                "SELECT (SELECT MAX(id) FROM content_items), (SELECT COUNT(*) FROM content_items WHERE language_code = :l "
                "AND status IN ('dismissed', 'finished')), (SELECT MAX(computed_at) FROM content_scores), "
                "(SELECT MAX(id) FROM activity_sessions), "
                "(SELECT group_concat(key || '=' || value_json) FROM app_settings WHERE key IN (:k1, :k2, :k3, :k4)), "
                "(SELECT MAX(status_changed_at) FROM user_words), (SELECT COUNT(*) FROM user_words)"
            ),
            {
                "l": lang, "k1": f"calibration.{lang}.listening", "k2": f"calibration.{lang}.reading",
                "k3": f"band_shift.{lang}", "k4": f"reco_weights.{lang}",
            },
        ).first()
        or ()
    )


# Found content near your level. Content outside it still shows (variety.interleave_reach); while there's too little
# near your level (a new learner, a new language) the closest of it is said to be a fill-in.
IN_BAND = frozenset({"stretch", "i_plus_1", "comfortable"})
MIN_IN_BAND = 30


def in_band(item: dict[str, Any]) -> bool:
    return item["band"] in IN_BAND or item["origin"] != "scraper"


def ranked(conn: Connection, lang: str, shelf: str | None) -> list[dict[str, Any]]:
    """Every suggestion for a shelf (None = all), best first, creators spread out."""
    return _ranking(conn, lang, shelf).items


def _ranking(conn: Connection, lang: str, shelf: str | None) -> Ranking:
    key = (lang, shelf or "all")
    version = _version(conn, lang)
    cached = _RANKED.get(key)
    if cached and cached.version == version and time.monotonic() - cached.at < RANK_CACHE_SECONDS:
        return cached
    engine = _behind
    if cached is None or engine is None or engine.url != conn.engine.url or threading.current_thread().name.startswith("lingo-rank"):
        with _LOCKS[key]:
            current = _RANKED.get(key)
            if current is not None and current is not cached and current.version == version:
                return current  # another request worked it out while this one waited
            return _rank(conn, lang, shelf, version)
    running = _refresh(engine, lang, shelf)
    if cached.version != version:  # something changed: worth a short wait (not for an order that only grew old)
        try:
            return running.result(timeout=PATIENCE)
        except NotReady:
            pass
        except Exception:  # noqa: BLE001 - the previous order still stands
            logging.getLogger(__name__).exception("ranking again failed")
        return _still_wanted(conn, lang, cached)
    return cached


def _refresh(engine: Engine, lang: str, shelf: str | None) -> Future:
    key = (lang, shelf or "all")
    running = _refreshing.get(key)
    if running is not None and not running.done():
        return running

    def work() -> Ranking:
        with engine.connect() as conn:
            return _ranking(conn, lang, shelf)

    assert _pool is not None
    _refreshing[key] = _pool.submit(work)
    return _refreshing[key]


def _still_wanted(conn: Connection, lang: str, ranking: Ranking) -> Ranking:
    """The previous order without what was finished, dismissed or put away since."""
    gone = {
        row[0]
        for row in conn.execute(
            text("SELECT id FROM content_items WHERE language_code = :l AND status IN ('dismissed', 'archived', 'finished')"), {"l": lang}
        )
    }
    left = frozenset(i["id"] for i in ranking.everything if i["id"] in gone)
    if not left:
        return ranking
    if ranking.trimmed and ranking.trimmed[0] == left:
        return ranking.trimmed[1]
    items = [i for i in ranking.items if i["id"] not in gone]
    everything = [i for i in ranking.everything if i["id"] not in gone]
    ranking.trimmed = (left, Ranking(ranking.at, ranking.version, items, everything, ranking.vectors, ranking.ctx))
    return ranking.trimmed[1]


def _rank(conn: Connection, lang: str, shelf: str | None, version: tuple) -> Ranking:
    key = (lang, shelf or "all")
    learn_weights(conn, lang)
    items = candidates(conn, lang, shelf)
    owners = variety.learner_owners(conn, lang)
    variety.label(items, owners)  # the format is part of your taste, so it's known before scoring
    vectors, ctx = _apply_taste(conn, lang, items)
    items.sort(key=lambda i: (-_score(i), i["id"]))
    result = compose(items, vectors, ctx, owners)
    _RANKED[key] = Ranking(time.monotonic(), version, result, items, vectors, ctx)
    return _RANKED[key]


def compose(items: list[dict[str, Any]], vectors: dict[int, dict[int, float]], ctx: dict[str, Any],
            owners: frozenset[str] = frozenset()) -> list[dict[str, Any]]:
    """The whole list for a shelf (services/variety.py): items near your level placed for variety (channel, format,
    learner and native content, topic, length), with content outside your level at regular places, never dropped.
    `items` must be sorted best first."""
    variety.label(items, owners)
    near = [i for i in items if in_band(i)]
    off = [i for i in items if not in_band(i)]
    if len(near) < MIN_IN_BAND:
        for item in off:
            item["_fill"] = True  # little fits your level yet: the closest found so far fill the list
    varied = ranker.diversify(near, _score, vectors, ctx, balance=True, whole=True)
    return variety.interleave_reach(varied, off, _score)


def ranked_all(conn: Connection, lang: str, shelf: str | None) -> list[dict[str, Any]]:
    """Every candidate for a shelf, best first: ranked() plus the items too far from your level for the default
    lists (the level filter can ask for them)."""
    ranking = _ranking(conn, lang, shelf)
    ids = {i["id"] for i in ranking.items}
    return ranking.items + [i for i in ranking.everything if i["id"] not in ids]


def learn_weights(conn: Connection, lang: str, *, force: bool = False) -> dict[str, Any]:
    """Refit the part weights to which cards you opened (at most once a day; ranker.fit_weights)."""
    from app.db import settings_store
    from app.timeutil import from_iso, utc_now

    stored = settings_store.get(conn, f"reco_weights.{lang}") or {}
    if not force and stored.get("fitted_at") and utc_now() - from_iso(stored["fitted_at"]) < ranker.FIT_EVERY:
        return stored
    shown = candidates(conn, lang, None, shown_only=True)
    if not shown:
        return ranker.fit_weights(conn, lang, [], force=True)
    ctx = ranker.context(conn, lang, shown)
    ctx["shown"] = {}  # being passed by is the outcome here, not a feature
    now = utc_now()
    rows = []
    for item in shown:
        opened = bool(item.get("opened"))
        engaged = taste.engagement({
            "type": item["type"], "dismissed_by_you": item["_dismissed"], "opinion": item["_opinion"], "seconds": item["seconds"],
            "marked": item["_marked"],
            "opened": opened, "duration_sec": item["duration_sec"], "status": item["status"], "sessions": item["watched"],
            "progress": item["progress"],
        }) if opened else None
        age = max(0.0, (now - from_iso(item["last_shown_at"])).total_seconds() / 86400) if item.get("last_shown_at") else 0.0
        rows.append((ranker.parts(item, ctx), ranker.outcome(opened, engaged), 0.5 ** (age / ranker.FIT_HALF_LIFE_DAYS)))
    return ranker.fit_weights(conn, lang, rows, force=True)


def invalidate() -> None:
    """Something you did must show in the very next list: forget every order."""
    _RANKED.clear()


def mark_stale() -> None:
    """Background work changed what the orders are made of: work them out again, without making anyone wait for it."""
    for ranking in list(_RANKED.values()):
        ranking.version = None


def _minutes_left(conn: Connection, lang: str) -> float | None:
    """Minutes still to go in today's goal (None once it's met)."""
    from app.db import settings_store
    from app.timeutil import local_day, local_today

    goal = (settings_store.get(conn, "goals", {}) or {}).get(lang, 60)
    rows = conn.execute(
        text(
            "SELECT started_at, active_seconds FROM activity_sessions WHERE language_code = :l AND is_baseline = 0 "
            "AND started_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-2 days')"
        ),
        {"l": lang},
    ).all()
    today = local_today()
    done = sum(seconds or 0 for started, seconds in rows if local_day(started) == today) / 60
    left = float(goal) - done
    return left if left > 0 else None


def kind_quotas(minutes: dict[str, float], present: set[str], n: int) -> dict[str, int]:
    """How many of Today's n places each kind of content (video, podcast, reading, manga) may take: in proportion to
    your recent minutes on each, smoothed by KIND_PRIOR_MINUTES so a kind you haven't tried yet still gets a place,
    every kind that has suggestions at least one, and no kind more than KIND_MAX_SHARE of the list."""
    kinds = sorted(present)
    if not kinds:
        return {}
    if len(kinds) == 1:
        return {kinds[0]: n}
    total = sum(minutes.get(k, 0.0) for k in kinds)
    share = {k: (minutes.get(k, 0.0) + KIND_PRIOR_MINUTES) / (total + KIND_PRIOR_MINUTES * len(kinds)) for k in kinds}
    cap = max(1, math.ceil(KIND_MAX_SHARE * n))
    return {k: max(1, min(cap, round(share[k] * n))) for k in kinds}


def up_next(conn: Connection, lang: str, n: int = 12) -> dict[str, Any]:
    minutes_left = _minutes_left(conn, lang)
    ranking = _ranking(conn, lang, None)
    asked = (n, minutes_left)
    with ranking.building:
        if asked not in ranking.up_next:
            ranking.up_next[asked] = _build_up_next(ranking, lang, n, minutes_left)
        return ranking.up_next[asked]


def _build_up_next(ranking: Ranking, lang: str, n: int, minutes_left: float | None) -> dict[str, Any]:
    everything, vectors, ctx = ranking.items, ranking.vectors, ranking.ctx
    wpm = ctx.get("wpm", ranker.READING_WPM)
    for item in everything:
        fit = ranker.time_fit(item, minutes_left, wpm)
        item["_today"] = _score(item) * fit
        item["_time_fit"] = fit > 1 and minutes_left is not None and minutes_left <= 30  # worth saying when time is short

    def today_score(item: dict[str, Any]) -> float:
        return item.get("_today", _score(item))

    # The list is built again with today's time in mind, keeping its variety and its exploring places: estimated items
    # come in through those places rather than crowding the short list. Content outside your level (on the shelves'
    # regular places) joins only when too little else fits.
    near = [i for i in everything if not i.get("reach")]
    head = (near if len(near) >= n else everything)[: ranker.MMR_TOP]
    head = sorted(head, key=lambda i: (i["estimated"] and not i.get("_explore"), -today_score(i)))
    pool = ranker.diversify(head, today_score, vectors, ctx, balance=True)
    picks: list[dict[str, Any]] = []
    kinds: Counter[str] = Counter()
    creators: Counter[str] = Counter()

    def take(item: dict[str, Any]) -> None:
        picks.append(item)
        kinds[kind_of(item)] += 1
        if item["creator"]:
            creators[item["creator"]] += 1

    # One stretch and one comfortable pick first, if they exist.
    for band in ("stretch", "comfortable"):
        match = next((i for i in pool if i["band"] == band and not i["estimated"] and i not in picks), None)
        if match:
            take(match)
    # Each kind of content gets places in proportion to the time you spend on it lately (kind_quotas), then variety
    # rules; if they leave too few picks, loosen them a step at a time so a library that is mostly one channel still
    # mixes in everything else before repeating that channel.
    quota = kind_quotas(ctx.get("kind_minutes") or {}, {kind_of(i) for i in pool}, n)
    for loose, creator_cap in ((0, CREATOR_LIMIT), (0, 3), (1, 3), (n, 4), (n, 6), (n, n)):
        for item in pool:
            if len(picks) >= n:
                break
            if item in picks:
                continue
            kind = kind_of(item)
            if kinds[kind] >= quota.get(kind, KIND_LIMIT) + loose or (item["creator"] and creators[item["creator"]] >= creator_cap):
                continue
            take(item)
    order = {id(item): index for index, item in enumerate(pool)}
    picks.sort(key=lambda item: order.get(id(item), len(order)))  # the stretch/comfortable picks take their place too
    return {"language": lang, "available": len(everything), "picks": [_present(item) for item in picks[:n]]}


# The level filter on the suggestion pages: which bands each choice shows.
LEVEL_FILTER = {
    "easy": frozenset({"too_easy", "comfortable"}),
    "right": frozenset({"i_plus_1"}),
    "hard": frozenset({"stretch", "too_hard"}),
}


def feed(
    conn: Connection, lang: str, shelf: str, offset: int = 0, limit: int = 24, level: str | None = None
) -> dict[str, Any]:
    """One shelf's suggestions, best first, paged. The order is stable between pages while nothing changes.
    `level` ("easy", "right" or "hard") keeps only the items in those bands."""
    if level in LEVEL_FILTER:
        ordered = [i for i in ranked_all(conn, lang, shelf) if i.get("band") in LEVEL_FILTER[level]]
    else:
        ordered = ranked(conn, lang, shelf)
    page = ordered[offset : offset + limit]
    end = offset + len(page)
    return {
        "language": lang,
        "shelf": shelf,
        "total": len(ordered),
        "estimated": sum(1 for i in ordered if i["estimated"]),
        "items": [_present(item) for item in page],
        "next_offset": end if end < len(ordered) else None,
    }


def pool_size(conn: Connection, lang: str, shelf: str) -> int:
    return len(ranked(conn, lang, shelf))


# ------------------------------------------------------------------ up next: what to watch, hear or read after this one

RELATED_NEXT, RELATED_OWNER, RELATED_TOPIC = 3.0, 0.6, 4.0
RELATED_PER_OWNER, RELATED_OTHER_KINDS = 3, 2
RELATED_TOPIC_MIN = 0.08  # closeness of topics worth saying "on a similar topic" (unrelated items ≈ 0–0.03: taste.TOPIC_MIX)
_ARTICLE = {"video": "a video", "podcast": "a podcast episode", "reading": "something to read", "manga": "manga"}


def related(conn: Connection, item_id: int, n: int = 8) -> dict[str, Any]:
    """Up next, beside a video or episode and after a text, like a video site's "up next": the next one in its series,
    more from its channel, show or site, and things on a similar topic (mostly of the same kind, with a couple of the
    others mixed in), each also as good for you as the rest of your suggestions (the same score: level, taste, words).
    Nothing you've finished, dismissed, disliked or watched."""
    from app.services.catalog import name_key

    row = conn.execute(
        text(
            "SELECT language_code, type, creator, json_extract(metadata_json, '$.site'), collection_id, collection_index "
            "FROM content_items WHERE id = :i"
        ),
        {"i": item_id},
    ).first()
    if row is None:
        raise content.ContentError("no such item")
    lang, item_type, creator, site, collection, index = row
    ranking = _ranking(conn, lang, None)
    kind = taste.kind_of_type(item_type)
    owner = name_key(taste.owner_of(item_type, creator, site) or "")
    prof = taste.profile(conn, lang)
    seed = (taste.item_vectors(conn, [item_id], prof.idf).get(item_id) if prof.idf else None) or {}
    scored: list[tuple[float, str, dict[str, Any]]] = []
    for item in ranking.items:
        if item["id"] == item_id or (item["kind"] == "manga") != (kind == "manga"):
            continue
        close = taste._dot(seed, ranking.vectors.get(item["id"])) if seed else 0.0
        same_owner = bool(owner) and name_key(taste.owner_of(item["type"], item.get("creator"), item.get("site")) or "") == owner
        if collection and item.get("collection_id") == collection and index is not None and item.get("collection_index") == index + 1:
            boost, why = RELATED_NEXT, "next"
        elif same_owner:
            boost, why = RELATED_OWNER, "owner"
        elif close >= RELATED_TOPIC_MIN:
            boost, why = 0.0, "topic"
        else:
            boost, why = 0.0, ""
        if not why and kind_of(item) != kind:
            continue  # another kind of content joins only when it's on the same topic
        scored.append((math.log(max(_score(item), 1e-6)) + boost + RELATED_TOPIC * close, why, item))
    scored.sort(key=lambda entry: (-entry[0], entry[2]["id"]))
    picks: list[tuple[str, dict[str, Any]]] = []
    per_owner: Counter[str] = Counter()
    other_kinds = 0
    for _value, why, item in scored:
        if len(picks) >= n:
            break
        key = name_key(taste.owner_of(item["type"], item.get("creator"), item.get("site")) or f"#{item['id']}")
        if per_owner[key] >= (RELATED_PER_OWNER if key == owner else 2):
            continue
        if kind_of(item) != kind:
            if other_kinds >= RELATED_OTHER_KINDS:
                continue
            other_kinds += 1
        per_owner[key] += 1
        picks.append((why, item))
    # what you came for leads: the first two places go to the same kind (more to read after a text), others join after
    lead = [pick for pick in picks if kind_of(pick[1]) == kind][:2]
    picks = lead + [pick for pick in picks if pick not in lead]
    shown_owner = creator or site
    out = []
    for why, item in picks:
        presented = _present(item)
        other = kind_of(item) != kind
        lead = {
            "next": "the next one in this series",
            "owner": f"more from {shown_owner}" if shown_owner else "more from the same source",
            "topic": f"on a similar topic, as {_ARTICLE[kind_of(item)]}" if other else "on a similar topic",
        }.get(why)
        presented["reasons"] = ([lead] if lead else []) + presented["reasons"]
        presented["related"] = why or "for_you"
        out.append(presented)
    return {"item_id": item_id, "language": lang, "items": out}
