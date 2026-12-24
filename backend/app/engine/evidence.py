"""Layer 2 of the level estimate (ARCHITECTURE §6.11): what you watched and read, and how comfortable you were with it.

Each video, episode or text you got through says roughly how many words you know: enough for 85% of what's in it. Your
difficulty ratings correct that: "very easy" means you know clearly more words than it needs, "very hard" fewer. Rated
items count double and unrated ones for less (having watched something doesn't say you understood it), recent ones more
than old ones. The app's best guess of your level is
the typical item's figure, blended with where you started (blend_with_start)."""

from __future__ import annotations

import math
import re
from collections import defaultdict
from datetime import date
from itertools import islice
from threading import Lock
from typing import Any

from sqlalchemy import Connection, bindparam, text

# How many times you went through each item: every session counts the share of the item it covered (60 seconds of a
# 40-minute video is 1/40 of a watch, not a whole one), so words "heard" follow what you actually heard or read.
# Reading length is estimated at 150 words a minute; an item of unknown length counts a session as 10 minutes.
WATCHES = (
    "SELECT s.content_item_id, SUM(MIN(1.0, s.active_seconds * 1.0 / COALESCE(NULLIF(ci.duration_sec, 0), "
    "NULLIF(ci.word_count, 0) * 0.4, 600))) AS watches, SUM(s.active_seconds) AS seconds FROM activity_sessions s "
    "JOIN content_items ci ON ci.id = s.content_item_id WHERE s.is_baseline = 0 GROUP BY s.content_item_id"
)
# Not the 90-95% often quoted for comfortable understanding: that counts every name and rare compound, so on real captions
# beginner videos (titled A1 or A2) come out needing 5,000 words. At 85% content labelled A2 and B1 needs about 2,000,
# which is what those levels mean (`lingo level check` measures it on your own library).
COVERAGE_TARGET = 0.85
UNRANKED = 100_000  # the rank given to a word outside the frequency list
# how your vocabulary compares with what an item needs, by how it felt: 1 very easy … 3 comfortable … 5 very hard
COMFORT = {1: 1.5, 2: 1.2, 3: 1.0, 4: 0.8, 5: 0.6}
RATED_WEIGHT = 2.0  # an item you rated counts for this much, against 1 for one you only watched
UNRATED_SHARE = 0.4  # as evidence that the estimate can be trusted, an unrated item is worth this much of a rated one
SUBSTANTIAL = 0.3  # an unrated item counts once you got through this much of it: one you gave up on says little
RECENCY_DAYS = 120.0  # an item's weight halves for every so many days before the latest one
UNRATED_MAX = 8.0  # and however many there are, they never count for more than this
MIN_ITEMS = 1.5  # below this much evidence (two ratings, say) the estimate stays where you started
BLEND_HALF = 15.0  # with this much evidence your content decides half of the estimate
MAX_BLEND = 0.75


def heard_for(conn: Connection, lang: str, lemmas: list[str]) -> dict[tuple[str, str], int]:
    """How many times each (lemma, reading) was heard across everything you watched."""
    if not lemmas:
        return {}
    rows = conn.execute(
        text(
            f"WITH w AS MATERIALIZED ({WATCHES}) "
            "SELECT l.lemma, l.reading, SUM(cl.count * w.watches) FROM lexemes l JOIN content_lemmas cl ON cl.lexeme_id = l.id "
            "JOIN w ON w.content_item_id = cl.content_item_id "
            "WHERE l.language_code = :l AND l.lemma IN :lemmas GROUP BY l.id"
        ).bindparams(bindparam("lemmas", expanding=True)),
        {"l": lang, "lemmas": list(set(lemmas))},
    ).all()
    return {(lemma, reading): int(heard) for lemma, reading, heard in rows}


def sample_running_words(conn: Connection, item_id: int) -> int:
    """Running words in the analysed text. For a sampled book this is the sample, matching content_lemmas."""
    row = conn.execute(
        text(
            "SELECT ci.word_count, COALESCE(ca.sample_ratio, 1) FROM content_items ci "
            "LEFT JOIN content_analysis ca ON ca.content_item_id = ci.id WHERE ci.id = :id"
        ),
        {"id": item_id},
    ).first()
    if not row or not row[0]:
        return 0
    return int(round(row[0] * min(1.0, row[1] or 1.0)))


def vocabulary_for_coverage(conn: Connection, item_id: int, target: float = COVERAGE_TARGET) -> int | None:
    """Smallest N such that knowing the N most frequent words covers `target` of this item's running words.

    Function words, names and numbers count as covered, the same rule the item scores use.
    """
    rows = conn.execute(
        text(
            "SELECT COALESCE(l.freq_rank, 100000), cl.count FROM content_lemmas cl JOIN lexemes l ON l.id = cl.lexeme_id "
            "WHERE cl.content_item_id = :id ORDER BY 1"
        ),
        {"id": item_id},
    ).all()
    return _needed(rows, sample_running_words(conn, item_id), target)


def _needed(rows: list[tuple[int, int]], running: int, target: float = COVERAGE_TARGET) -> int | None:
    """`rows`: (rank, count) of an item's words, most frequent word first."""
    content = sum(count for _, count in rows)
    if content < 50:
        return None
    others = max(0, running - content)
    total = content + others
    covered = others
    if covered / total >= target:
        return 0
    for rank, count in rows:
        covered += count
        if covered / total >= target:
            return int(rank)
    return None


# What each item needs depends only on its own words, so it's worked out once per analysis of that item.
_NEEDS: dict[tuple[str, int], tuple[tuple, int | None]] = {}
# The whole answer, until something you watched or an analysis changes.
_EVIDENCE: dict[tuple[str, str], tuple[tuple, dict[str, Any]]] = {}
_LOCK = Lock()


def _needs_of(conn: Connection, item_ids: list[int]) -> dict[int, int | None]:
    """vocabulary_for_coverage() for many items, in one query for all that aren't known yet."""
    db = str(conn.engine.url)
    out: dict[int, int | None] = {}
    versions: dict[int, tuple] = {}
    for start in range(0, len(item_ids), 500):
        chunk = item_ids[start : start + 500]
        for item_id, words, ratio, at in conn.execute(
            text(
                "SELECT ci.id, ci.word_count, COALESCE(ca.sample_ratio, 1), ca.analyzed_at FROM content_items ci "
                f"LEFT JOIN content_analysis ca ON ca.content_item_id = ci.id WHERE ci.id IN ({','.join(str(int(i)) for i in chunk)})"
            )
        ).all():
            versions[item_id] = (words, ratio, at)
    missing = []
    for item_id in item_ids:
        known = _NEEDS.get((db, item_id))
        if known and known[0] == versions.get(item_id):
            out[item_id] = known[1]
        else:
            missing.append(item_id)
    for start in range(0, len(missing), 100):
        chunk = missing[start : start + 100]
        words_of: dict[int, list[tuple[int, int]]] = defaultdict(list)
        for item_id, rank, count in conn.execute(
            text(
                "SELECT cl.content_item_id, COALESCE(l.freq_rank, 100000), cl.count FROM content_lemmas cl "
                f"JOIN lexemes l ON l.id = cl.lexeme_id WHERE cl.content_item_id IN ({','.join(str(int(i)) for i in chunk)})"
            )
        ):
            words_of[item_id].append((rank, count))
        for item_id in chunk:
            words, ratio, _at = versions.get(item_id) or (None, 1, None)
            running = int(round(words * min(1.0, ratio or 1.0))) if words else 0
            out[item_id] = _needed(sorted(words_of.get(item_id, [])), running)
            _NEEDS[(db, item_id)] = (versions.get(item_id), out[item_id])
    if len(_NEEDS) > 50_000:
        for key in list(islice(_NEEDS, 25_000)):
            _NEEDS.pop(key, None)
    return out


def content_evidence(conn: Connection, lang: str) -> dict[str, Any]:
    version = tuple(
        conn.execute(
            text(
                "SELECT (SELECT COUNT(*) FROM activity_sessions), (SELECT MAX(id) FROM activity_sessions), "
                "(SELECT SUM(active_seconds) FROM activity_sessions WHERE is_baseline = 0), "
                "(SELECT COUNT(content_item_id) FROM activity_sessions), "
                "(SELECT COUNT(*) FROM content_analysis), (SELECT MAX(analyzed_at) FROM content_analysis), "
                "(SELECT COUNT(*) FROM content_lemmas WHERE content_item_id = (SELECT MAX(content_item_id) FROM activity_sessions)), "
                "(SELECT COUNT(*) FROM content_items WHERE language_code = :l), "
                "(SELECT TOTAL(duration_sec) + TOTAL(word_count) FROM content_items WHERE language_code = :l), "
                "(SELECT TOTAL(perceived_difficulty * id) FROM content_items WHERE language_code = :l AND perceived_difficulty IS NOT NULL), "
                "(SELECT COUNT(*) FROM content_items WHERE language_code = :l AND status = 'finished')"
            ),
            {"l": lang},
        ).one()
    )
    key = (str(conn.engine.url), lang)
    with _LOCK:
        known = _EVIDENCE.get(key)
    if known and known[0] == version:
        return dict(known[1])
    found = _measure_evidence(conn, lang)
    with _LOCK:
        _EVIDENCE[key] = (version, found)
    return dict(found)


def _measure_evidence(conn: Connection, lang: str) -> dict[str, Any]:
    watched = conn.execute(
        text(
            f"SELECT ci.id, w.watches, w.seconds, ca.token_count FROM content_items ci JOIN ({WATCHES}) w "
            "ON w.content_item_id = ci.id LEFT JOIN content_analysis ca ON ca.content_item_id = ci.id "
            "WHERE ci.language_code = :l"
        ),
        {"l": lang},
    ).all()
    analysed = [r for r in watched if r[3]]
    heard_rows = conn.execute(
        text(
            # CROSS JOIN fixes the order: from what you watched to its words, not from every word in the language
            f"SELECT SUM(cl.count * w.watches) AS heard FROM ({WATCHES}) w CROSS JOIN content_lemmas cl "
            "ON cl.content_item_id = w.content_item_id CROSS JOIN lexemes l ON l.id = cl.lexeme_id "
            "WHERE l.language_code = :l GROUP BY cl.lexeme_id"
        ),
        {"l": lang},
    ).all()
    heard = [int(r[0]) for r in heard_rows]

    comfort = comfort_items(conn, lang)
    rated = sum(1 for c in comfort if c["rating"])
    return {
        "videos_watched": len(watched),
        "videos_analysed": len(analysed),
        "content_words_heard": int(sum(r[3] * r[1] for r in analysed)),
        "lemmas_heard": len(heard),
        "lemmas_heard_10_plus": sum(1 for h in heard if h >= 10),
        "lemmas_heard_3_to_9": sum(1 for h in heard if 3 <= h < 10),
        "vocabulary_needed": comfortable_vocabulary(comfort),
        "items_used": len(comfort),
        "items_rated": rated,
        "coverage_target": COVERAGE_TARGET,
    }


def comfort_items(conn: Connection, lang: str) -> list[dict[str, Any]]:
    """The analysed items that say something about your level: the ones you rated, and the ones you got through."""
    rows = conn.execute(
        text(
            f"SELECT ci.id, COALESCE(w.watches, 0), COALESCE(w.seconds, 0), ci.perceived_difficulty, ci.status, "
            "COALESCE(ci.duration_sec, ci.word_count * 0.4, 600), "
            "COALESCE((SELECT MAX(s.started_at) FROM activity_sessions s WHERE s.content_item_id = ci.id), "
            "json_extract(ci.metadata_json, '$.rated_at'), ci.added_at), ci.type "
            f"FROM content_items ci JOIN content_analysis ca ON ca.content_item_id = ci.id LEFT JOIN ({WATCHES}) w "
            "ON w.content_item_id = ci.id WHERE ci.language_code = :l AND ca.token_count > 0 "
            "AND (ci.perceived_difficulty IS NOT NULL OR w.watches IS NOT NULL) ORDER BY ci.id"
        ),
        {"l": lang},
    ).all()
    used = [r for r in rows if r[3] or r[4] == "finished" or r[1] >= SUBSTANTIAL]
    needs = _needs_of(conn, [r[0] for r in used])
    return [
        {"need": needs[r[0]], "rating": r[3], "seconds": float(r[2] or r[5] or 600), "at": str(r[6])[:10], "kind": r[7]}
        for r in used if 0 < (needs.get(r[0]) or 0) < UNRANKED  # it needs a word with no rank: no telling how many
    ]


def explain(conn: Connection, lang: str) -> list[dict[str, Any]]:
    """What the items behind the guess need, by kind and how they felt: the spread of the words each needs."""
    items = comfort_items(conn, lang)
    out = []
    for key in sorted({(i["kind"], i["rating"] or 0) for i in items}):
        group = [i for i in items if (i["kind"], i["rating"] or 0) == key]
        needs = sorted(i["need"] for i in group)
        out.append({
            "kind": key[0], "rating": key[1] or None, "items": len(group), "hours": round(sum(i["seconds"] for i in group) / 3600, 1),
            "words_needed": [needs[int((len(needs) - 1) * q)] for q in (0.1, 0.25, 0.5, 0.75, 0.9)],
        })
    return out


_NAMES_LEVEL = re.compile(r"(?<![A-Za-z0-9])(A1|A2|B1|B2|C1|C2|N5|N4|N3|N2|N1)(?![A-Za-z0-9])")


def labelled_needs(conn: Connection, targets: tuple[float, ...] = (0.8, 0.85, 0.9)) -> list[dict[str, Any]]:
    """For content whose title names exactly one level: the middle number of words that cover each share of it."""
    found: dict[tuple[str, str], list[int]] = defaultdict(list)
    for item_id, lang, title in conn.execute(
        text("SELECT ci.id, ci.language_code, ci.title FROM content_items ci JOIN content_analysis ca ON ca.content_item_id = ci.id "
             "WHERE ca.token_count > 0")
    ):
        names = set(_NAMES_LEVEL.findall(title or ""))
        if len(names) == 1:
            found[(lang, names.pop())].append(item_id)
    out = []
    for (lang, level), ids in sorted(found.items()):
        row: dict[str, Any] = {"language": lang, "level": level, "items": len(ids)}
        for target in targets:
            needs = sorted(n for i in ids if (n := vocabulary_for_coverage(conn, i, target)) is not None)
            row[f"words_for_{round(target * 100)}"] = [needs[int((len(needs) - 1) * q)] for q in (0.25, 0.5, 0.75)] if needs else None
        out.append(row)
    return out


def comfortable_vocabulary(items: list[dict[str, Any]]) -> int | None:
    """The vocabulary at which the content you've been through is comfortable: the weighted middle of what each item
    says. `items`: need (words for COVERAGE_TARGET of it), rating (1–5 or None), seconds spent, at (YYYY-MM-DD)."""
    if not items:
        return None
    latest = date.fromisoformat(max(i["at"] for i in items))
    values = []
    for item in items:
        age = (latest - date.fromisoformat(item["at"])).days
        weight = max(60.0, item["seconds"]) * (RATED_WEIGHT if item["rating"] else 1.0) * 0.5 ** (age / RECENCY_DAYS)
        values.append((round(item["need"] * COMFORT.get(item["rating"], 1.0)), weight))
    return _weighted_median(values)


def _weighted_median(values: list[tuple[int, float]]) -> int | None:
    if not values:
        return None
    values.sort()
    total = sum(w or 1 for _, w in values)
    running = 0.0
    for value, weight in values:
        running += weight or 1
        if running >= total / 2:
            return value
    return values[-1][0]


def blend_with_start(start_words: float, evidence: dict[str, Any]) -> tuple[float, float]:
    """Where you started, moved toward the vocabulary your content points to; more so the more of it there is.
    Returns (words, confidence)."""
    need = evidence.get("vocabulary_needed")
    rated = evidence.get("items_rated", 0)
    amount = rated + min(UNRATED_MAX, UNRATED_SHARE * (evidence.get("items_used", 0) - rated))
    if not need or amount < MIN_ITEMS:
        return start_words, 0.2
    weight = min(MAX_BLEND, amount / (amount + BLEND_HALF))
    words = math.exp((1 - weight) * math.log(start_words) + weight * math.log(need))
    return words, round(0.2 + 0.25 * weight / MAX_BLEND, 3)
