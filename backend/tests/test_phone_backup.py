"""The phone's backups (docs/SYNC.md, phase 7), with the phone's own code under Node (frontend/tests/tools/
phone-device.ts): the same kind of .lingo file as the computer's, each restored only on its own kind of device, a
restore that brings back exactly the state it was made in, and a phone that still syncs to the same data afterwards."""

from __future__ import annotations

import json
import sqlite3
import zipfile
from pathlib import Path

import pytest
from sqlalchemy import text

from app.services import backup
from app.sync import changelog
from tests.test_phone_copy import PhoneDevice, _entries_file, _make_some_data, needs_node


@pytest.fixture(autouse=True)
def no_downloads(monkeypatch):
    monkeypatch.setattr("app.services.backup._download_missing", lambda cfg, engine: [])


def _to_phone(client, phone: PhoneDevice, folder: Path, name: str) -> None:
    """Everything the phone lacks, from the computer."""
    have = phone.run([{"versions": True, "name": "v"}])["v"]
    with client.app.state.engine.connect() as conn:
        entries, _ = changelog.missing(conn, have, limit=100_000)
    phone.run([{"receive": _entries_file(folder, name, entries)}])


def _to_computer(client, phone: PhoneDevice) -> dict:
    with client.app.state.engine.connect() as conn:
        have = changelog.versions(conn)
    entries = phone.run([{"missing": have, "name": "m"}])["m"]
    with client.app.state.engine.begin() as conn:
        return changelog.receive(conn, entries)


def _status(phone: PhoneDevice, lemma: str) -> str | None:
    words = phone.run([{"call": ["GET", "/api/vocab/words?lang=de", None], "name": "w"}])["w"]["json"]
    items = words["items"] if isinstance(words, dict) else words
    return next((w["status"] for w in items if w["lemma"] == lemma), None)


@needs_node
def test_a_phone_backup_is_a_lingo_file_only_a_phone_restores(client, tmp_path: Path) -> None:
    _make_some_data(client)
    phone = PhoneDevice(tmp_path)
    _to_phone(client, phone, tmp_path, "all.json")
    path = tmp_path / "phone.lingo"
    manifest = phone.run([{"backup": str(path), "name": "b"}])["b"]
    assert manifest["kind"] == "phone" and manifest["device"] == "PHONE" and manifest["languages"]

    # Python reads it as any backup: a zip with a manifest and a database SQLite opens
    with zipfile.ZipFile(path) as zf:
        assert {"manifest.json", "lingo.db", "files/phone.json"} <= set(zf.namelist())
        assert json.loads(zf.read("files/phone.json"))["lingo.remote"]
        zf.extract("lingo.db", tmp_path / "x")
    with sqlite3.connect(tmp_path / "x" / "lingo.db") as con:
        assert con.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
        assert con.execute("SELECT COUNT(*) FROM user_words").fetchone()[0] == manifest["words"]
    assert backup.inspect(path)["kind"] == "phone"
    with pytest.raises(backup.BackupError, match="phone"):
        backup.check_kind(backup.inspect(path))
    refused = client.post("/api/data/import", files={"file": ("phone.lingo", path.read_bytes(), "application/zip")})
    assert refused.status_code == 422

    # and the phone takes a computer's backup for what it is: not for a phone
    computer = backup.export(client.app.state.cfg)
    checked = phone.run([{"readBackup": str(computer), "name": "r"}, {"readBackup": str(path), "name": "own"}])
    assert not checked["r"]["ok"] and "computer" in checked["r"]["error"]
    assert checked["own"]["ok"]


@needs_node
def test_restoring_puts_the_phone_back_exactly_and_it_still_syncs(client, tmp_path: Path) -> None:
    _make_some_data(client)
    phone = PhoneDevice(tmp_path)
    _to_phone(client, phone, tmp_path, "all.json")
    phone.run([{"call": ["POST", "/api/vocab/status", {"lang": "de", "lemma": "Katze", "status": "learning"}]}])
    _to_computer(client, phone)
    saved = tmp_path / "phone.lingo"
    before = phone.run([{"backup": str(saved)}, {"tables": True, "name": "t"}])["t"]

    # after the backup the phone changes things, and the computer gets them
    phone.run([
        {"call": ["POST", "/api/vocab/status", {"lang": "de", "lemma": "Katze", "status": "known"}]},
        {"call": ["POST", "/api/vocab/status", {"lang": "de", "lemma": "Brot", "status": "learning"}]},
        {"call": ["PATCH", "/api/settings", {"goals": {"de": 70}}]},
    ])
    _to_computer(client, phone)

    restored = phone.run([{"restore": [str(saved), "PHONE2"], "name": "r"}, {"tables": True, "name": "t"}])
    assert restored["r"]["device"] == "PHONE2" and restored["r"]["local"]["lingo.remote"]
    phone.device = "PHONE2"  # the tool names the copy at each run: from now on its new name
    after = restored["t"]
    for table, rows in before.items():
        if table == "sync_clock":  # the clock and the name the phone logs under move on, nothing else
            continue
        assert after[table] == rows, table
    assert _status(phone, "Katze") == "learning" and _status(phone, "Brot") is None

    # both go on, then sync: the computer sends back what the phone did after its backup, and they end up the same
    phone.run([{"call": ["POST", "/api/vocab/status", {"lang": "de", "lemma": "Milch", "status": "learning"}]}])
    client.post("/api/vocab/status", json={"lang": "de", "lemma": "Apfel", "status": "learning"})
    for n in range(2):
        _to_phone(client, phone, tmp_path, f"again{n}.json")
        _to_computer(client, phone)
    with client.app.state.engine.connect() as conn:
        here = changelog.snapshot(conn)
        names = {r[0] for r in conn.execute(text("SELECT DISTINCT device_id FROM change_log"))}
    assert changelog.differences(here, phone.run([{"snapshot": True, "name": "s"}])["s"]) == []
    assert {"PHONE", "PHONE2"} <= names
    assert {lemma: _status(phone, lemma) for lemma in ("Katze", "Brot", "Milch", "Apfel")} == {
        "Katze": "known", "Brot": "learning", "Milch": "learning", "Apfel": "learning",
    }
