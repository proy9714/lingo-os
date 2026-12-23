"""What you say you like: more of this, less of that, never this (Settings → Your suggestions, and the reasons under ×).

Kept in the `interests` table, which syncs, one row per wish. `topic` says what about:

  subject:history      a subject (services/subjects.py)       for every language ('*'): tastes come along to a new one
  format:documentary   a format (services/variety.py)         for every language
  channel:Easy German  a channel, show or site, by its name   for its own language

with a weight: MORE and LESS lean the ranking and the mix of the lists; NEVER is a rule, and whatever it names isn't
suggested at all. What you say counts from the first minute and is never overruled by what the app thinks it learned.
"""

from __future__ import annotations

from typing import Any

from sqlalchemy import Connection, text

from app.db import settings_store
from app.services.catalog import name_key
from app.timeutil import to_iso, utc_now

MORE, LESS, NEVER = 1.0, -0.5, -1.0
CHOICES = {"more": MORE, "less": LESS, "never": NEVER}
KINDS = ("subject", "format", "channel")
SURPRISE_KEY = "reco.surprise"
SURPRISE = ("familiar", "balanced", "surprising")


class PreferenceError(ValueError):
    pass


def _check(kind: str, name: str) -> str:
    from app.services.subjects import SUBJECTS
    from app.services.variety import FORMATS

    name = " ".join(name.split())[:200]
    if kind not in KINDS or not name or (kind == "subject" and name not in SUBJECTS) or (kind == "format" and name not in FORMATS):
        raise PreferenceError(f"there's no {kind} '{name}'")
    return name


def _scope(kind: str, lang: str) -> str:
    return lang if kind == "channel" else "*"


def listing(conn: Connection, lang: str) -> list[dict[str, Any]]:
    """Everything said for this language and for all of them, newest first."""
    rows = conn.execute(
        text("SELECT topic, weight FROM interests WHERE language_code IN (:l, '*') AND origin = 'manual' ORDER BY updated_at DESC, id DESC"),
        {"l": lang},
    ).all()
    out = []
    for topic, weight in rows:
        kind, _, name = str(topic).partition(":")
        if kind in KINDS and name:
            out.append({"kind": kind, "name": name, "wish": "never" if weight <= NEVER else "less" if weight < 0 else "more", "weight": float(weight)})
    return out


def set_wish(conn: Connection, lang: str, kind: str, name: str, wish: str | None) -> str | None:
    """Say it (or take it back with None). Returns what was said before."""
    name = _check(kind, name)
    scope = _scope(kind, lang)
    before = None
    for row in listing(conn, lang):
        if row["kind"] == kind and _key(kind, row["name"]) == _key(kind, name):
            before = row["wish"]
            conn.execute(text("DELETE FROM interests WHERE language_code = :s AND topic = :t"), {"s": scope, "t": f"{kind}:{row['name']}"})
    if wish is not None:
        if wish not in CHOICES:
            raise PreferenceError("a wish is more, less or never")
        conn.execute(
            text("INSERT INTO interests (language_code, topic, weight, origin, updated_at) VALUES (:s, :t, :w, 'manual', :now) "
                 "ON CONFLICT(language_code, topic) DO UPDATE SET weight = excluded.weight, origin = 'manual', updated_at = excluded.updated_at"),
            {"s": scope, "t": f"{kind}:{name}", "w": CHOICES[wish], "now": to_iso(utc_now())},
        )
    return before


def _key(kind: str, name: str) -> str:
    return name_key(name) if kind == "channel" else name


def weights(conn: Connection, lang: str) -> dict[str, dict[str, float]]:
    """{kind: {name (a channel by its key): weight}} for the ranking."""
    out: dict[str, dict[str, float]] = {kind: {} for kind in KINDS}
    for row in listing(conn, lang):
        out[row["kind"]].setdefault(_key(row["kind"], row["name"]), row["weight"])
    return out


def overview(conn: Connection, lang: str) -> dict[str, Any]:
    from app.services.subjects import SUBJECTS
    from app.services.variety import FORMATS

    return {
        "language": lang,
        "interests": [{k: row[k] for k in ("kind", "name", "wish")} for row in listing(conn, lang)],
        "subjects": list(SUBJECTS),
        "formats": list(FORMATS),
        "surprise": surprise(conn),
    }


def surprise(conn: Connection) -> str:
    value = settings_store.get(conn, SURPRISE_KEY, "balanced")
    return value if value in SURPRISE else "balanced"


def set_surprise(conn: Connection, value: str) -> None:
    if value not in SURPRISE:
        raise PreferenceError("choose familiar, balanced or surprising")
    settings_store.put(conn, SURPRISE_KEY, value)
