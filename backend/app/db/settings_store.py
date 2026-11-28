"""Key/value preferences in `app_settings` (JSON values)."""

from __future__ import annotations

import json
from typing import Any

from sqlalchemy import Connection, text

from app.timeutil import to_iso, utc_now


def get(conn: Connection, key: str, default: Any = None) -> Any:
    row = conn.execute(text("SELECT value_json FROM app_settings WHERE key = :k"), {"k": key}).first()
    return json.loads(row[0]) if row else default


def put(conn: Connection, key: str, value: Any) -> None:
    conn.execute(
        text(
            "INSERT INTO app_settings (key, value_json, updated_at) VALUES (:k, :v, :t) "
            "ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at"
        ),
        {"k": key, "v": json.dumps(value, ensure_ascii=False), "t": to_iso(utc_now())},
    )


def put_now(conn: Connection, key: str, value: Any) -> None:
    """put(), committed at once in its own short transaction when `conn` holds no write lock yet.

    For values a long read saves on the way (fitted ranking weights): written on `conn`, the write would keep SQLite's
    lock until that whole read finishes, and the job lanes and other requests would time out waiting for it."""
    if conn.connection.dbapi_connection.in_transaction:  # already writing: a second connection would wait on it
        put(conn, key, value)
        return
    with conn.engine.begin() as own:
        put(own, key, value)


def setdefault(conn: Connection, key: str, value: Any) -> None:
    conn.execute(
        text("INSERT OR IGNORE INTO app_settings (key, value_json) VALUES (:k, :v)"),
        {"k": key, "v": json.dumps(value, ensure_ascii=False)},
    )
