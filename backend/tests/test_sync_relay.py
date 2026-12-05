"""Optional sync accounts (docs/SYNC.md, phase 7): devices sync through a relay that keeps their changes as blobs it
can't read. The relay runs for real here (a thread), so the phone, under Node, syncs through it too."""

from __future__ import annotations

import socket
import threading
import time
from pathlib import Path
from types import SimpleNamespace

import pytest
import uvicorn
from sqlalchemy import text

from app.sync import accounts, changelog, relay
from app.sync.relay_server import create_relay_app
from tests.test_sync_files import save
from tests.test_sync_merge import Device, assert_same, word

CFG = SimpleNamespace()
PASS = "korrekt Pferd Batterie"


@pytest.fixture(autouse=True)
def no_downloads(monkeypatch):
    monkeypatch.setattr("app.services.backup._download_missing", lambda cfg, engine: [])


@pytest.fixture
def devices(tmp_path: Path):
    made = [Device(tmp_path / f"{n}.db", n) for n in ("LAPTOP", "DESKTOP")]
    with made[0].tx() as conn:
        conn.execute(text("INSERT INTO languages (code, name, native_name) VALUES ('de', 'German', 'Deutsch')"))
    yield made
    for device in made:
        device.close()


@pytest.fixture
def relay_url(tmp_path: Path):
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    server = uvicorn.Server(uvicorn.Config(create_relay_app(tmp_path / "relay", invite="tea"), host="127.0.0.1", port=port, log_level="warning"))
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    for _ in range(100):
        if server.started:
            break
        time.sleep(0.05)
    yield f"http://127.0.0.1:{port}"
    server.should_exit = True
    thread.join(5)


def sync(device: Device) -> dict:
    return relay.sync_configured(CFG, device.engine)


def test_keys_come_from_the_name_and_passphrase_and_the_name_is_normalised() -> None:
    a = accounts.derive("  Ana@Example.org ", PASS)
    assert a == accounts.derive("ana@example.org", PASS)
    assert a.account != accounts.derive("ana@example.org", PASS + "!").account or a.auth != accounts.derive("ana@example.org", PASS + "!").auth
    assert len({a.auth, a.enc}) == 2 and len(a.account) == 64
    with pytest.raises(accounts.AccountError):
        accounts.derive("ana", "short")
    blob = a.seal({"format": "lingo-changes", "entries": [{"hlc": "x"}]})
    assert a.open(blob)["entries"] == [{"hlc": "x"}]
    with pytest.raises(accounts.AccountError):
        accounts.derive("ana@example.org", "another passphrase").open(blob)


def test_two_computers_sync_through_the_relay_which_cannot_read_anything(devices, relay_url, tmp_path) -> None:
    laptop, desktop = devices
    with laptop.tx() as conn, pytest.raises(relay.RelayError, match="invite"):
        relay.sign_in(conn, relay_url, "ana@example.org", PASS)
    with laptop.tx() as conn:
        assert relay.sign_in(conn, relay_url, "ana@example.org", PASS, invite="tea")["created"] is True
    with desktop.tx() as conn, pytest.raises(relay.RelayError, match="another passphrase"):
        relay.sign_in(conn, relay_url, "ana@example.org", "not the passphrase")
    with desktop.tx() as conn:
        assert relay.sign_in(conn, relay_url, "Ana@example.org", PASS)["created"] is False

    first = sync(laptop)
    assert first["sent"] > 0
    assert sync(laptop)["sent"] == 0 and sync(laptop)["read_blobs"] == 0  # its own blob isn't read back
    save(laptop, "Haus")
    sync(laptop)
    assert sync(desktop)["applied"] > 0
    save(desktop, "Haus", "known")
    save(desktop, "Baum")
    sync(desktop)
    sync(laptop)
    assert word(laptop, "Haus")["status"] == "known" and word(laptop, "Baum")["status"] == "learning"
    assert_same(devices, tmp_path)

    stored = (tmp_path / "relay" / "relay.db").read_bytes()
    for secret in (b"Haus", b"Baum", b"German", b"ana@example.org", PASS.encode()):
        assert secret not in stored
    with laptop.tx() as conn:  # the keys stay on the device: never in the log, never the passphrase
        logged = str([e for e in changelog.entries(conn) if e["entity"] == "app_settings"])
        assert "sync.relay" not in logged
        assert PASS not in str(conn.execute(text("SELECT value_json FROM app_settings WHERE key LIKE 'sync.relay%'")).all())
        assert relay.status(conn)["last"]["ok"] is True

    with laptop.tx() as conn:  # signing out with --delete empties the relay
        relay.configured(conn).delete()
        relay.sign_out(conn)
        assert relay.status(conn)["signed_in"] is False
    assert sync(laptop) is None
    with pytest.raises(relay.RelayError):
        sync(desktop)


def test_the_phone_works_out_the_same_keys_and_syncs_through_the_relay(devices, relay_url, tmp_path) -> None:
    from tests.test_phone_copy import PhoneDevice, needs_node

    if needs_node.args[0]:
        pytest.skip(needs_node.kwargs["reason"])
    laptop = devices[0]
    with laptop.tx() as conn:
        relay.sign_in(conn, relay_url, "ana@example.org", PASS, invite="tea")
    save(laptop, "Baum", "known")
    sync(laptop)

    folder = tmp_path / "phone"
    folder.mkdir()
    out = PhoneDevice(folder).run([
        {"relayKeys": ["  ANA@example.org", PASS], "name": "keys"},
        {"relaySignIn": [relay_url, "ana@example.org", PASS], "name": "signin"},
        {"relaySync": True, "name": "first"},
        {"call": ["POST", "/api/vocab/status", {"lang": "de", "lemma": "Haus", "status": "learning"}], "name": "word"},
        {"relaySync": True, "name": "second"},
        {"snapshot": True, "name": "snapshot"},
    ])
    assert out["keys"] == accounts.derive("ana@example.org", PASS).stored()
    assert out["signin"]["created"] is False
    assert out["first"]["applied"] > 0 and out["first"]["errors"] == []
    assert out["second"]["sent"] > 0
    sync(laptop)
    assert word(laptop, "Haus")["status"] == "learning"
    with laptop.engine.connect() as conn:
        assert changelog.differences(changelog.snapshot(conn), out["snapshot"]) == []


def test_the_app_signs_in_syncs_and_signs_out(client, relay_url) -> None:
    assert client.get("/api/sync/relay").json()["signed_in"] is False
    assert client.post("/api/sync/relay/run").status_code == 409
    bad = client.put("/api/sync/relay", json={"url": relay_url, "name": "bo", "passphrase": PASS})
    assert bad.status_code == 422 and "invite" in bad.json()["detail"]
    signed = client.put("/api/sync/relay", json={"url": relay_url, "name": "bo", "passphrase": PASS, "invite": "tea"}).json()
    assert signed["signed_in"] is True and signed["created"] is True and PASS not in str(signed)
    ran = client.post("/api/sync/relay/run")
    assert ran.status_code == 200 and ran.json()["sent"] > 0
    assert client.delete("/api/sync/relay", params={"delete": True}).json()["signed_in"] is False
