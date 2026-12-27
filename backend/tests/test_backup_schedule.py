"""Automatic backups (docs/SYNC.md, phase 7): on a schedule, to a folder you choose, tidied up per device; and a
restore that brings back exactly the state the backup was made in, then still syncs with devices that went on."""

from __future__ import annotations

import os
import sqlite3
import time
from datetime import timedelta
from pathlib import Path

import pytest
from sqlalchemy import text

from app.db import settings_store
from app.services import backup, vocab
from app.sync import changelog
from app.timeutil import to_iso, utc_now
from tests.test_sync_merge import Device, word


@pytest.fixture(autouse=True)
def no_downloads(monkeypatch):
    monkeypatch.setattr("app.services.backup._download_missing", lambda cfg, engine: [])


def tables(db: Path) -> dict[str, list[tuple]]:
    """Every row of every table, in a stable order: what "exactly the same state" is checked against."""
    con = sqlite3.connect(db)
    try:
        names = [r[0] for r in con.execute("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")]
        return {n: sorted(con.execute(f'SELECT * FROM "{n}"').fetchall(), key=repr) for n in names}
    finally:
        con.close()


def test_the_schedule_has_defaults_every_device_can_change(client, tmp_path) -> None:
    body = client.get("/api/data/backups").json()
    plan = body["schedule"]
    assert plan["every_hours"] == 24 and plan["keep"] == 10 and plan["folder"] is None
    assert plan["folder_used"] == plan["default_folder"] and plan["folder_used"].endswith("backups")
    assert plan["next_at"]  # never backed up yet: due at once

    chosen = tmp_path / "My backups"
    changed = client.put("/api/data/backups/schedule", json={"every_hours": 6, "keep": 3, "folder": str(chosen)})
    assert changed.status_code == 200, changed.text
    assert changed.json()["schedule"]["folder_used"] == str(chosen) and chosen.is_dir()
    assert client.put("/api/data/backups/schedule", json={"every_hours": 5}).status_code == 422
    assert client.put("/api/data/backups/schedule", json={"keep": 0}).status_code == 422
    assert client.put("/api/data/backups/schedule", json={"folder": "relative/path"}).status_code == 422
    off = client.put("/api/data/backups/schedule", json={"every_hours": 0}).json()["schedule"]
    assert off["next_at"] is None
    back = client.put("/api/data/backups/schedule", json={"reset_folder": True}).json()["schedule"]
    assert back["folder"] is None and back["folder_used"] == back["default_folder"]

    # the schedule is this device's own: it never goes into the change log
    with client.app.state.engine.connect() as conn:
        logged = conn.execute(text("SELECT COUNT(*) FROM change_log WHERE entity_key LIKE '%backup.%'")).scalar()
    assert logged == 0


def test_a_backup_runs_when_due_and_keeps_only_the_newest_of_its_own(client, tmp_path) -> None:
    cfg, engine = client.app.state.cfg, client.app.state.engine
    chosen = tmp_path / "shared"
    chosen.mkdir()
    # a phone and another computer back up into the same folder: never touched here
    others = [chosen / "lingo-os-2020-01-01-000000-phone-ABCDEF.lingo", chosen / "lingo-os-2020-01-01-000000-computer-ZZZZZZ.lingo"]
    for other in others:
        other.write_bytes(b"theirs")
    with engine.begin() as conn:
        backup.set_schedule(conn, cfg, every_hours=24, keep=2, folder_path=str(chosen))

    first = backup.run(cfg, engine)
    assert first and first["ok"] and Path(first["path"]).parent == chosen
    assert backup.run(cfg, engine) is None  # not due again for a day

    made = [Path(first["path"])]
    for hours in (30, 60, 90):  # three more days go by
        with engine.begin() as conn:
            last = settings_store.get(conn, backup.LAST)
            last["ok_at"] = to_iso(utc_now() - timedelta(hours=hours))
            settings_store.put(conn, backup.LAST, last)
            assert backup.due(conn, cfg)
        # names carry the second they were made: wait for a new one
        result = backup.run(cfg, engine)
        assert result and result["ok"], result
        made.append(Path(result["path"]))
        import time

        time.sleep(1.05)
    mine = backup.own_backups(chosen, cfg)
    assert len(mine) == 2 and mine == sorted(made)[-2:]
    assert all(o.read_bytes() == b"theirs" for o in others)

    listed = client.get("/api/data/backups").json()["backups"]
    kinds = {b["name"]: (b["mine"], b["kind"]) for b in listed}
    assert all(kinds[p.name] == (True, "computer") for p in mine)
    assert kinds[others[0].name][0] is False


def test_a_failed_backup_is_reported_and_tried_again(client, tmp_path) -> None:
    cfg, engine = client.app.state.cfg, client.app.state.engine
    gone = tmp_path / "usb-stick"
    gone.mkdir()
    with engine.begin() as conn:
        backup.set_schedule(conn, cfg, folder_path=str(gone))
    gone.rmdir()
    gone.write_text("a file where the folder was")
    result = backup.run(cfg, engine)
    assert result and not result["ok"] and "couldn't back up" in result["error"]
    with engine.connect() as conn:
        assert backup.due(conn, cfg)  # still due: the next check tries again
    assert client.post("/api/data/backups/run").status_code == 422


def test_what_an_interrupted_backup_left_is_deleted_and_nothing_else(client, tmp_path) -> None:
    cfg, engine = client.app.state.cfg, client.app.state.engine
    chosen = tmp_path / "shared"
    chosen.mkdir()
    with engine.begin() as conn:
        backup.set_schedule(conn, cfg, folder_path=str(chosen))
    assert backup.run(cfg, engine)["ok"]
    device = backup.file_name(cfg).rsplit("-", 1)[1]
    own = cfg.data_dir / "backups"
    own.mkdir(exist_ok=True)
    left = [chosen / f"lingo-os-2020-01-01-000000-computer-{device}.part", own / f"lingo-os-2020-01-01-000000-before-restore-computer-{device}.part"]
    others = [chosen / f"lingo-os-2020-01-01-000000-{whose}" for whose in ("computer-ZZZZZZ.lingo.part", "phone-ABCDEF.lingo.part")]
    others.append(chosen / "something else.part")
    writing = chosen / f"lingo-os-2020-01-02-000000-computer-{device}.part"
    for path in (*left, *others, writing):
        path.write_bytes(b"half")
    old = time.time() - 2 * backup.PART_LEFT_SECONDS
    for path in (*left, *others):
        os.utime(path, (old, old))
    assert backup.run(cfg, engine) is None  # none is due: tidied up all the same
    assert not any(p.exists() for p in left)
    assert writing.exists() and all(p.exists() for p in others)


def test_a_backup_that_fails_halfway_leaves_nothing(cfg, client, monkeypatch) -> None:
    def full(cfg, target, db, manifest):  # noqa: ANN001, ANN202
        target.write_bytes(b"half")
        raise OSError("no space left")

    monkeypatch.setattr(backup, "_write", full)
    with pytest.raises(OSError, match="no space"):
        backup.export(cfg)
    assert not list((cfg.data_dir / "backups").iterdir())


def test_restoring_brings_back_exactly_the_state_the_backup_was_made_in(client) -> None:
    cfg, engine = client.app.state.cfg, client.app.state.engine
    with engine.begin() as conn:
        vocab.set_status(conn, "de", "Haus", "", "learning")
        vocab.set_status(conn, "de", "Baum", "", "known")
        settings_store.put(conn, "goals", {"de": 45, "es": 30, "ja": 30})
    (cfg.data_dir / "library" / "books").mkdir(parents=True, exist_ok=True)
    (cfg.data_dir / "library" / "books" / "mine.txt").write_text("my book", encoding="utf-8")
    (cfg.data_dir / "recordings" / "shadow").mkdir(parents=True, exist_ok=True)
    (cfg.data_dir / "recordings" / "shadow" / "1.webm").write_bytes(b"\x1a\x45\xdf\xa3 voice")

    made = client.post("/api/data/backups/run").json()
    assert made["ok"]
    path = Path(made["path"])
    with zipfile_names(path) as names:
        assert {"lingo.db", "manifest.json", "files/device.json", "files/library/books/mine.txt"} <= names
    expected = tables_of_backup(path)  # what the backup holds, table by table

    # everything changes afterwards
    with engine.begin() as conn:
        vocab.set_status(conn, "de", "Haus", "", "known")
        vocab.set_status(conn, "de", "Katze", "", "learning")
        settings_store.put(conn, "goals", {"de": 90})
        settings_store.put(conn, "active_language", "es")
        conn.execute(text("DELETE FROM user_words WHERE lexeme_id IN (SELECT id FROM lexemes WHERE lemma = 'Baum')"))
    (cfg.data_dir / "library" / "books" / "mine.txt").write_text("changed", encoding="utf-8")
    (cfg.data_dir / "library" / "later.txt").write_text("added later", encoding="utf-8")

    listed = client.get("/api/data/backups").json()["backups"]
    assert any(b["path"] == str(path) for b in listed)
    restored = client.post("/api/data/backups/restore", json={"path": str(path)})
    assert restored.status_code == 200, restored.text
    assert client.post("/api/data/backups/restore", json={"path": "C:/elsewhere/x.lingo"}).status_code == 422

    now = tables(cfg.db_path)
    for name, rows in expected.items():
        if name == "sync_clock":  # the clock moved on, and the computer now logs under a new name (see backup.py)
            continue
        assert now[name] == rows, name
    assert (cfg.data_dir / "library" / "books" / "mine.txt").read_text(encoding="utf-8") == "my book"
    assert (cfg.data_dir / "recordings" / "shadow" / "1.webm").read_bytes() == b"\x1a\x45\xdf\xa3 voice"
    assert not (cfg.data_dir / "library" / "later.txt").exists()
    # and the app answers from the restored data at once
    assert client.get("/api/settings").json()["active_language"] == "de"


def test_a_phone_backup_is_not_restored_on_a_computer(client, tmp_path) -> None:
    import io
    import json
    import zipfile

    blob = io.BytesIO()
    with zipfile.ZipFile(blob, "w") as zf:
        zf.writestr("manifest.json", json.dumps({"format": 1, "app": "Lingo OS", "kind": "phone", "created_at": "2026-01-01T00:00:00Z"}))
        zf.writestr("lingo.db", b"")
    refused = client.post("/api/data/import", files={"file": ("phone.lingo", blob.getvalue(), "application/zip")})
    assert refused.status_code == 422 and "phone" in refused.json()["detail"]


def test_after_a_restore_devices_still_end_up_the_same_and_nothing_done_elsewhere_is_lost(client, tmp_path) -> None:
    """The computer is backed up, changes a word, syncs it to the phone, then restores the backup (the change is gone
    here) and goes on. At the next sync the phone sends the lost change back, and both end up the same."""
    cfg, engine = client.app.state.cfg, client.app.state.engine
    phone = Device(tmp_path / "phone.db", "PHONE")
    try:
        def sync() -> None:
            with engine.begin() as a, phone.tx() as b:
                changelog.sync_pair(a, b, limit=50)

        with engine.begin() as conn:
            vocab.set_status(conn, "de", "Haus", "", "learning")
        sync()
        saved = backup.run(cfg, engine, force=True)
        assert saved and saved["ok"]
        with engine.connect() as conn:
            name_before = changelog.summary(conn)["device"]

        with engine.begin() as conn:  # after the backup: made here, and the phone gets it
            vocab.set_status(conn, "de", "Haus", "", "known")
            vocab.set_status(conn, "de", "Brot", "", "learning")
        sync()
        assert word(phone, "Brot")["status"] == "learning"

        backup.restore(cfg, engine, Path(saved["path"]))
        with engine.connect() as conn:
            assert changelog.summary(conn)["device"] != name_before  # logs under a new name from now on
            gone = conn.execute(text("SELECT COUNT(*) FROM lexemes WHERE lemma = 'Brot'")).scalar()
        assert gone == 0
        with engine.begin() as conn:  # the computer goes on after the restore
            vocab.set_status(conn, "de", "Apfel", "", "learning")
        with phone.tx() as conn:  # and so does the phone
            vocab.set_status(conn, "de", "Milch", "", "learning")

        sync()
        sync()
        with engine.connect() as conn:
            here = changelog.snapshot(conn)
        assert changelog.differences(here, phone.snapshot()) == []
        statuses = {lemma: word(phone, lemma)["status"] for lemma in ("Haus", "Brot", "Apfel", "Milch")}
        assert statuses == {"Haus": "known", "Brot": "learning", "Apfel": "learning", "Milch": "learning"}
        scratch = tmp_path / "verify"
        scratch.mkdir()
        with engine.begin() as conn:
            assert changelog.verify(conn, scratch)["identical"]
    finally:
        phone.close()


# ------------------------------------------------------------------ helpers


def zipfile_names(path: Path):
    import contextlib
    import zipfile

    @contextlib.contextmanager
    def names():
        with zipfile.ZipFile(path) as zf:
            yield set(zf.namelist())

    return names()


def tables_of_backup(path: Path) -> dict[str, list[tuple]]:
    import tempfile
    import zipfile

    with tempfile.TemporaryDirectory() as tmp, zipfile.ZipFile(path) as zf:
        zf.extract("lingo.db", tmp)
        return tables(Path(tmp) / "lingo.db")
