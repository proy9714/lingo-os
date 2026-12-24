"""Search inside the texts on your shelves (books, PDFs, articles, saved texts, manga): the paragraphs that say something,
each with the page it's on, so the reader opens there. The phone answers the same request itself the same way
(frontend/src/local/book-search.ts)."""

from __future__ import annotations

import re
from typing import Any

from sqlalchemy import Connection, text

from app.services import reading
from app.services.content import ContentError, chunks_of

TYPES = "('epub', 'pdf', 'article', 'text', 'manga_volume')"
# what's on your shelves: not a suggestion you never opened, nor what you put away
YOURS = (
    f"ci.type IN {TYPES} AND ci.status NOT IN ('dismissed', 'archived') AND (ci.origin != 'scraper' OR ci.last_opened_at IS NOT NULL "
    "OR EXISTS (SELECT 1 FROM activity_sessions s WHERE s.content_item_id = ci.id))"
)
PER_TEXT, TEXTS = 3, 40
BEFORE, AFTER = 50, 90
MOST_PLACES = 20_000


def snippet(paragraph: str, q: str) -> dict[str, str]:
    """The place found, with what stands around it."""
    lower = paragraph.lower()
    # (a few letters change length in lower case: the place can't be shown exactly then, only the paragraph's start)
    at = lower.find(q.lower()) if len(lower) == len(paragraph) else paragraph.find(q)
    if at < 0:
        return {"before": "", "match": "", "after": paragraph[: BEFORE + AFTER] + ("…" if len(paragraph) > BEFORE + AFTER else "")}
    start, end = max(0, at - BEFORE), at + len(q)
    return {
        "before": ("…" if start else "") + paragraph[start:at],
        "match": paragraph[at:end],
        "after": paragraph[end : end + AFTER] + ("…" if end + AFTER < len(paragraph) else ""),
    }


def _matching(q: str) -> tuple[str, dict[str, str]]:
    """The condition on content_chunks c. The index is of three-letter pieces: one or two letters are looked for by
    reading the texts through, in the ways the letters may be written."""
    if len(q) >= 3:
        return "c.id IN (SELECT rowid FROM content_fts WHERE content_fts MATCH :q)", {"q": '"' + q.replace('"', '""') + '"'}
    forms = sorted({q, q.lower(), q.upper(), q.capitalize()})
    params = {f"q{i}": "%" + re.sub(r"([\\%_])", r"\\\1", form) + "%" for i, form in enumerate(forms)}
    return "(" + " OR ".join(f"c.text LIKE :{name} ESCAPE '\\'" for name in params) + ")", params


def _pages_of(conn: Connection, item_id: int, seqs: list[int]) -> dict[int, int]:
    bounds = reading.pages(conn, item_id)
    out, at = {}, 0
    for seq in seqs:  # in order
        while bounds[at]["end"] < seq:
            at += 1
        out[seq] = bounds[at]["n"]
    return out


def search(conn: Connection, q: str, *, lang: str | None = None, item_id: int | None = None, limit: int = 30, offset: int = 0) -> dict[str, Any]:
    """In every text of a language (a few places from each), or in one (all of them, a page at a time)."""
    q = " ".join(q.split())
    if not q:
        raise ContentError("what to look for")
    where, params = _matching(q)
    if item_id is None:
        limit, offset = PER_TEXT, 0
    scope = f"ci.id = :i AND ci.type IN {TYPES}" if item_id is not None else f"ci.language_code = :l AND {YOURS}"
    rows = conn.execute(
        text(
            "SELECT ci.id, ci.type, ci.title, ci.creator, c.seq FROM content_chunks c JOIN content_items ci ON ci.id = c.content_item_id "
            f"WHERE {scope} AND {where} ORDER BY COALESCE(ci.last_opened_at, ci.added_at) DESC, ci.id DESC, c.seq LIMIT {MOST_PLACES}"
        ),
        {**params, "i": item_id} if item_id is not None else {**params, "l": lang},
    ).all()
    found: dict[int, dict[str, Any]] = {}
    places: dict[int, list[int]] = {}
    for found_id, kind, title, creator, seq in rows:
        found.setdefault(found_id, {"id": found_id, "type": kind, "title": title, "creator": creator})
        places.setdefault(found_id, []).append(seq)
    items = []
    for found_id, item in list(found.items())[:TEXTS]:
        shown = places[found_id][offset : offset + limit]
        chunks = {c["seq"]: c for c in chunks_of(conn, found_id)}
        pages = {} if item["type"] == "manga_volume" else _pages_of(conn, found_id, shown)
        hits = []
        for seq in shown:
            locator = chunks[seq]["locator"].split("|", 1)[0]
            page = int(locator.split(":")[1][1:]) if item["type"] == "manga_volume" else pages[seq]
            hits.append({"page": page, "seq": seq, "locator": locator, **snippet(chunks[seq]["text"], q)})
        items.append({"item": item, "total": len(places[found_id]), "hits": hits})
    more = item_id is not None and offset + limit < len(rows)
    return {"q": q, "total": len(rows), "items": items, "next_offset": offset + limit if more else None}
