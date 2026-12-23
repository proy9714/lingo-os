"""Your history, as the suggestions use it: what you've had already, what you're in the middle of, and what each
suggestion offered when you were shown it.

**Had already.** A suggestion is always something new to you. Anything you spent a minute on, got 5% into, finished,
marked as watched, read or heard, or listed in an imported history is never suggested again, and neither is another copy
of it (the same title, or nearly the same words from another channel). What you started and didn't finish isn't lost: it
has its own row, Continue.

**What was offered.** `suggestion_log` keeps one row each time a card was on screen (at most every six hours): when, how
far down the list, and what the ranking knew of it then (its level fit, how well it matched your taste, the new words it
had for you …). Together with what you went on to do, it's what the ranking learns from (ranker.fit_weights). Working
those values out afterwards would mislead: once you've watched something its words are no longer new.

It all stays on your devices, like the rest of your data; between paired devices it syncs.
"""

from __future__ import annotations

import json
from collections import defaultdict
from datetime import timedelta
from typing import Any

from sqlalchemy import Connection, text

from app.services.catalog import name_key, title_key
from app.timeutil import from_iso, to_iso, utc_now

SEEN_SECONDS, SEEN_PROGRESS = 60, 0.05
SAME_TITLE_MIN = 16  # letters and digits: a title this long is the same thing on any channel; a shorter one only on its own
CONTINUE_DAYS = {"manga_volume": 180, "epub": 180, "pdf": 180}
CONTINUE_DEFAULT_DAYS, CONTINUE_MAX = 45, 8
KEEP_DAYS = 540  # what was offered longer ago than this no longer says much
ANSWER_WITHIN = timedelta(hours=24)  # opened within a day of being shown: the card did it

SEEN_SQL = (
    f"(ci.status = 'finished' OR COALESCE(ci.progress, 0) >= {SEEN_PROGRESS} "
    "OR COALESCE(json_extract(ci.metadata_json, '$.marked_watched'), 0) = 1 "
    "OR EXISTS (SELECT 1 FROM activity_sessions hi WHERE hi.content_item_id = ci.id AND hi.tracking = 'import') "
    f"OR (SELECT COALESCE(SUM(hs.active_seconds), 0) FROM activity_sessions hs WHERE hs.content_item_id = ci.id AND hs.is_baseline = 0) >= {SEEN_SECONDS})"
)


def seen_titles(conn: Connection, lang: str) -> tuple[set[str], set[tuple[str, str]]]:
    """(long titles, (owner, title) of any length) of what you've had, to know a second copy by."""
    from app.services.taste import owner_of

    anywhere: set[str] = set()
    owned: set[tuple[str, str]] = set()
    rows = conn.execute(
        text(f"SELECT ci.type, ci.title, ci.creator, json_extract(ci.metadata_json, '$.site') FROM content_items ci WHERE ci.language_code = :l AND {SEEN_SQL}"),
        {"l": lang},
    ).all()
    for kind, title, creator, site in rows:
        key = title_key(title or "")
        if len(key) >= SAME_TITLE_MIN:
            anywhere.add(key)
        if key:
            owned.add((name_key(owner_of(kind, creator, site) or ""), key))
    # what an imported history or a session logged by hand names without a link to it
    for (title,) in conn.execute(
        text("SELECT DISTINCT title FROM activity_sessions WHERE language_code = :l AND content_item_id IS NULL AND title IS NOT NULL AND active_seconds >= :s"),
        {"l": lang, "s": SEEN_SECONDS},
    ):
        if len(key := title_key(title)) >= SAME_TITLE_MIN:
            anywhere.add(key)
    return anywhere, owned


def series_had(conn: Connection, lang: str) -> dict[str, int]:
    """The last part you've had of each numbered series (variety.series_of): the next one follows it."""
    from app.services.taste import owner_of
    from app.services.variety import series_of

    out: dict[str, int] = {}
    rows = conn.execute(
        text(f"SELECT ci.type, ci.title, ci.creator, json_extract(ci.metadata_json, '$.site') FROM content_items ci WHERE ci.language_code = :l AND {SEEN_SQL}"),
        {"l": lang},
    ).all()
    for kind, title, creator, site in rows:
        key, dated, number = series_of(name_key(owner_of(kind, creator, site) or ""), str(title or ""))
        if key and not dated and number is not None:
            out[key] = max(out.get(key, -1), number)
    return out


def without_copies(items: list[dict[str, Any]], seen: tuple[set[str], set[tuple[str, str]]]) -> list[dict[str, Any]]:
    """`items` without second copies of what you've had, or of each other (the first of two stays: give the best first)."""
    from app.services.taste import owner_of

    anywhere, owned = seen
    met: set[str] = set()
    met_owned: set[tuple[str, str]] = set()
    out = []
    for item in items:
        key = title_key(item.get("title") or "")
        pair = (name_key(owner_of(item["type"], item.get("creator"), item.get("site")) or ""), key)
        long = len(key) >= SAME_TITLE_MIN
        if key and (pair in owned or pair in met_owned or (long and (key in anywhere or key in met))):
            continue
        met_owned.add(pair)
        if long:
            met.add(key)
        out.append(item)
    return out


def unfinished(conn: Connection, lang: str, limit: int = CONTINUE_MAX) -> list[int]:
    """What you're in the middle of, the latest first: started here, not finished, and not left alone for too long."""
    rows = conn.execute(
        text(
            "SELECT * FROM (SELECT ci.id, ci.type, MAX(COALESCE(ci.last_opened_at, ''), COALESCE((SELECT MAX(COALESCE(s.ended_at, s.started_at)) "
            "FROM activity_sessions s WHERE s.content_item_id = ci.id), '')) AS at FROM content_items ci WHERE ci.language_code = :l "
            f"AND ci.status NOT IN ('finished', 'dismissed', 'archived', 'abandoned') AND COALESCE(ci.progress, 0) < 0.9 AND {SEEN_SQL} "
            "AND COALESCE(json_extract(ci.metadata_json, '$.opinion'), '') <> 'dislike' "
            "AND NOT EXISTS (SELECT 1 FROM activity_sessions i WHERE i.content_item_id = ci.id AND i.tracking = 'import')) "
            "WHERE at <> '' ORDER BY at DESC, id DESC LIMIT 60"
        ),
        {"l": lang},
    ).all()
    now = utc_now()
    fresh = [i for i, kind, at in rows if now - from_iso(at) <= timedelta(days=CONTINUE_DAYS.get(kind, CONTINUE_DEFAULT_DAYS))]
    return fresh[:limit]


# ------------------------------------------------------------------ what was offered


def record(conn: Connection, item_ids: list[int], offered: dict[int, dict[str, Any]], surface: str = "") -> None:
    """These cards were on screen: keep what the ranking knew of each (`offered`)."""
    now = to_iso(utc_now())
    for item_id in item_ids:
        found = offered.get(item_id)
        if not found:
            continue
        conn.execute(
            text("INSERT INTO suggestion_log (language_code, content_item_id, shown_at, surface, place, offered_json) "
                 "VALUES (:l, :i, :t, :s, :p, :o)"),
            {"l": found["lang"], "i": item_id, "t": now, "s": surface[:20], "p": found.get("place"), "o": json.dumps(found["parts"], separators=(",", ":"))},
        )


def prune(conn: Connection) -> None:
    conn.execute(text("DELETE FROM suggestion_log WHERE shown_at < :t"), {"t": to_iso(utc_now() - timedelta(days=KEEP_DAYS))})


def lessons(conn: Connection, lang: str) -> list[dict[str, Any]]:
    """What each showing led to: {parts, opened, item, age_days}. Opened counts when it came within a day of the
    showing, and before the card was shown again (then that showing gets the credit)."""
    shown: dict[int, list[tuple[Any, int | None, dict[str, float]]]] = defaultdict(list)
    for item_id, at, place, offered in conn.execute(
        text("SELECT content_item_id, shown_at, place, offered_json FROM suggestion_log WHERE language_code = :l ORDER BY shown_at, id"), {"l": lang}
    ):
        shown[item_id].append((from_iso(at), place, json.loads(offered)))
    if not shown:
        return []
    ids = ",".join(str(int(i)) for i in shown)
    starts: dict[int, list[Any]] = defaultdict(list)
    for item_id, at in conn.execute(
        text(f"SELECT content_item_id, started_at FROM activity_sessions WHERE is_baseline = 0 AND content_item_id IN ({ids}) "
             f"UNION SELECT id, last_opened_at FROM content_items WHERE last_opened_at IS NOT NULL AND id IN ({ids})")
    ):
        starts[item_id].append(from_iso(at))
    now = utc_now()
    out = []
    for item_id, showings in shown.items():
        for n, (at, place, parts) in enumerate(showings):
            until = min(at + ANSWER_WITHIN, showings[n + 1][0] if n + 1 < len(showings) else now + ANSWER_WITHIN)
            opened = any(at - timedelta(minutes=1) <= start < until for start in starts[item_id])
            out.append({"item": item_id, "parts": parts, "place": place, "opened": opened, "age_days": max(0.0, (now - at).total_seconds() / 86400)})
    return out
