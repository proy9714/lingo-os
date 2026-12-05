"""Sync files and a shared folder (docs/SYNC.md, phase 6): devices that never meet swap changes through a file moved
any way you like, or a folder every device sees a copy of, and end up with the same data."""

from __future__ import annotations

import json
from pathlib import Path
from types import SimpleNamespace

import pytest
from sqlalchemy import text

from app.db import settings_store
from app.services import vocab
from app.sync import bundle, changelog, files, folder
from tests.test_sync_merge import Device, assert_same, word

CFG = SimpleNamespace()


@pytest.fixture(autouse=True)
def no_downloads(monkeypatch):
    """German arrives on the other devices: here, without fetching its dictionary and word splitter."""
    fetched: list = []
    monkeypatch.setattr("app.services.backup._download_missing", lambda cfg, engine: fetched.append(engine) or [])
    return fetched


@pytest.fixture
def devices(tmp_path: Path):
    made = [Device(tmp_path / f"{n}.db", n) for n in ("LAPTOP", "PHONE", "TABLET")]
    with made[0].tx() as conn:  # German is set up on the laptop and reaches the others through the sync
        conn.execute(text("INSERT INTO languages (code, name, native_name) VALUES ('de', 'German', 'Deutsch')"))
    yield made
    for device in made:
        device.close()


def save(device: Device, lemma: str, status: str = "learning") -> None:
    with device.tx() as conn:
        vocab.set_status(conn, "de", lemma, "", status)


def test_a_sync_file_carries_changes_both_ways_and_a_reply_only_what_is_missing(devices, tmp_path) -> None:
    laptop, phone, _ = devices
    with laptop.tx() as conn:
        data, count = files.export_bytes(conn)
    assert data[:2] == b"\x1f\x8b" and count > 0
    first = files.import_bytes(CFG, phone.engine, data)
    assert first["applied"] == count and first["from"] == "LAPTOP"
    assert files.import_bytes(CFG, phone.engine, data)["applied"] == 0  # twice changes nothing

    save(phone, "Haus")
    with phone.tx() as conn:
        reply, sent = files.export_bytes(conn, to="LAPTOP")  # only what the laptop lacks, as of its file
        assert sent == len([e for e in changelog.entries(conn) if e["device"] == "PHONE"])
    files.import_bytes(CFG, laptop.engine, reply)
    assert word(laptop, "Haus")["status"] == "learning"
    assert_same(devices[:2], tmp_path)
    with laptop.tx() as conn, pytest.raises(files.SyncFileError):
        files.export_bytes(conn, to="NOBODY")


def test_a_protected_sync_file_needs_its_passphrase(devices) -> None:
    laptop, phone, _ = devices
    with laptop.tx() as conn:
        data, _ = files.export_bytes(conn, passphrase="Kaffee und Kuchen ☕")
    assert bundle.is_encrypted(data) and b"German" not in data
    with pytest.raises(files.SyncFileError, match="protected"):
        files.import_bytes(CFG, phone.engine, data)
    with pytest.raises(files.SyncFileError, match="wrong passphrase"):
        files.import_bytes(CFG, phone.engine, data, passphrase="Tee")
    assert files.import_bytes(CFG, phone.engine, data, passphrase="Kaffee und Kuchen ☕")["applied"] > 0
    with pytest.raises(bundle.BundleError):
        bundle.unpack(b"not a sync file")


def test_three_devices_that_never_meet_end_up_the_same_through_a_shared_folder(devices, tmp_path) -> None:
    shared = tmp_path / "Dropbox"
    shared.mkdir()

    def run(device: Device, passphrase: str | None = "geheim") -> dict:
        with device.tx() as conn:
            return folder.sync(conn, shared, passphrase)

    laptop, phone, tablet = devices
    first = run(laptop)
    assert first["written"] and first["read_files"] == 0
    assert run(laptop)["written"] is None  # nothing new: nothing written
    run(phone)
    save(phone, "Haus")
    save(laptop, "Baum", "known")
    run(phone)
    run(tablet)
    save(tablet, "Haus", "known")  # later than the phone's change: it wins everywhere
    run(tablet)
    for device in devices:
        run(device)
    for device in devices:
        run(device)
    assert_same(devices, tmp_path)
    assert word(laptop, "Haus")["status"] == "known" and word(phone, "Baum")["status"] == "known"
    # each device wrote only into its own folder, and every file is encrypted
    names = {p.parent.name for p in (shared / folder.FOLDER).glob("*/*.lingosync")}
    assert names == {"LAPTOP", "PHONE", "TABLET"}
    assert all(bundle.is_encrypted(p.read_bytes()) for p in (shared / folder.FOLDER).glob("*/*.lingosync"))
    with laptop.tx() as conn:  # what each device read stays on it
        assert "sync.folder.state" not in {e["key"][0] for e in changelog.entries(conn) if e["entity"] == "app_settings"}


def test_a_file_still_arriving_is_read_next_time(devices, tmp_path) -> None:
    shared = tmp_path / "Syncthing"
    shared.mkdir()
    laptop, phone, _ = devices
    with laptop.tx() as conn:
        written = folder.sync(conn, shared)["written"]
    path = shared / folder.FOLDER / written
    whole = path.read_bytes()
    path.write_bytes(whole[: len(whole) // 2])  # half copied in
    with phone.tx() as conn:
        result = folder.sync(conn, shared)
    assert result["waiting"] == [written] and result["applied"] == 0
    path.write_bytes(whole)
    with phone.tx() as conn:
        assert folder.sync(conn, shared)["applied"] > 0
    with phone.tx() as conn:
        assert conn.execute(text("SELECT COUNT(*) FROM languages WHERE code = 'de'")).scalar() == 1


def test_the_saved_folder_is_synced_by_the_app_and_says_how_it_went(devices, tmp_path) -> None:
    shared = tmp_path / "OneDrive"
    shared.mkdir()
    laptop = devices[0]
    assert files.sync_configured(CFG, laptop.engine) is None
    with laptop.tx() as conn:
        files.set_folder(conn, shared, "pass")
        assert files.folder_status(conn)["protected"] is True
        with pytest.raises(files.SyncFileError):
            files.set_folder(conn, tmp_path / "missing", None)
    assert files.sync_configured(CFG, laptop.engine)["sent"] > 0
    with laptop.tx() as conn:
        status = files.folder_status(conn)
        assert status["last"]["ok"] is True and status["files_read"] == 1
        assert settings_store.get(conn, folder.PASSPHRASE) == "pass"
    with devices[1].tx() as conn:  # the passphrase never syncs
        files.import_bytes(CFG, devices[1].engine, files.export_bytes(conn)[0])
    with laptop.tx() as conn:
        logged = [json.dumps(e) for e in changelog.entries(conn) if e["entity"] == "app_settings"]
    assert not any("pass" in e and folder.PASSPHRASE in e for e in logged)


def test_the_phone_and_the_computer_read_each_others_sync_files(devices, tmp_path) -> None:
    """The phone's sync files (frontend/src/local/bundle.ts, run under Node) are the computer's format, protected or not."""
    from tests.test_phone_copy import NODE, PhoneDevice, needs_node

    if needs_node.args[0]:
        pytest.skip(needs_node.kwargs["reason"])
    laptop = devices[0]
    save(laptop, "Baum", "known")
    to_phone = tmp_path / "to-phone.lingosync"
    with laptop.tx() as conn:
        files.export_file(conn, to_phone, passphrase="Brücke 7")
    folder_ = tmp_path / "phone"
    folder_.mkdir()
    phone = PhoneDevice(folder_)
    back = tmp_path / "from-phone.lingosync"
    out = phone.run([
        {"importFile": [str(to_phone), "Brücke 7"], "name": "in"},
        {"call": ["POST", "/api/vocab/status", {"lang": "de", "lemma": "Haus", "status": "learning"}], "name": "word"},
        {"exportFile": [str(back), "Brücke 7", "LAPTOP"], "name": "out"},
        {"snapshot": True, "name": "snapshot"},
    ])
    assert out["in"]["applied"] > 0 and out["in"]["errors"] == [] and out["in"]["from"] == "LAPTOP"
    assert out["word"]["status"] == 200, out["word"]
    assert 0 < out["out"]["entries"] < out["in"]["applied"]  # a reply: only what the laptop lacks
    result = files.import_bytes(CFG, laptop.engine, back.read_bytes(), passphrase="Brücke 7")
    assert result["errors"] == [] and result["from"] == "PHONE"
    assert word(laptop, "Haus")["status"] == "learning"
    with laptop.engine.connect() as conn:
        assert changelog.differences(changelog.snapshot(conn), out["snapshot"]) == []
    assert NODE


def test_the_app_saves_a_folder_and_exports_and_imports_sync_files(client, tmp_path) -> None:
    import base64

    shared = tmp_path / "Shared"
    shared.mkdir()
    assert client.post("/api/sync/folder/run").status_code == 409
    assert client.put("/api/sync/folder", json={"path": str(tmp_path / "nope")}).status_code == 422
    saved = client.put("/api/sync/folder", json={"path": str(shared), "passphrase": "pass"}).json()
    assert saved["path"] and saved["protected"] is True and "pass" not in json.dumps(saved)
    ran = client.post("/api/sync/folder/run")
    assert ran.status_code == 200 and ran.json()["sent"] > 0
    assert client.get("/api/sync/folder").json()["last"]["ok"] is True

    exported = client.post("/api/sync/file/export", json={"passphrase": "Schlüssel"})
    assert exported.status_code == 200 and int(exported.headers["X-Lingo-Entries"]) > 0
    assert exported.headers["Content-Disposition"].endswith('.lingosync"')
    header = base64.urlsafe_b64encode("Schlüssel".encode()).decode().rstrip("=")
    again = client.post("/api/sync/file/import", content=exported.content, headers={"X-Lingo-Passphrase": header})
    assert again.status_code == 200 and again.json()["applied"] == 0  # its own changes: all here already
    wrong = client.post("/api/sync/file/import", content=exported.content)
    assert wrong.status_code == 422 and "passphrase" in wrong.json()["detail"]
    assert client.put("/api/sync/folder", json={"path": None}).json()["path"] is None
