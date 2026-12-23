"""Naming content items between a phone and the computer. Each keeps its own copy with its own row numbers, so a number
from one means another item (or nothing) on the other: items travel by their global id (`gid`) instead.

A phone names the item it asks about (`content_gid`, for the path or the body's `content_item_id`); answers name each
item they contain (`_gid` beside its `id`, `content_item_gid` beside a `content_item_id`), and the phone puts its own
numbers in (frontend/src/local/item-ids.ts)."""

from __future__ import annotations

import re
from typing import Any

from sqlalchemy import Connection, text

ITEM_PATH = re.compile(r"^/api/(content|manga|packs|shadow/items)/(-?\d+)(.*)$")
# answers that are lists of items without anything else to tell them by
ITEM_LISTS = re.compile(r"^/api/(shadow/sources|tutor/recent-items)$")
REFERENCES = ("item_id", "content_item_id")


def _is_item(entry: dict[str, Any]) -> bool:
    """A content item, whichever part of the API made it: they all carry how well it fits or how far you are."""
    return type(entry.get("id")) is int and ("coverage" in entry or "progress" in entry) and "title" in entry or (
        type(entry.get("id")) is int and "coverage" in entry and "transcript_kind" in entry  # a playlist's entry
    )


def _local(conn: Connection, gid: str) -> int | None:
    return conn.execute(text("SELECT id FROM content_items WHERE gid = :g"), {"g": gid}).scalar()


def resolve(conn: Connection, path: str, body: Any, gid: str) -> tuple[str, Any] | None:
    """The request with this computer's number for the item, or None when the item isn't here yet."""
    match = ITEM_PATH.match(path)
    in_body = isinstance(body, dict) and body.get("content_item_id") is not None
    if not match and not in_body:
        return path, body
    local = _local(conn, gid)
    if local is None:
        return None
    if match:
        return f"/api/{match.group(1)}/{local}{match.group(3)}", body
    return path, {**body, "content_item_id": local}


def name_items(conn: Connection, path: str, data: Any) -> Any:
    """The answer with every content item in it named by its global id too."""
    items: list[tuple[dict[str, Any], str, str]] = []  # (where, the key with the number, the key for its gid)

    def walk(value: Any, listed: bool = False) -> None:
        if isinstance(value, list):
            for entry in value:
                walk(entry, listed)
        elif isinstance(value, dict):
            if type(value.get("id")) is int and (listed or _is_item(value)):
                items.append((value, "id", "_gid"))
            for key in REFERENCES:
                if type(value.get(key)) is int:
                    items.append((value, key, key.replace("_id", "_gid")))
            for entry in value.values():
                walk(entry)

    walk(data, bool(ITEM_LISTS.match(path)))
    wanted = sorted({where[key] for where, key, _ in items})
    gids: dict[int, str] = {}
    for at in range(0, len(wanted), 500):
        some = wanted[at : at + 500]
        marks = ", ".join(str(int(n)) for n in some)
        gids.update({r[0]: r[1] for r in conn.execute(text(f"SELECT id, gid FROM content_items WHERE id IN ({marks})"))})
    for where, key, name in items:
        if gid := gids.get(where[key]):
            where[name] = gid
    return data
