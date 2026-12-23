"""What the phone's light engine needs from the computer besides the change log (docs/SYNC.md, phase 4).

The phone works out your level, your starting estimate, how well you know a word and how hard a text is itself
(frontend/src/local/engine.ts). Two things it can't make on its own come from the computer as packs, fetched while
syncing and kept on the phone, each with a version so an unchanged one isn't sent again:

* ``ranks.<lang>``        the frequency list (the 50,000 commonest words, commonest first): a word's rank;
* ``suggestions.<lang>``  what the computer measured: every item's level score, and what its words say (how many new
                          ones it teaches, which fading ones it brings back, how close it is to what you enjoyed, how
                          fast it's spoken, what it's about). The phone ranks with them itself (frontend/src/local/
                          ranking.ts), as it has the words only of what it analysed. The computer's own order comes
                          along for older versions of the app, which show it as it is.
"""

from __future__ import annotations

import hashlib
import json
from functools import lru_cache
from typing import Any

from sqlalchemy import Connection, text

from app.config import AppConfig

FEED_DEPTH = 300  # suggestions kept per shelf
NAMES = ("ranks", "suggestions")


def _version(body: Any) -> str:
    return hashlib.sha1(json.dumps(body, sort_keys=True, ensure_ascii=False).encode()).hexdigest()[:16]


@lru_cache(maxsize=None)
def ranks(lang: str) -> dict[str, Any]:
    from app.languages.frequency import top_words

    words = list(top_words(lang))
    return {"version": _version(words), "body": {"words": words}}


SCORE_COLUMNS = ("coverage", "expected_unknown", "unknown_density", "i1_score", "band", "estimated", "profile_version")


WORD_COLUMNS = ("speech_wpm", "subject", "learn", "need", "faded", "learning_words", "topic", "because", "copy")


def _of_words(conn: Connection, lang: str, gids: dict[int, str]) -> list[list[Any]]:
    """What the ranking on the phone needs to know of each item's words: [gid, *WORD_COLUMNS]."""
    from app.services import recommend, subjects

    ranking = recommend._current(conn, lang, None)
    said = subjects.of_measured(conn, lang)
    speeds = dict(
        conn.execute(
            text("SELECT ca.content_item_id, ca.speech_wpm FROM content_analysis ca JOIN content_items ci ON ci.id = ca.content_item_id "
                 "WHERE ci.language_code = :l AND ca.speech_wpm > 0"), {"l": lang}
        ).all()
    )
    copies = set(ranking.ctx.get("copies") or [])
    found = {i["id"]: i for i in ranking.everything}
    rows = []
    for item_id in sorted({*speeds, *said, *copies, *(i for i, item in found.items() if not item["estimated"])}):
        if not gids.get(item_id):
            continue
        item = found.get(item_id) or {}
        learn = item.get("_learn")
        rows.append([
            gids[item_id], round(speeds[item_id], 1) if item_id in speeds else None, said.get(item_id),
            None if learn is None else round(learn, 5), round(item.get("_need") or 0, 4), item.get("_due_words") or 0,
            item.get("learning_words") or 0, item.get("_topic") or 0, item.get("_because"), int(item_id in copies),
        ])
    return rows


def suggestions(conn: Connection, lang: str) -> dict[str, Any]:
    """Every item's level score, and the computer's ranking: each shelf's first FEED_DEPTH suggestions and Up next,
    as presented (reasons and all). Items are named by their global id, as row numbers may differ on the phone."""
    from app.services import recommend

    scores = [
        list(row)
        for row in conn.execute(
            text(
                "SELECT ci.gid, cs.coverage, cs.expected_unknown, cs.unknown_density, cs.i1_score, cs.band, cs.estimated, "
                "cs.profile_version FROM content_scores cs JOIN content_items ci ON ci.id = cs.content_item_id "
                "WHERE ci.language_code = :l AND ci.gid IS NOT NULL ORDER BY ci.gid"
            ),
            {"l": lang},
        ).all()
    ]
    gids = dict(conn.execute(text("SELECT id, gid FROM content_items WHERE language_code = :l"), {"l": lang}).all())
    presented: dict[str, dict[str, Any]] = {}

    def keep(items: list[dict[str, Any]]) -> list[str]:
        out = []
        for item in items:
            gid = gids.get(item["id"])
            if gid:
                presented[gid] = item
                out.append(gid)
        return out

    shelves = {shelf: keep(recommend.feed(conn, lang, shelf, 0, FEED_DEPTH)["items"]) for shelf in ("watch", "listen", "read")}
    up_next = keep(recommend.up_next(conn, lang, 24)["picks"])
    body = {"columns": ["gid", *SCORE_COLUMNS], "scores": scores, "shelves": shelves, "up_next": up_next, "items": presented,
            "word_columns": ["gid", *WORD_COLUMNS], "words": _of_words(conn, lang, gids)}
    return {"version": _version(body), "body": body}


def packs(cfg: AppConfig, conn: Connection, dict_conn: Connection, lang: str, have: dict[str, str]) -> dict[str, Any]:
    """The packs for one language the phone doesn't have yet: {name: {version, body} or None (unchanged or none)}."""
    out: dict[str, Any] = {}
    makers = {
        "ranks": lambda: ranks(lang),
        "suggestions": lambda: suggestions(conn, lang),
    }
    for name, make in makers.items():
        try:
            pack = make()
        except Exception:  # noqa: BLE001 - a pack that can't be made now (no word list yet …) is asked for next time
            pack = None
        if pack is None:
            out[name] = {"version": None, "body": None}
        elif have.get(name) == pack["version"]:
            out[name] = None  # unchanged
        else:
            out[name] = pack
    return out


def all_packs(cfg: AppConfig, conn: Connection) -> dict[str, dict[str, Any]]:
    """Every pack for every language you're learning, as sync files and the shared folder carry them to a phone that
    syncs without Wi-Fi: {lang: {name: {version, body}}}. A pack that can't be made now is left out."""
    from app.db.engine import make_engine

    langs = [str(r[0]) for r in conn.execute(text("SELECT code FROM languages WHERE enabled = 1 ORDER BY position"))]
    if not langs:
        return {}
    out: dict[str, dict[str, Any]] = {}
    dict_engine = make_engine(cfg.dict_db_path)
    try:
        with dict_engine.connect() as dict_conn:
            for lang in langs:
                made = {name: pack for name, pack in packs(cfg, conn, dict_conn, lang, {}).items() if pack and pack.get("version")}
                if made:
                    out[lang] = made
    finally:
        dict_engine.dispose()
    return out


def pack_versions(made: dict[str, dict[str, Any]]) -> dict[str, dict[str, str]]:
    return {lang: {name: str(p["version"]) for name, p in packs_.items()} for lang, packs_ in made.items()}
