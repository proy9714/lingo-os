"""settings_store.put_now: a value saved during a long read must not hold SQLite's write lock for the whole read."""

from __future__ import annotations

import sqlite3

from sqlalchemy import text

from app.db import settings_store
from app.db.engine import make_engine


def _engine(tmp_path):
    engine = make_engine(tmp_path / "t.db")
    with engine.begin() as conn:
        conn.execute(text("CREATE TABLE app_settings (key TEXT PRIMARY KEY, value_json TEXT, updated_at TEXT)"))
    return engine


def _can_write_elsewhere(path) -> bool:
    other = sqlite3.connect(path, timeout=0.2)
    try:
        other.execute("BEGIN IMMEDIATE")
        other.rollback()
        return True
    except sqlite3.OperationalError:
        return False
    finally:
        other.close()


def test_put_now_commits_at_once_inside_a_read(tmp_path):
    engine = _engine(tmp_path)
    with engine.begin() as conn:
        settings_store.put_now(conn, "k", {"a": 1})
        assert _can_write_elsewhere(tmp_path / "t.db")  # the lock is already released
        assert settings_store.get(conn, "k") == {"a": 1}


def test_put_now_stays_on_a_connection_that_is_already_writing(tmp_path):
    engine = _engine(tmp_path)
    with engine.begin() as conn:
        settings_store.put(conn, "first", 1)  # this connection holds the write lock now
        settings_store.put_now(conn, "k", 2)  # must not wait on itself through a second connection
        assert settings_store.get(conn, "k") == 2
    with engine.connect() as conn:
        assert settings_store.get(conn, "k") == 2
