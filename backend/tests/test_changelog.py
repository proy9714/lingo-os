"""The change log: every change to your data is recorded, and replaying the log rebuilds the same data."""

from __future__ import annotations

import json
import sqlite3
from pathlib import Path

from sqlalchemy import text

from app.db import migrate, settings_store
from app.db.engine import make_engine
from app.services import vocab
from app.sync import changelog


def _engine(client):  # noqa: ANN001, ANN202
    return client.app.state.engine


def _replays_identically(engine, tmp_path: Path) -> dict:  # noqa: ANN001
    scratch = tmp_path / "replay"
    scratch.mkdir()
    with engine.begin() as conn:
        result = changelog.verify(conn, scratch)
    assert result["identical"], json.dumps(result, ensure_ascii=False, indent=1)[:4000]
    return result


def _log(engine, entity: str | None = None) -> list[dict]:  # noqa: ANN001
    with engine.connect() as conn:
        rows = list(changelog.entries(conn))
    return [r for r in rows if entity is None or r["entity"] == entity]


def test_migrated_triggers_match_the_specification(tmp_path: Path) -> None:
    """Migrations must install exactly the triggers changelog.py generates for the current schema. A migration that
    adds a column to a synced table must re-create that table's triggers (print them with all_triggers_sql)."""
    db = tmp_path / "lingo.db"
    migrate.apply_migrations(db, "main")
    con = sqlite3.connect(db)
    installed = {
        name: sql for name, sql in con.execute(
            "SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'cl\\_%' ESCAPE '\\'"
        )
    }
    expected = changelog.all_triggers_sql(con)
    assert len(installed) == len(expected) == 4 * len(changelog.ENTITIES)
    for sql in expected:
        name = sql.split()[2]
        assert installed.get(name, "") + ";" == sql, name


def test_every_table_is_either_synced_or_says_why_not(tmp_path: Path) -> None:
    db = tmp_path / "lingo.db"
    migrate.apply_migrations(db, "main")
    con = sqlite3.connect(db)
    tables = {r[0] for r in con.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
    tables = {t for t in tables if not t.startswith("content_fts_") and t != "sqlite_sequence"}
    assert tables == set(changelog.BY_TABLE) | set(changelog.NOT_SYNCED)
    assert not set(changelog.BY_TABLE) & set(changelog.NOT_SYNCED)


def test_existing_data_is_recorded_once_then_every_change(client, tmp_path: Path) -> None:
    engine = _engine(client)
    with engine.connect() as conn:
        first = changelog.summary(conn)
    assert first["recording"] and first["baseline_at"] and first["device"]
    assert first["by_entity"]["languages"]["insert"] == 3  # seeded before... and recorded by the triggers
    with engine.begin() as conn:  # a second start (the next launch) records nothing new
        assert changelog.start(conn, first["device"])["baseline_rows"] == 0
    _replays_identically(engine, tmp_path)


def test_words_activity_and_settings_replay_identically(client, tmp_path: Path) -> None:
    engine = _engine(client)
    with engine.begin() as conn:
        vocab.record_lookup(conn, "de", "anrufen", "", "VERB", 900, 0.4)
        vocab.set_status(conn, "de", "anrufen", "", "learning", pos="VERB", save=True)
        vocab.set_status(conn, "ja", "食べる", "たべる", "known", pos="VERB")
        settings_store.put(conn, "self_level.de", {"band": "B1"})
        settings_store.put(conn, "whisper.model", "large-v3-turbo")  # this machine's: not in the log
    client.post("/api/activity/manual", json={"language": "de", "activity": "podcast", "minutes": 25})
    client.patch("/api/settings", json={"active_language": "ja", "goals": {"de": 30}})

    words = _log(engine, "user_words")
    assert {tuple(w["key"][0]) for w in words} >= {("de", "anrufen", ""), ("ja", "食べる", "たべる")}
    status_change = [w for w in words if w["op"] == "update" and w["key"] == [["de", "anrufen", ""]]]
    assert status_change and all("lexeme" not in w["data"] for w in status_change)  # only what changed
    assert any(w["data"].get("status") == "learning" for w in status_change)
    settings = {e["key"][0] for e in _log(engine, "app_settings")}
    assert "self_level.de" in settings and "active_language" in settings
    assert not any(k.startswith("whisper.") for k in settings)
    sessions = _log(engine, "activity_sessions")
    assert sessions[-1]["op"] == "insert" and sessions[-1]["data"]["active_seconds"] == 25 * 60
    _replays_identically(engine, tmp_path)


def test_an_update_that_changes_nothing_is_not_recorded(client) -> None:
    engine = _engine(client)
    with engine.begin() as conn:
        settings_store.put(conn, "self_level.es", {"band": "A2"})
    before = len(_log(engine))
    with engine.begin() as conn:
        conn.execute(text("UPDATE app_settings SET value_json = value_json WHERE key = 'self_level.es'"))
        conn.execute(text("UPDATE languages SET enabled = enabled"))
    assert len(_log(engine)) == before


def test_rows_get_global_ids_and_references_use_them(client, tmp_path: Path) -> None:
    engine = _engine(client)
    with engine.begin() as conn:
        item_id = conn.execute(
            text(
                "INSERT INTO content_items (language_code, type, title, origin, source, external_id) "
                "VALUES ('de', 'article', 'Ein Text', 'user_added', 'web', 'x1')"
            )
        ).lastrowid
        gid = conn.execute(text("SELECT gid FROM content_items WHERE id = :i"), {"i": item_id}).scalar()
        assert gid == "x" + "web|x1".encode().hex()  # the same article added on two devices is one row
        vocab.record_lookup(conn, "de", "Haus", "", "NOUN", 200, 0.9, content_item_id=item_id)
        conn.execute(
            text("INSERT INTO item_impressions (content_item_id, shown) VALUES (:i, 2)"), {"i": item_id}
        )
    event = [e for e in _log(engine, "word_events") if e["op"] == "insert"][-1]
    assert event["data"]["content_item"] == gid and event["data"]["lexeme"] == ["de", "Haus", ""]
    assert "content_item_id" not in event["data"] and event["key"][0]  # the event got its own global id
    assert _log(engine, "item_impressions")[-1]["key"] == [gid]
    _replays_identically(engine, tmp_path)


def test_deletes_and_cascades_replay_identically(client, tmp_path: Path) -> None:
    engine = _engine(client)
    with engine.begin() as conn:
        item_id = conn.execute(
            text(
                "INSERT INTO content_items (language_code, type, title, origin, source, external_id, status) "
                "VALUES ('es', 'youtube', 'Video', 'scraper', 'youtube', 'abc', 'candidate')"
            )
        ).lastrowid
        conn.execute(text("INSERT INTO item_impressions (content_item_id, shown) VALUES (:i, 1)"), {"i": item_id})
        conn.execute(
            text("INSERT INTO annotations (content_item_id, kind, locator, note) VALUES (:i, 'note', 'ms:1', 'hm')"),
            {"i": item_id},
        )
        vocab.record_lookup(conn, "es", "comer", "", "VERB", 300, 0.7, content_item_id=item_id)
    with engine.begin() as conn:
        conn.execute(text("DELETE FROM content_items WHERE id = :i"), {"i": item_id})  # cascades and SET NULLs
    deletes = [e for e in _log(engine) if e["op"] == "delete"]
    assert any(e["entity"] == "content_items" for e in deletes)
    _replays_identically(engine, tmp_path)


def test_a_changed_key_is_a_delete_and_an_insert(client, tmp_path: Path) -> None:
    engine = _engine(client)
    with engine.begin() as conn:
        conn.execute(text("INSERT INTO interests (language_code, topic, origin) VALUES ('de', 'Fußball', 'manual')"))
        conn.execute(text("UPDATE interests SET topic = 'Fussball' WHERE topic = 'Fußball'"))
        settings_store.put(conn, "self_level.ja", {"band": "N4"})
        conn.execute(text("UPDATE app_settings SET key = 'sync.moved' WHERE key = 'self_level.ja'"))  # now local
    ops = [(e["op"], e["key"]) for e in _log(engine, "interests")]
    assert ops[-2:] == [("delete", ["de", "Fußball"]), ("insert", ["de", "Fussball"])]
    assert [e["op"] for e in _log(engine, "app_settings") if e["key"] == ["self_level.ja"]][-1] == "delete"
    _replays_identically(engine, tmp_path)


def test_replaying_twice_changes_nothing_and_keeps_the_origin(client, tmp_path: Path) -> None:
    engine = _engine(client)
    with engine.begin() as conn:
        vocab.set_status(conn, "de", "gehen", "", "known", pos="VERB")
        items = list(changelog.entries(conn))
    other_path = tmp_path / "other.db"
    migrate.apply_migrations(other_path, "main")
    other = make_engine(other_path)
    try:
        with other.begin() as conn:
            changelog.start(conn, "OTHERDEVICE")
            mine = conn.execute(text("SELECT COUNT(*) FROM change_log")).scalar()
            first = changelog.replay(conn, items)
            assert not first["errors"] and first["applied"] == len(items) - first["skipped"]
            again = changelog.replay(conn, items)
            assert again["duplicates"] == len(items) and again["applied"] == 0
            # replayed entries keep their own device and stamp; replaying recorded nothing of its own
            devices = {r[0] for r in conn.execute(text("SELECT DISTINCT device_id FROM change_log"))}
            assert devices <= {items[0]["device"], "OTHERDEVICE"}
            assert conn.execute(text("SELECT COUNT(*) FROM change_log")).scalar() == mine + len(items)
            assert conn.execute(text("SELECT capture FROM sync_clock")).scalar() == 1
            with engine.connect() as source:
                assert changelog.differences(changelog.snapshot(source), changelog.snapshot(conn)) == []
    finally:
        other.dispose()


def test_clock_stamps_are_unique_and_in_order(client) -> None:
    engine = _engine(client)
    with engine.begin() as conn:
        for i in range(30):  # many rows in the same millisecond
            settings_store.put(conn, f"self_level.x{i}", i)
        conn.execute(text("UPDATE app_settings SET value_json = '0' WHERE key GLOB 'self_level.x*'"))
    rows = _log(engine)
    stamps = [r["hlc"] for r in rows]
    assert stamps == sorted(stamps) and len(set(stamps)) == len(stamps)
    assert all(r["hlc"].endswith("-" + r["device"]) for r in rows)


def test_a_json_column_changed_by_a_json_function_is_recorded_as_text(client, tmp_path: Path) -> None:
    """Inside a trigger, json_set()'s result still counts as JSON; the log must keep the column's stored text."""
    engine = _engine(client)
    with engine.begin() as conn:
        item_id = conn.execute(
            text(
                "INSERT INTO content_items (language_code, type, title, origin, source, external_id) "
                "VALUES ('de', 'youtube', 'V', 'user_added', 'youtube', 'j1')"
            )
        ).lastrowid
        conn.execute(
            text("UPDATE content_items SET metadata_json = json_set(metadata_json, '$.opinion', 'like') WHERE id = :i"),
            {"i": item_id},
        )
    update = [e for e in _log(engine, "content_items") if e["op"] == "update"][-1]
    assert update["data"] == {"metadata_json": '{"opinion":"like"}'}
    _replays_identically(engine, tmp_path)


def test_a_change_that_cant_be_merged_is_shown_until_cleared(client) -> None:
    """It stays in the log for other devices, and the sync screens (and `lingo changes status`) say so."""
    entry = {"hlc": "0000000000001-0000-OTHER", "device": "OTHER", "entity": "from_a_newer_app", "key": ["x"],
             "op": "insert", "data": {"a": 1}}
    with client.app.state.engine.begin() as conn:
        assert changelog.receive(conn, [entry])["errors"]
        assert changelog.summary(conn)["merge_errors"]["count"] == 1
    problems = client.get("/api/sync/problems").json()
    assert problems["count"] == 1 and problems["recent"][0]["hlc"] == entry["hlc"] and problems["last_at"]
    assert client.delete("/api/sync/problems").json() == {"count": 0, "last_at": None, "recent": []}
    with client.app.state.engine.connect() as conn:  # kept in the log all the same
        assert conn.execute(text("SELECT COUNT(*) FROM change_log WHERE hlc = :h"), {"h": entry["hlc"]}).scalar() == 1
