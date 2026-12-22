"""Key/value preferences in `app_settings` (JSON values)."""

from __future__ import annotations

import json
import logging
from typing import Any

from sqlalchemy import Connection, text
from sqlalchemy.exc import OperationalError

from app.timeutil import to_iso, utc_now


def get(conn: Connection, key: str, default: Any = None) -> Any:
    row = conn.execute(text("SELECT value_json FROM app_settings WHERE key = :k"), {"k": key}).first()
    return json.loads(row[0]) if row else default


SAVE_WAIT_MS = 500  # put_now(): how long a value that can be worked out again waits for a busy database


def put(conn: Connection, key: str, value: Any) -> None:
    conn.execute(
        text(
            "INSERT INTO app_settings (key, value_json, updated_at) VALUES (:k, :v, :t) "
            "ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at"
        ),
        {"k": key, "v": json.dumps(value, ensure_ascii=False), "t": to_iso(utc_now())},
    )


def put_now(conn: Connection, key: str, value: Any) -> bool:
    """put(), committed at once in its own short transaction when `conn` holds no write lock yet.

    For values a long read saves on the way (fitted ranking weights): written on `conn`, the write would keep SQLite's
    lock until that whole read finishes, and the job lanes and other requests would time out waiting for it.

    A database busy with another write skips the save (False): the reader has the value and the next read works it out
    again, while waiting the full timeout and then failing took the whole page down with it (issue 22)."""
    if conn.connection.dbapi_connection.in_transaction:  # already writing: a second connection would wait on it
        put(conn, key, value)
        return True
    with conn.engine.connect() as own:
        usual = own.exec_driver_sql("PRAGMA busy_timeout").scalar()
        own.exec_driver_sql(f"PRAGMA busy_timeout={SAVE_WAIT_MS}")
        try:
            put(own, key, value)
            own.commit()
        except OperationalError as exc:
            own.rollback()
            if "locked" not in str(exc) and "busy" not in str(exc):
                raise
            logging.getLogger(__name__).info("skipped saving %s: the database was busy", key)
            return False
        finally:  # the connection goes back to the pool: others wait as long as before
            own.exec_driver_sql(f"PRAGMA busy_timeout={int(usual)}")
    return True


def setdefault(conn: Connection, key: str, value: Any) -> None:
    conn.execute(
        text("INSERT OR IGNORE INTO app_settings (key, value_json) VALUES (:k, :v)"),
        {"k": key, "v": json.dumps(value, ensure_ascii=False)},
    )
