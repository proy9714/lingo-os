"""× on a suggestion, and why (the sheet it offers).

× alone hides the card for good and says little: not this one. A reason says what to do with the others like it:

  channel   nothing from this channel, show or site any more       a wish: never (services/preferences.py)
  subject   less about this                                        a wish: less
  format    fewer of these (vlogs, news …)                         a wish: less
  hard      too hard: teaches the level model, not your taste      a difficulty rating of 5
  easy      too easy                                               a difficulty rating of 1
  seen      already watched, read or heard: joins your history     marked as watched

Taking × back takes its reason back too, and puts what you'd said before in its place.
"""

from __future__ import annotations

from typing import Any

from sqlalchemy import Connection, text

from app.services import calibration, content, preferences, subjects, taste, variety
from app.timeutil import to_iso, utc_now

REASONS = ("this", "channel", "subject", "format", "hard", "easy", "seen")
WISHES = {"channel": "never", "subject": "less", "format": "less"}
RATINGS = {"hard": 5, "easy": 1}


def about(conn: Connection, item: dict[str, Any]) -> dict[str, str | None]:
    """The channel, subject and format of an item, as the reasons name them."""
    row = {"id": item["id"], "type": item["type"], "title": item["title"], "creator": item["creator"], "site": item["metadata"].get("site"),
           "_meta_audience": item["metadata"].get("audience")}
    subjects.label(conn, item["language"], [row])
    return {
        "channel": taste.owner_of(row["type"], row["creator"], row["site"]),
        "subject": row["subject"],
        "format": variety.classify(row, variety.learner_owners(conn, item["language"]))[1],
    }


def dismiss(conn: Connection, item_id: int, reason: str | None = None) -> dict[str, Any]:
    """Hide it, for `reason` if there is one. Can be called again to say why, or to change it."""
    if reason is not None and reason not in REASONS:
        raise content.ContentError(f"a reason is one of {', '.join(REASONS)}")
    item = content.get_item(conn, item_id)
    if item["metadata"].get("dismiss_reason"):
        _take_back_reason(conn, item)
        item = content.get_item(conn, item_id)
    names = about(conn, item)
    if reason == "seen":
        if item["status"] == "dismissed":
            restore(conn, item_id)
        content.set_watched(conn, item_id, True)
        return {"ok": True, "about": names}
    if item["status"] != "dismissed":
        content.set_metadata(conn, item_id, before_dismiss=item["status"])
    conn.execute(text("UPDATE content_items SET status = 'dismissed' WHERE id = :id"), {"id": item_id})
    content.set_metadata(conn, item_id, dismissed_by_you=1, dismissed_at=to_iso(utc_now()))
    if reason in WISHES:
        name = names[reason]
        if not name:
            raise content.ContentError(f"nothing is known about its {reason}")
        before = preferences.set_wish(conn, item["language"], reason, name, WISHES[reason])
        content.set_metadata(conn, item_id, dismiss_reason=reason, dismiss_about=name, dismiss_before=before)
    elif reason in RATINGS:
        content.set_metadata(conn, item_id, dismiss_reason=reason, dismiss_before=item["difficulty"])
        calibration.rate(conn, item_id, RATINGS[reason])
    elif reason:
        content.set_metadata(conn, item_id, dismiss_reason=reason)
    return {"ok": True, "about": names}


def _take_back_reason(conn: Connection, item: dict[str, Any]) -> None:
    meta = item["metadata"]
    reason, before = meta.get("dismiss_reason"), meta.get("dismiss_before")
    if reason in WISHES and meta.get("dismiss_about"):
        preferences.set_wish(conn, item["language"], reason, meta["dismiss_about"], before)
    elif reason in RATINGS:
        calibration.rate(conn, item["id"], before)
    conn.execute(
        text("UPDATE content_items SET metadata_json = json_remove(metadata_json, '$.dismiss_reason', '$.dismiss_about', '$.dismiss_before') WHERE id = :i"),
        {"i": item["id"]},
    )


def restore(conn: Connection, item_id: int) -> None:
    """Take × back, with its reason."""
    item = content.get_item(conn, item_id)
    if item["metadata"].get("dismiss_reason"):
        _take_back_reason(conn, item)
    if item["status"] == "dismissed":
        conn.execute(
            text(
                "UPDATE content_items SET status = COALESCE(json_extract(metadata_json, '$.before_dismiss'), 'candidate'), "
                "metadata_json = json_remove(metadata_json, '$.before_dismiss', '$.dismissed_by_you', '$.dismissed_at') WHERE id = :id"
            ),
            {"id": item_id},
        )
