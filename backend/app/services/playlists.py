"""YouTube playlists: open one to see its videos in order, save a whole one to Watch later or to Favourites, take it off.

A saved playlist is a `collections` row (kind youtube_playlist; metadata: playlist_id, saved_at, count, lists). `lists`
says which lists it's on: "later" (Watch later), "favourites" (Favourites) or both; a playlist saved before Favourites
existed has no `lists` and is on Watch later. Each of its videos is a content item whose metadata `playlists` maps the
playlist's id to the video's place in it (from 1), so a video in two saved playlists belongs to both. Saving a single
video for later (metadata saved_at) is separate: Watch later lists those one by one and each saved playlist once, with
how far you've got through it; Favourites lists the favourite playlists the same way.

Saving reads the whole playlist from YouTube (up to MAX_SAVE videos) and stores its videos at once, so the playlist
opens without the network afterwards; the levels of the next videos you'll watch (MEASURE_AHEAD of each saved
playlist) are then checked in the background (jobs/playlists.py). Taking a playlist off leaves alone every video you
opened, watched or saved on its own; the others go back to being plain suggestions. Taking it off one list while it's
on the other only changes `lists`: its videos stay.
"""

from __future__ import annotations

import json
import threading
import time
from typing import Any

from sqlalchemy import Connection, text

from app.ingest import youtube
from app.services import content
from app.timeutil import to_iso, utc_now

PAGE = 50
MAX_SAVE = 1000
MEASURE_AHEAD = 24
LISTS = ("later", "favourites")  # Watch later, Favourites
CACHE_SECONDS = 10 * 60

_CACHE: dict[tuple[str, str, int, int], tuple[float, tuple[youtube.Playlist, list[tuple[int, youtube.Listing]]]]] = {}
_CACHE_LOCK = threading.Lock()


class PlaylistError(RuntimeError):
    pass


def _check(playlist_id: str) -> str:
    if not youtube.PLAYLIST_ID.match(playlist_id or ""):
        raise PlaylistError("That isn't a YouTube playlist that can be opened here.")
    return playlist_id


def member_path(playlist_id: str) -> str:
    """The JSON path of a video's place in this playlist (the id is checked first: it goes into the path)."""
    return f'$.playlists."{_check(playlist_id)}"'


def url_of(playlist_id: str) -> str:
    return f"https://www.youtube.com/playlist?list={playlist_id}"


def lists_of(meta: dict[str, Any]) -> list[str]:
    """The lists a saved playlist is on, in LISTS order (one saved before Favourites existed is on Watch later)."""
    if not meta.get("saved_at"):
        return []
    on = set(meta.get("lists", ["later"]) or [])
    return [name for name in LISTS if name in on]


def _check_list(name: str) -> str:
    if name not in LISTS:
        raise PlaylistError(f"Unknown list '{name}': use one of {', '.join(LISTS)}.")
    return name


# ------------------------------------------------------------------ reading from YouTube


def fetch(lang: str, playlist_id: str, offset: int, limit: int) -> tuple[youtube.Playlist, list[tuple[int, youtube.Listing]]]:
    """A page of the playlist from YouTube, kept for a few minutes (scrolling back and forth asks once)."""
    key = (lang, playlist_id, offset, limit)
    with _CACHE_LOCK:
        hit = _CACHE.get(key)
        if hit and time.time() - hit[0] < CACHE_SECONDS:
            return hit[1]
    found = youtube.playlist(playlist_id, limit, offset + 1, lang=lang)
    with _CACHE_LOCK:
        if len(_CACHE) > 200:
            _CACHE.clear()
        _CACHE[key] = (time.time(), found)
    return found


# ------------------------------------------------------------------ the saved playlists


def saved_row(conn: Connection, lang: str, playlist_id: str) -> dict[str, Any] | None:
    row = conn.execute(
        text(
            "SELECT id, title, creator, source_url, metadata_json FROM collections WHERE language_code = :l "
            "AND kind = 'youtube_playlist' AND json_extract(metadata_json, '$.playlist_id') = :p "
            "AND json_extract(metadata_json, '$.saved_at') IS NOT NULL ORDER BY id LIMIT 1"
        ),
        {"l": lang, "p": playlist_id},
    ).first()
    if not row:
        return None
    return {"id": row[0], "title": row[1], "channel": row[2], "url": row[3], "metadata": json.loads(row[4] or "{}")}


def saved_lists(conn: Connection, lang: str, playlist_ids: list[str]) -> dict[str, list[str]]:
    """Which of these playlists you've saved, and on which lists (search marks them)."""
    if not playlist_ids:
        return {}
    marks = ",".join(f":p{n}" for n in range(len(playlist_ids)))
    rows = conn.execute(
        text(
            "SELECT json_extract(metadata_json, '$.playlist_id'), metadata_json FROM collections WHERE language_code = :l "
            f"AND kind = 'youtube_playlist' AND json_extract(metadata_json, '$.saved_at') IS NOT NULL "
            f"AND json_extract(metadata_json, '$.playlist_id') IN ({marks})"
        ),
        {"l": lang, **{f"p{n}": p for n, p in enumerate(playlist_ids)}},
    ).all()
    return {r[0]: lists_of(json.loads(r[1] or "{}")) for r in rows}


def _entry(index: int, video_id: str, title: str, channel: str | None, duration: int | None,
           item: dict[str, Any] | None) -> dict[str, Any]:
    entry: dict[str, Any] = {
        "index": index, "video_id": video_id, "title": title, "channel": channel, "duration_sec": duration, "item": None,
    }
    if item is not None:
        meta = item["metadata"] or {}
        entry["item"] = {
            "id": item["id"], "coverage": item["coverage"], "band": item["band"], "estimated": bool(item["estimated"]),
            "expected_unknown": item["expected_unknown"], "watched": bool(item["watched"]), "progress": item["progress"] or 0,
            "transcript_kind": item["transcript_kind"], "captions": meta.get("captions"), "later": bool(meta.get("saved_at")),
        }
    return entry


def _items(conn: Connection, where: str, params: dict[str, Any], tail: str = "") -> list[dict[str, Any]]:
    rows = conn.execute(
        text(f"SELECT {content._ITEM_COLUMNS}, {content.WATCHED_SQL} {content._ITEM_FROM} WHERE {where} {tail}"), params
    ).all()
    out = []
    for row in rows:
        item = content._item(row[:-1])
        item["watched"] = bool(row[-1])
        out.append(item)
    return out


def page(conn: Connection, lang: str, playlist_id: str, offset: int = 0, limit: int = PAGE,
         after: int | None = None) -> dict[str, Any]:
    """The playlist's title, channel and size, and its videos offset … offset + limit - 1 in order, each with its level
    and whether you've watched it when known; `after` (a place in the playlist) starts at the videos after it instead
    (the player's "next in this playlist"). A saved playlist is read from the app (no network); another from YouTube."""
    _check(playlist_id)
    saved = saved_row(conn, lang, playlist_id)
    if saved:
        path = member_path(playlist_id)
        total = conn.execute(
            text("SELECT COUNT(*) FROM content_items WHERE json_extract(metadata_json, :path) IS NOT NULL"), {"path": path}
        ).scalar_one()
        if after is not None:
            offset = conn.execute(
                text("SELECT COUNT(*) FROM content_items WHERE json_extract(metadata_json, :path) <= :after"),
                {"path": path, "after": after},
            ).scalar_one()
        items = _items(
            conn, "json_extract(ci.metadata_json, :path) IS NOT NULL", {"path": path, "n": limit, "o": offset},
            "ORDER BY json_extract(ci.metadata_json, :path), ci.id LIMIT :n OFFSET :o",
        )
        meta = saved["metadata"]
        entries = [
            _entry(int(i["metadata"]["playlists"][playlist_id]), i["external_id"], i["title"], i["creator"], i["duration_sec"], i)
            for i in items
        ]
        head = {
            "title": saved["title"], "channel": saved["channel"], "channel_url": meta.get("channel_url"),
            "count": meta.get("count") or total, "thumbnail_video": meta.get("thumbnail_video"),
        }
        more = offset + len(entries) < total
    else:
        if after is not None:
            offset = after  # YouTube's places count from 1: the videos after place n start at offset n
        found, videos = fetch(lang, playlist_id, offset, limit)
        known = {}
        if videos:
            marks = ",".join(f":v{n}" for n in range(len(videos)))
            known = {
                i["external_id"]: i
                for i in _items(
                    conn, f"ci.source = 'youtube' AND ci.external_id IN ({marks})",
                    {f"v{n}": v.video_id for n, (_, v) in enumerate(videos)},
                )
            }
        entries = [_entry(index, v.video_id, v.title, v.channel, v.duration, known.get(v.video_id)) for index, v in videos]
        head = {
            "title": found.title, "channel": found.channel, "channel_url": found.channel_url, "count": found.count,
            "thumbnail_video": found.thumbnail_video,
        }
        # private and deleted videos keep their places, so the places say how far the list has got
        last_index = videos[-1][0] if videos else offset
        more = bool(videos) and (last_index < found.count if found.count else len(videos) >= limit)
    measuring = bool(saved) and bool(to_measure(conn, lang, playlist_id))
    if measuring:  # e.g. you've watched on and the next ones aren't checked yet: check them (a running check takes them)
        from app.jobs.runner import enqueue

        enqueue(conn, "fetch_subtitles", {"lang": lang}, lane="net")
    return {
        "playlist_id": playlist_id, "url": url_of(playlist_id), **head, "saved": saved is not None,
        "lists": lists_of(saved["metadata"]) if saved else [],
        "saved_at": saved["metadata"].get("saved_at") if saved else None,
        "summary": summary(conn, playlist_id) if saved else None,
        "measuring": measuring, "entries": entries, "offset": offset, "more": more,
    }


def summary(conn: Connection, playlist_id: str) -> dict[str, Any]:
    """How far you've got through a saved playlist, what you'd watch next, and its level so far."""
    path = member_path(playlist_id)
    member = "json_extract(ci.metadata_json, :path) IS NOT NULL"
    total, watched, measured, coverage = conn.execute(
        text(
            f"SELECT COUNT(*), COALESCE(SUM({content.WATCHED_SQL}), 0), COUNT(cs.coverage), AVG(cs.coverage) "
            f"FROM content_items ci LEFT JOIN content_scores cs ON cs.content_item_id = ci.id AND cs.estimated = 0 WHERE {member}"
        ),
        {"path": path},
    ).one()
    bands = dict(
        conn.execute(
            text(
                f"SELECT cs.band, COUNT(*) FROM content_items ci JOIN content_scores cs ON cs.content_item_id = ci.id "
                f"WHERE {member} AND cs.estimated = 0 AND cs.band IS NOT NULL GROUP BY cs.band"
            ),
            {"path": path},
        ).all()
    )
    upcoming = _items(conn, f"{member} AND NOT {content.WATCHED_SQL}", {"path": path},
                      "ORDER BY json_extract(ci.metadata_json, :path), ci.id LIMIT 1")
    nxt = None
    if upcoming:
        item = upcoming[0]
        nxt = {"id": item["id"], "title": item["title"], "video_id": item["external_id"], "index": item["metadata"]["playlists"][playlist_id],
               "progress": item["progress"] or 0}
    return {
        "videos": total, "watched": watched, "measured": measured,
        "coverage": round(coverage, 4) if coverage is not None else None, "bands": bands, "next": nxt,
    }


def saved_list(conn: Connection, lang: str, list_name: str | None = None) -> list[dict[str, Any]]:
    """Your saved playlists (those on `list_name` when given), most recently saved first, each with how far you've got
    through it."""
    if list_name is not None:
        _check_list(list_name)
    rows = conn.execute(
        text(
            "SELECT id, title, creator, metadata_json FROM collections WHERE language_code = :l AND kind = 'youtube_playlist' "
            "AND json_extract(metadata_json, '$.saved_at') IS NOT NULL ORDER BY json_extract(metadata_json, '$.saved_at') DESC, id DESC"
        ),
        {"l": lang},
    ).all()
    out = []
    for _id, title, channel, meta_json in rows:
        meta = json.loads(meta_json or "{}")
        playlist_id = meta.get("playlist_id")
        if not playlist_id or not youtube.PLAYLIST_ID.match(playlist_id):
            continue
        lists = lists_of(meta)
        if list_name is not None and list_name not in lists:
            continue
        out.append({
            "playlist_id": playlist_id, "url": url_of(playlist_id), "title": title, "channel": channel, "lists": lists,
            "count": meta.get("count"), "thumbnail_video": meta.get("thumbnail_video"), "saved_at": meta.get("saved_at"),
            "summary": summary(conn, playlist_id),
        })
    return out


# ------------------------------------------------------------------ saving and taking off


def save(conn: Connection, lang: str, playlist_id: str,
         found: tuple[youtube.Playlist, list[tuple[int, youtube.Listing]]] | None = None,
         list_name: str = "later") -> dict[str, Any]:
    """Save the whole playlist to Watch later, or to Favourites with list_name "favourites" (again, or onto the other
    list: brought up to date with YouTube, keeping when you first saved it). `found` is the playlist as read from
    YouTube; read it before the write starts (fetch_all) so the database isn't held while YouTube answers."""
    path = member_path(playlist_id)
    _check_list(list_name)
    head, videos = found if found is not None else fetch_all(lang, playlist_id)
    if not videos:
        raise PlaylistError("This playlist has no videos that can be watched.")
    now = to_iso(utc_now())
    existing = conn.execute(
        text(
            "SELECT id, metadata_json FROM collections WHERE language_code = :l AND kind = 'youtube_playlist' "
            "AND json_extract(metadata_json, '$.playlist_id') = :p ORDER BY id LIMIT 1"
        ),
        {"l": lang, "p": playlist_id},
    ).first()
    old = json.loads(existing[1] or "{}") if existing else {}
    lists = set(lists_of(old)) | {list_name}
    meta = {
        **old, "playlist_id": playlist_id, "saved_at": old.get("saved_at") or now, "refreshed_at": now,
        "lists": [name for name in LISTS if name in lists],
        "count": head.count or len(videos), "channel_url": head.channel_url,
        "thumbnail_video": head.thumbnail_video or videos[0][1].video_id, "saved_videos": len(videos),
    }
    params = {"l": lang, "t": head.title, "c": head.channel, "u": url_of(playlist_id), "m": json.dumps(meta)}
    if existing:
        conn.execute(text("UPDATE collections SET title = :t, creator = :c, source_url = :u, metadata_json = :m WHERE id = :id"),
                     {**params, "id": existing[0]})
    else:
        conn.execute(
            text("INSERT INTO collections (language_code, kind, title, creator, source_url, metadata_json) "
                 "VALUES (:l, 'youtube_playlist', :t, :c, :u, :m)"),
            params,
        )

    # a video taken out of the playlist on YouTube since it was last saved leaves it here too
    conn.execute(
        text("UPDATE content_items SET metadata_json = json_remove(metadata_json, :path) WHERE json_extract(metadata_json, :path) IS NOT NULL"),
        {"path": path},
    )
    marks = ",".join(f":v{n}" for n in range(len(videos)))
    had = {
        row[0]
        for row in conn.execute(
            text(f"SELECT external_id FROM content_items WHERE source = 'youtube' AND external_id IN ({marks})"),
            {f"v{n}": v.video_id for n, (_, v) in enumerate(videos)},
        )
    }
    for index, video in videos:
        item_id = content.upsert_youtube(conn, lang, video.video_id, title=video.title, channel=video.channel, duration=video.duration)
        conn.execute(
            text(
                "UPDATE content_items SET metadata_json = json_set(metadata_json, :path, :index"
                + (", '$.added_by_playlist', json('true')" if video.video_id not in had else "")
                + "), status = CASE WHEN status = 'candidate' THEN 'library' ELSE status END WHERE id = :id"
            ),
            {"path": path, "index": index, "id": item_id},
        )

    # page() starts checking the next videos' levels in the background
    return {**page(conn, lang, playlist_id, 0, PAGE), "added": sum(1 for _, v in videos if v.video_id not in had)}


def fetch_all(lang: str, playlist_id: str) -> tuple[youtube.Playlist, list[tuple[int, youtube.Listing]]]:
    """The whole playlist from YouTube (its first MAX_SAVE videos), each video once, at its first place."""
    _check(playlist_id)
    head, videos = youtube.playlist(playlist_id, MAX_SAVE, 1, lang=lang)
    seen: set[str] = set()
    unique = []
    for index, video in videos:
        if video.video_id not in seen:
            seen.add(video.video_id)
            unique.append((index, video))
    return head, unique


def unsave(conn: Connection, lang: str, playlist_id: str, list_name: str | None = None) -> dict[str, Any]:
    """Take the playlist off `list_name` (Watch later or Favourites), or off both when it's None. While it's still on
    the other list nothing else changes. Taken off its last list, its videos you opened, watched, saved on their own or
    have in another saved playlist stay as they are; the rest become suggestions again (cleared away like any other in
    time)."""
    path = member_path(playlist_id)
    if list_name is not None:
        _check_list(list_name)
        row = saved_row(conn, lang, playlist_id)
        remaining = [name for name in lists_of(row["metadata"]) if name != list_name] if row else []
        if row and remaining:
            conn.execute(
                text("UPDATE collections SET metadata_json = :m WHERE id = :id"),
                {"m": json.dumps({**row["metadata"], "lists": remaining}), "id": row["id"]},
            )
            videos = conn.execute(
                text("SELECT COUNT(*) FROM content_items WHERE json_extract(metadata_json, :path) IS NOT NULL"), {"path": path}
            ).scalar_one()
            return {"playlist_id": playlist_id, "saved": True, "lists": remaining, "videos": videos}
    rows = conn.execute(
        text(
            "SELECT id FROM collections WHERE language_code = :l AND kind = 'youtube_playlist' "
            "AND json_extract(metadata_json, '$.playlist_id') = :p"
        ),
        {"l": lang, "p": playlist_id},
    ).all()
    members = [r[0] for r in conn.execute(text("SELECT id FROM content_items WHERE json_extract(metadata_json, :path) IS NOT NULL"), {"path": path})]
    conn.execute(
        text("UPDATE content_items SET metadata_json = json_remove(metadata_json, :path) WHERE json_extract(metadata_json, :path) IS NOT NULL"),
        {"path": path},
    )
    if members:
        ids = ",".join(str(int(i)) for i in members)
        conn.execute(
            text(
                "UPDATE content_items SET status = 'candidate', origin = 'scraper', "
                "metadata_json = json_remove(metadata_json, '$.added_by_playlist') "
                f"WHERE id IN ({ids}) AND status = 'library' AND last_opened_at IS NULL "
                "AND (origin = 'scraper' OR json_extract(metadata_json, '$.added_by_playlist') IS NOT NULL) "
                "AND json_extract(metadata_json, '$.saved_at') IS NULL "
                "AND (json_extract(metadata_json, '$.playlists') IS NULL OR json_extract(metadata_json, '$.playlists') = '{}') "
                "AND NOT EXISTS (SELECT 1 FROM activity_sessions s WHERE s.content_item_id = content_items.id)"
            )
        )
    for (collection_id,) in rows:
        conn.execute(text("DELETE FROM collections WHERE id = :id"), {"id": collection_id})
    return {"playlist_id": playlist_id, "saved": False, "lists": [], "videos": len(members)}


# ------------------------------------------------------------------ levels, checked in the background


def to_measure(conn: Connection, lang: str, playlist_id: str | None = None) -> list[tuple[int, str, str, str]]:
    """Videos whose level to check next: of each saved playlist, the next MEASURE_AHEAD you haven't watched, those
    without a transcript yet (a video known to have no captions, or whose captions failed, isn't asked again here)."""
    ids = [playlist_id] if playlist_id else [p["playlist_id"] for p in _saved_ids(conn, lang)]
    out: list[tuple[int, str, str, str]] = []
    listed: set[int] = set()
    for pid in ids:
        path = member_path(pid)
        rows = conn.execute(
            text(
                "SELECT id, external_id, language_code, title FROM ("
                "SELECT ci.id, ci.external_id, ci.language_code, ci.title, ci.metadata_json FROM content_items ci "
                f"WHERE json_extract(ci.metadata_json, :path) IS NOT NULL AND NOT {content.WATCHED_SQL} "
                "ORDER BY json_extract(ci.metadata_json, :path), ci.id LIMIT :n) w "
                "WHERE NOT EXISTS (SELECT 1 FROM transcripts t WHERE t.content_item_id = w.id) "
                "AND COALESCE(json_extract(w.metadata_json, '$.captions'), '') NOT IN ('none', 'error')"
            ),
            {"path": path, "n": MEASURE_AHEAD},
        ).all()
        for r in rows:
            if r[0] not in listed:  # a video in two saved playlists is checked once
                listed.add(r[0])
                out.append((r[0], r[1], r[2], r[3]))
    return out


def _saved_ids(conn: Connection, lang: str | None) -> list[dict[str, str]]:
    rows = conn.execute(
        text(
            "SELECT json_extract(metadata_json, '$.playlist_id') FROM collections WHERE kind = 'youtube_playlist' "
            "AND (:l IS NULL OR language_code = :l) AND json_extract(metadata_json, '$.saved_at') IS NOT NULL "
            "ORDER BY json_extract(metadata_json, '$.saved_at') DESC"
        ),
        {"l": lang},
    ).all()
    return [{"playlist_id": r[0]} for r in rows if r[0] and youtube.PLAYLIST_ID.match(r[0])]
