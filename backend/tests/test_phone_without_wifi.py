"""A phone that never reaches the computer over Wi-Fi (docs/SYNC.md, phases 6 and 7): it keeps in sync through a shared
folder or sync files, both ways, gets the packs its light engine needs (suggestions, word ranks, the Level Lab pool) the
same way, and both devices end up with the same data, also when the two changed the same thing meanwhile.

The phone is the app's own code (frontend/src/local/*.ts) run under Node by tests/tools/phone-device.ts, the folder a
real folder on disk, as the Android app's Folder plugin shows a folder you chose."""

from __future__ import annotations

from pathlib import Path

import pytest
from sqlalchemy import text

from app.sync import bundle, changelog, files, folder, phone_packs
from tests.test_phone_copy import PhoneDevice, _make_some_data, needs_node

pytestmark = needs_node


@pytest.fixture(autouse=True)
def no_downloads(monkeypatch):
    """A language added on the phone reaches the computer: here, without fetching its dictionary and word splitter."""
    fetched: list = []
    monkeypatch.setattr("app.services.backup._download_missing", lambda cfg, engine: fetched.append(engine) or [])
    return fetched


def computer_snapshot(client) -> dict:  # noqa: ANN001
    with client.app.state.engine.connect() as conn:
        return changelog.snapshot(conn)


def assert_same(client, phone_snapshot: dict) -> None:  # noqa: ANN001
    diff = changelog.differences(computer_snapshot(client), phone_snapshot)
    assert diff == [], [(d["entity"], d["key"]) for d in diff]


def word_status(client, lemma: str) -> str | None:  # noqa: ANN001
    with client.app.state.engine.connect() as conn:
        return conn.execute(
            text("SELECT w.status FROM user_words w JOIN lexemes l ON l.id = w.lexeme_id WHERE l.lemma = :l"), {"l": lemma}
        ).scalar()



def computer_sync(client, shared: Path, passphrase: str | None = None) -> dict:  # noqa: ANN001
    return files.sync_folder(client.app.state.cfg, client.app.state.engine, shared, passphrase)


def test_a_phone_and_the_computer_stay_in_sync_through_a_shared_folder_both_ways(client, tmp_path: Path) -> None:
    ids = _make_some_data(client)
    shared = tmp_path / "Syncthing"
    shared.mkdir()
    phone = PhoneDevice(tmp_path / "phone-1")
    (tmp_path / "phone-1").mkdir()

    first = computer_sync(client, shared, "Brücke 7")
    assert first["sent"] > 0 and first["packs"] is True
    mine = shared / folder.FOLDER / changelog.summary(client.app.state.engine.connect())["device"]
    assert (mine / folder.PACKS).exists()

    out = phone.run([
        {"folderSync": [str(shared), "Brücke 7"], "name": "in"},
        {"packVersions": "de", "name": "packs"},
        {"call": ["GET", "/api/feed?lang=de&shelf=watch", None], "name": "feed"},
        {"call": ["POST", "/api/vocab/status", {"lang": "de", "lemma": "Baum", "status": "learning"}], "name": "word"},
        {"call": ["POST", "/api/activity/manual", {"language": "de", "activity": "reading", "minutes": 15, "title": "Zeitung"}], "name": "minutes"},
        {"folderSync": [str(shared), "Brücke 7"], "name": "out"},
        {"snapshot": True, "name": "snapshot"},
    ])
    assert out["in"]["applied"] > 0 and out["in"]["errors"] == [] and out["in"]["waiting"] == []
    assert out["in"]["packs"] >= 1  # the suggestions at least (this test computer has no frequency list or dictionary)
    assert out["packs"]["suggestions"]
    assert out["feed"]["status"] == 200
    computer_feed = client.get("/api/feed", params={"lang": "de", "shelf": "watch"}).json()["items"]
    assert [i["title"] for i in out["feed"]["json"]["items"]] == [i["title"] for i in computer_feed]
    assert out["word"]["status"] == 200 and out["minutes"]["status"] == 200, (out["word"], out["minutes"])
    assert out["out"]["sent"] > 0 and out["out"]["written"].startswith("PHONE/")

    back = computer_sync(client, shared, "Brücke 7")
    assert back["applied"] > 0 and back["errors"] == []
    assert back["read_files"] == 1  # the phone's one file: never the computer's own packs
    assert word_status(client, "Baum") == "learning"
    assert client.get("/api/stats/today", params={"lang": "de"}).json()["today_minutes"] >= 15
    # what the computer worked out from the phone's changes (its recommendation weights) goes out next time
    computer_sync(client, shared, "Brücke 7")
    settled = phone.run([{"folderSync": [str(shared), "Brücke 7"], "name": "s"}, {"snapshot": True, "name": "snapshot"}])
    assert settled["s"]["errors"] == []
    assert_same(client, settled["snapshot"])
    assert out["snapshot"]

    # nothing new: nothing written either way, and the packs aren't put there again
    again = computer_sync(client, shared, "Brücke 7")
    assert again["sent"] == 0 and again["packs"] is False
    quiet = phone.run([{"folderSync": [str(shared), "Brücke 7"], "name": "q"}])["q"]
    assert quiet["sent"] == 0 and quiet["applied"] == 0 and quiet["packs"] == 0
    assert ids


def test_the_same_thing_changed_on_both_devices_before_they_sync_ends_up_the_same(client, tmp_path: Path) -> None:
    _make_some_data(client)
    shared = tmp_path / "Drive"
    shared.mkdir()
    (tmp_path / "p").mkdir()
    phone = PhoneDevice(tmp_path / "p")
    computer_sync(client, shared)
    phone.run([{"folderSync": [str(shared), None]}])

    # both change the word Haus and the goal, apart
    client.post("/api/vocab/status", json={"lang": "de", "lemma": "Haus", "status": "known"})
    client.patch("/api/settings", json={"goals": {"de": 60}})
    out = phone.run([
        {"call": ["POST", "/api/vocab/status", {"lang": "de", "lemma": "Haus", "status": "learning"}]},
        {"call": ["POST", "/api/vocab/status", {"lang": "de", "lemma": "laufen", "status": "learning"}]},
        {"folderSync": [str(shared), None], "name": "sync"},
    ])
    assert out["sync"]["errors"] == []
    computer_sync(client, shared)
    final = phone.run([{"folderSync": [str(shared), None]}, {"snapshot": True, "name": "snapshot"}])
    assert_same(client, final["snapshot"])  # whichever change was later won, on both
    assert word_status(client, "laufen") == "learning"


def test_a_wrong_passphrase_is_said_and_nothing_is_merged(client, tmp_path: Path) -> None:
    _make_some_data(client)
    shared = tmp_path / "Shared"
    shared.mkdir()
    (tmp_path / "p").mkdir()
    computer_sync(client, shared, "right")
    out = PhoneDevice(tmp_path / "p").run([{"folderSync": [str(shared), "wrong"], "name": "s"}, {"versions": True, "name": "v"}])
    assert "passphrase" in out["s"]["error"]
    assert len(out["v"]) <= 1  # only its own entries, if any


def test_a_sync_file_from_the_computer_carries_the_phones_packs(client, tmp_path: Path) -> None:
    _make_some_data(client)
    cfg = client.app.state.cfg
    with client.app.state.engine.connect() as conn:
        data, count = files.export_bytes(conn, cfg=cfg)
        made = phone_packs.all_packs(cfg, conn)
    body = bundle.unpack(data)
    assert count > 0 and "de" in body["packs"] and body["packs"]["de"]["suggestions"]["version"]
    assert body["packs"] == made
    # the computer reads such a file as any other (it has no use for the packs)
    assert files.import_bytes(cfg, client.app.state.engine, data)["applied"] == 0
    # without cfg (a device that has no packs to give), none
    with client.app.state.engine.connect() as conn:
        assert "packs" not in bundle.unpack(files.export_bytes(conn)[0])

    path = tmp_path / "to-phone.lingosync"
    path.write_bytes(data)
    (tmp_path / "p").mkdir()
    out = PhoneDevice(tmp_path / "p").run([
        {"importFile": [str(path), None], "name": "in"},
        {"packVersions": "de", "name": "packs"},
        {"packVersions": "es", "name": "packs_es"},
        {"importFile": [str(path), None], "name": "again"},
    ])
    assert out["in"]["errors"] == [] and out["in"]["packs"] >= 1
    assert out["packs"]["suggestions"] == made["de"]["suggestions"]["version"]
    assert out["packs_es"].get("suggestions") == made["es"]["suggestions"]["version"]  # every language you learn
    assert out["again"]["applied"] == 0 and out["again"]["packs"] == 0  # unchanged packs aren't stored again


def test_two_phones_and_the_computer_through_one_folder(client, tmp_path: Path) -> None:
    """Each device writes only its own folder; a change made on one phone reaches the other phone with the computer
    switched off (never syncing again until the end)."""
    _make_some_data(client)
    shared = tmp_path / "Shared"
    shared.mkdir()
    (tmp_path / "a").mkdir()
    (tmp_path / "b").mkdir()
    a, b = PhoneDevice(tmp_path / "a", "PHONEA"), PhoneDevice(tmp_path / "b", "PHONEB")
    computer_sync(client, shared)
    a.run([{"folderSync": [str(shared), None]}, {"call": ["POST", "/api/vocab/status", {"lang": "de", "lemma": "Fenster", "status": "learning"}]},
           {"folderSync": [str(shared), None]}])
    got = b.run([
        {"folderSync": [str(shared), None], "name": "sync"},
        {"tables": True, "name": "tables"},
        {"call": ["POST", "/api/vocab/status", {"lang": "de", "lemma": "Stuhl", "status": "known"}]},
        {"folderSync": [str(shared), None]},
    ])
    assert got["sync"]["errors"] == []
    assert any('"Fenster"' in row for row in got["tables"]["lexemes"])  # from phone A, the computer off
    from_b = a.run([{"folderSync": [str(shared), None]}, {"tables": True, "name": "tables"}])
    assert any('"Stuhl"' in row for row in from_b["tables"]["lexemes"])
    assert sorted(p.name for p in (shared / folder.FOLDER).iterdir()) == sorted(
        ["PHONEA", "PHONEB", changelog.summary(client.app.state.engine.connect())["device"]]
    )
    for _ in range(2):  # the second round carries what the computer worked out from the first
        computer_sync(client, shared)
        snaps = [p.run([{"folderSync": [str(shared), None]}, {"snapshot": True, "name": "s"}])["s"] for p in (a, b)]
    assert word_status(client, "Fenster") == "learning" and word_status(client, "Stuhl") == "known"
    for snap in snaps:
        assert_same(client, snap)


def test_a_file_the_folder_service_is_still_copying_is_read_next_time(client, tmp_path: Path) -> None:
    _make_some_data(client)
    shared = tmp_path / "Shared"
    shared.mkdir()
    (tmp_path / "p").mkdir()
    phone = PhoneDevice(tmp_path / "p")
    computer_sync(client, shared)
    written = sorted((shared / folder.FOLDER).glob(f"*/*{bundle.SUFFIX}"))
    change = next(p for p in written if p.name != folder.PACKS)
    whole = change.read_bytes()
    change.write_bytes(whole[: len(whole) // 2])
    first = phone.run([{"folderSync": [str(shared), None], "name": "s"}])["s"]
    assert first["waiting"] and first["applied"] == 0
    change.write_bytes(whole)
    second = phone.run([{"folderSync": [str(shared), None], "name": "s"}])["s"]
    assert second["waiting"] == [] and second["applied"] > 0
    with client.app.state.engine.connect() as conn:
        assert conn.execute(text("SELECT COUNT(*) FROM languages")).scalar()


@pytest.mark.parametrize("protected", [False, True])
def test_the_phones_own_folder_file_names_follow_the_computers(client, tmp_path: Path, protected: bool) -> None:
    passphrase = "pass" if protected else None
    _make_some_data(client)
    shared = tmp_path / "Shared"
    shared.mkdir()
    (tmp_path / "p").mkdir()
    computer_sync(client, shared, passphrase)
    out = PhoneDevice(tmp_path / "p").run([
        {"folderSync": [str(shared), passphrase]},
        {"call": ["POST", "/api/vocab/status", {"lang": "de", "lemma": "Tisch", "status": "learning"}], "name": "word"},
        {"folderSync": [str(shared), passphrase], "name": "out"},
    ])
    assert out["word"]["status"] == 200 and out["out"]["sent"] > 0
    names = [p.name for p in (shared / folder.FOLDER / "PHONE").iterdir()]
    assert len(names) == 1 and names[0].endswith(bundle.SUFFIX) and not names[0].startswith(".")
    assert bundle.is_encrypted((shared / folder.FOLDER / "PHONE" / names[0]).read_bytes()) is protected
    assert computer_sync(client, shared, passphrase)["errors"] == []
    assert word_status(client, "Tisch") == "learning"


def test_a_phone_used_alone_first_joins_the_computer_later_and_nothing_is_lost(client, tmp_path: Path, no_downloads) -> None:
    """Weeks on the phone alone (German, and French the computer doesn't have), then a shared folder with the
    computer, which has German data of its own: afterwards both have everything, the same."""
    _make_some_data(client)
    shared = tmp_path / "Shared"
    shared.mkdir()
    (tmp_path / "p").mkdir()
    phone = PhoneDevice(tmp_path / "p", "PALONE")
    alone = phone.run([
        {"call": ["POST", "/api/languages", {"code": "de"}], "name": "de"},
        {"call": ["POST", "/api/languages", {"code": "fr"}], "name": "fr"},
        {"call": ["POST", "/api/vocab/status", {"lang": "de", "lemma": "Brot", "status": "learning"}]},
        {"call": ["POST", "/api/vocab/status", {"lang": "fr", "lemma": "pain", "status": "learning"}]},
        {"call": ["POST", "/api/activity/manual", {"language": "fr", "activity": "podcast", "minutes": 30, "title": "Balado"}]},
        {"call": ["POST", "/api/vocab/status", {"lang": "de", "lemma": "gehen", "status": "learning"}]},  # the computer says known
        {"folderSync": [str(shared), None], "name": "first"},
    ])
    assert alone["de"]["status"] == 200 and alone["fr"]["status"] == 200, (alone["de"], alone["fr"])
    assert alone["first"]["sent"] > 0 and alone["first"]["applied"] == 0  # nothing there yet

    computer_sync(client, shared)
    with client.app.state.engine.connect() as conn:
        assert conn.execute(text("SELECT enabled FROM languages WHERE code = 'fr'")).scalar() == 1
    assert word_status(client, "Brot") == "learning" and word_status(client, "pain") == "learning"
    assert no_downloads  # the computer sets French up for itself

    for _ in range(2):
        phone.run([{"folderSync": [str(shared), None]}])
        computer_sync(client, shared)
    final = phone.run([{"folderSync": [str(shared), None]}, {"snapshot": True, "name": "s"},
                       {"call": ["GET", "/api/stats/today?lang=fr", None], "name": "fr_today"}])
    assert_same(client, final["s"])
    assert word_status(client, "Haus") == "learning"  # the computer's own words stay
    assert final["fr_today"]["json"]["today_minutes"] == client.get("/api/stats/today", params={"lang": "fr"}).json()["today_minutes"] >= 30


def test_after_the_computer_is_restored_the_phones_changes_still_reach_it(client, tmp_path: Path) -> None:
    """A backup, then a week of changes on the phone (synced through the folder), then the computer is restored: the
    next sync brings the phone's changes back to it, and the two end up the same."""
    from app.services import backup

    _make_some_data(client)
    cfg, engine = client.app.state.cfg, client.app.state.engine
    shared = tmp_path / "Shared"
    shared.mkdir()
    (tmp_path / "p").mkdir()
    phone = PhoneDevice(tmp_path / "p")
    computer_sync(client, shared)
    phone.run([{"folderSync": [str(shared), None]}])
    made = backup.run(cfg, engine, force=True)
    assert made["ok"], made

    phone.run([
        {"call": ["POST", "/api/vocab/status", {"lang": "de", "lemma": "Garten", "status": "learning"}]},
        {"folderSync": [str(shared), None]},
    ])
    computer_sync(client, shared)
    assert word_status(client, "Garten") == "learning"

    backup.restore(cfg, engine, Path(made["path"]))
    assert word_status(client, "Garten") is None  # exactly as at the backup
    client.post("/api/vocab/status", json={"lang": "de", "lemma": "Wald", "status": "known"})  # a change after the restore
    computer_sync(client, shared)
    assert word_status(client, "Garten") == "learning"  # back from the folder
    for _ in range(2):
        phone.run([{"folderSync": [str(shared), None]}])
        computer_sync(client, shared)
    final = phone.run([{"folderSync": [str(shared), None]}, {"snapshot": True, "name": "s"}])
    assert_same(client, final["s"])
    assert word_status(client, "Wald") == "known" and word_status(client, "Garten") == "learning"
