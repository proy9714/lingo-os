from __future__ import annotations

import base64
import json
import socket
import time

import httpx
import pytest
from fastapi.testclient import TestClient
from sqlalchemy import text

from app.db import settings_store
from app.sync.crypto import b64d, open_envelope, seal
from app.sync.hlc import HybridClock
from app.sync.ids import new_ulid
from app.sync.listener import Listener, create_sync_app


class Phone:
    """What the app on the phone does: seal requests with the key from the QR code."""

    def __init__(self, sync: TestClient, qr: dict) -> None:
        self.sync, self.qr = sync, qr
        self.device, self.token, self.key = qr["device"], qr["token"], b64d(qr["key"])
        self.clock = HybridClock(new_ulid())

    def call(self, path: str, message: dict, *, ts: float | None = None, key: bytes | None = None):
        body = {"device": self.device, **seal(key or self.key, self.device, {"ts": ts or time.time(), "token": self.token, **message})}
        response = self.sync.post(path, json=body)
        if response.status_code != 200:
            return response.status_code, response.json()
        return 200, open_envelope(self.key, self.device, response.json())

    def rpc(self, method: str, path: str, body=None, query=None):
        return self.call("/sync/rpc", {"method": method, "path": path, "body": body, "query": query})[1]

    def event(self, entity: str, payload: dict, key: str = "") -> dict:
        return {"event_id": new_ulid(), "hlc": self.clock.tick(), "entity": entity, "entity_key": key, "op": "insert", "payload": payload}


@pytest.fixture
def paired(client, cfg):
    engine = client.app.state.engine
    with engine.begin() as conn:
        settings_store.put(conn, "sync.enabled", True)
    offer = client.post("/api/sync/pair", json={"name": "Pixel"}).json()
    qr = json.loads(offer["qr"])
    assert qr["v"] == 1 and qr["hub"][0].startswith("http://") and qr["device"] == offer["device_id"]
    sync = TestClient(create_sync_app(client.app, engine, cfg))
    phone = Phone(sync, qr)
    status, result = phone.call("/sync/pair", {"name": "Pixel"})
    assert status == 200 and result == {"device_id": qr["device"], "paired": True}
    return phone


def test_pairing_needs_sync_on_and_works_once(client, cfg, paired) -> None:
    devices = client.get("/api/sync/status").json()["devices"]
    assert [(d["name"], d["kind"]) for d in devices if d["kind"] == "android"] == [("Pixel", "android")]
    status, error = paired.call("/sync/pair", {"name": "again"})
    assert status == 403 and "already used" in error["error"]
    with client.app.state.engine.begin() as conn:
        settings_store.put(conn, "sync.enabled", False)
    assert client.post("/api/sync/pair", json={}).status_code == 409


def test_rpc_reaches_the_app_but_not_device_management(paired) -> None:
    settings = paired.rpc("GET", "/api/settings")
    assert settings["status"] == 200 and "active_language" in settings["json"]
    blocked = paired.rpc("GET", "/api/sync/status")
    assert blocked["status"] == 403
    assert paired.rpc("GET", "/etc/passwd")["status"] == 403


def test_bad_key_old_requests_and_removed_phones_are_refused(client, paired) -> None:
    status, _ = paired.call("/sync/rpc", {"method": "GET", "path": "/api/settings"}, key=b"\x00" * 32)
    assert status == 403
    status, error = paired.call("/sync/rpc", {"method": "GET", "path": "/api/settings"}, ts=time.time() - 3600)
    assert status == 403 and "too old" in error["error"]
    client.delete(f"/api/devices/{paired.device}")
    status, error = paired.call("/sync/rpc", {"method": "GET", "path": "/api/settings"})
    assert status == 403 and "pair it again" in error["error"]


def test_a_trusted_phone_is_still_checked_and_removing_it_takes_effect_at_once(client, paired) -> None:
    assert paired.rpc("GET", "/api/settings")["status"] == 200  # now trusted for a minute
    with client.app.state.engine.connect() as conn:
        seen = conn.execute(text("SELECT last_seen_at FROM devices WHERE id = :d"), {"d": paired.device}).scalar()
    assert paired.rpc("GET", "/api/settings")["status"] == 200
    with client.app.state.engine.connect() as conn:  # a trusted phone's requests don't write to the database
        assert conn.execute(text("SELECT last_seen_at FROM devices WHERE id = :d"), {"d": paired.device}).scalar() == seen
    real = paired.token
    paired.token = "wrong"
    status, error = paired.call("/sync/rpc", {"method": "GET", "path": "/api/settings"})
    assert status == 403 and "pair it again" in error["error"]
    paired.token = real
    assert paired.rpc("GET", "/api/settings")["status"] == 200
    client.delete(f"/api/devices/{paired.device}")
    status, error = paired.call("/sync/rpc", {"method": "GET", "path": "/api/settings"})
    assert status == 403 and "pair it again" in error["error"]


def test_outbox_is_applied_once_with_last_writer_wins(client, paired) -> None:
    session = new_ulid()
    events = [
        paired.event("lookup", {"lang": "de", "lemma": "Kiste", "reading": "", "pos": "NOUN"}),
        paired.event("word_status", {"lang": "de", "lemma": "Kiste", "reading": "", "pos": "NOUN", "status": "learning", "save": True,
                                     "context": {"sentence": "Die Kiste ist schwer."}}),
        paired.event("activity", {"client_uuid": session, "lang": "de", "activity": "reading", "started_at": "2026-11-20T08:00:00.000Z",
                                  "ended_at": "2026-11-20T08:10:00.000Z", "active_seconds": 600}),
    ]
    status, result = paired.call("/sync/push", {"events": events})
    assert status == 200 and (result["applied"], result["duplicates"], result["errors"]) == (3, 0, [])
    again = paired.call("/sync/push", {"events": events})[1]
    assert again["duplicates"] == 3  # retries never double-count

    longer = paired.event("activity", {"client_uuid": session, "lang": "de", "activity": "reading",
                                       "started_at": "2026-11-20T08:00:00.000Z", "active_seconds": 900})
    assert paired.call("/sync/push", {"events": [longer]})[1]["merged"] == 1

    # a later status change on the laptop beats an older one from the phone
    old = paired.event("word_status", {"lang": "de", "lemma": "Kiste", "reading": "", "status": "known"})
    client.post("/api/vocab/status", json={"lang": "de", "lemma": "Kiste", "status": "familiar"})
    with client.app.state.engine.begin() as conn:
        conn.execute(text("UPDATE user_words SET updated_hlc = NULL, status_changed_at = '2099-01-01T00:00:00.000Z'"))
    assert paired.call("/sync/push", {"events": [old]})[1]["superseded"] == 1
    with client.app.state.engine.begin() as conn:
        conn.execute(text("UPDATE user_words SET status_changed_at = '2026-11-20T09:00:00.000Z', last_lookup_at = NULL"))

    with client.app.state.engine.connect() as conn:
        word = conn.execute(text("SELECT status, saved, lookups FROM user_words")).first()
        seconds = conn.execute(text("SELECT active_seconds FROM activity_sessions WHERE client_uuid = :u"), {"u": session}).scalar()
        context = conn.execute(text("SELECT sentence FROM word_contexts")).scalar()
    assert word == ("familiar", 1, 1) and seconds == 900 and context == "Die Kiste ist schwer."

    pulled = paired.call("/sync/pull", {"since": None})[1]
    assert [(w["lemma"], w["status"]) for w in pulled["words"]] == [("Kiste", "familiar")]
    assert paired.call("/sync/pull", {"since": pulled["until"]})[1]["words"] == []


def test_offline_pack_for_a_text(client, paired) -> None:
    item = client.post("/api/content/text", json={"lang": "de", "title": "Notiz", "text": "Die Kinder spielen im Park.\n\nDann gehen sie nach Hause."}).json()
    pack = paired.rpc("GET", f"/api/packs/{item['id']}")
    assert pack["status"] == 200
    data = pack["json"]
    assert data["kind"] == "text" and data["item"]["title"] == "Notiz"
    assert data["pages"][0]["paragraphs"][0]["text"] == "Die Kinder spielen im Park."
    assert any(t["display"] == "Park" for t in data["pages"][0]["paragraphs"][0]["tokens"])
    listed = paired.rpc("GET", "/api/packs")["json"]
    assert [(p["item_id"], p["status"]) for p in listed] == [(item["id"], "ready")]
    assert client.get("/api/packs").json() == []  # a browser keeps its own list of what it saved


def test_a_phone_uploads_a_file_through_the_encrypted_channel(client, paired) -> None:
    text_bytes = "Die Kinder spielen im Park.\n\nDann gehen sie nach Hause.".encode()
    form = {"fields": {"lang": "de"}, "files": {"file": {"name": "Park.txt", "type": "text/plain", "b64": base64.b64encode(text_bytes).decode()}}}
    status, result = paired.call("/sync/rpc", {"method": "POST", "path": "/api/content/upload", "form": form})
    assert status == 200 and result["status"] == 201, result
    item = client.get(f"/api/content/{result['json']['id']}").json()
    assert item["title"] == "Park" and item["source"] == "upload"
    # the form's text fields reach the API's own checks
    wrong = {**form, "fields": {"lang": "xx"}}
    assert paired.call("/sync/rpc", {"method": "POST", "path": "/api/content/upload", "form": wrong})[1]["status"] >= 400
    # a damaged file, or a form without one, is refused before the API sees it
    damaged = {"fields": {"lang": "de"}, "files": {"file": {"name": "a.txt", "b64": "not base64!"}}}
    assert paired.call("/sync/rpc", {"method": "POST", "path": "/api/content/upload", "form": damaged})[1]["status"] == 400
    assert paired.call("/sync/rpc", {"method": "POST", "path": "/api/content/upload", "form": {"fields": {"lang": "de"}}})[1]["status"] == 400
    # replacing the computer's data from a phone stays refused, upload or not
    backup = {"fields": {}, "files": {"file": {"name": "x.lingo", "b64": base64.b64encode(b"zip").decode()}}}
    assert paired.call("/sync/rpc", {"method": "POST", "path": "/api/data/import", "form": backup})[1]["status"] == 403


def test_listener_starts_and_stops(client, cfg) -> None:
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
    listener = Listener()
    listener.start(create_sync_app(client.app, client.app.state.engine, cfg), port, host="127.0.0.1")
    try:
        assert listener.running
        assert httpx.post(f"http://127.0.0.1:{port}/sync/hello").json() == {"app": "lingo-os", "sync": 1, "log": 1, "packs": 1, "blobs": 1}
    finally:
        listener.stop()
    assert not listener.running


def test_a_test_server_never_takes_a_phone(client, monkeypatch) -> None:
    status = client.get("/api/sync/status").json()
    assert status["data_dir"] and status["temporary"] is True and status["allowed"] is True  # tests run in a temp folder
    monkeypatch.setenv("LINGO_PHONE_SYNC", "off")
    refused = client.post("/api/sync/enable", json={"enabled": True})
    assert refused.status_code == 409 and "LINGO_PHONE_SYNC" in refused.json()["detail"]
    status = client.get("/api/sync/status").json()
    assert status["allowed"] is False and status["enabled"] is False


def test_away_from_home_addresses_reach_paired_phones(client, paired, monkeypatch) -> None:
    from app.sync import hub

    monkeypatch.setattr(hub, "tailscale_addresses", lambda: ["100.101.102.103"])
    status = client.put("/api/sync/addresses", json={"addresses": ["laptop.tail1234.ts.net", " https://laptop.tail1234.ts.net/ "]}).json()
    assert status["extra_addresses"] == ["laptop.tail1234.ts.net"] and status["tailscale"] == ["100.101.102.103"]
    assert client.put("/api/sync/addresses", json={"addresses": ["not a host!"]}).status_code == 422

    code, hello = paired.call("/sync/where", {})  # a phone paired before: learns the new addresses
    assert code == 200
    assert any("100.101.102.103" in h for h in hello["hubs"]) and any("laptop.tail1234.ts.net" in h for h in hello["hubs"])
    assert hello["hubs"][0] not in {h for h in hello["hubs"] if "100.101" in h or "ts.net" in h}  # home Wi-Fi first

    qr = json.loads(client.post("/api/sync/pair", json={"name": "Tablet"}).json()["qr"])
    assert any("ts.net" in h for h in qr["hub"])  # and a phone paired now gets them in its code


def test_a_phone_with_its_own_copy_swaps_change_log_entries(client, paired, tmp_path) -> None:
    """Phase 2: the phone keeps its own database and swaps log entries both ways through the encrypted listener."""
    from app.db import migrate
    from app.db.engine import make_engine
    from app.services import vocab
    from app.sync import changelog

    path = tmp_path / "phone.db"
    migrate.apply_migrations(path, "main")
    phone_db = make_engine(path)
    try:
        with phone_db.begin() as conn:
            changelog.start(conn, "PHONEDB")
        while True:  # first sync: the phone gets everything, a page at a time
            with phone_db.connect() as conn:
                have = changelog.versions(conn)
            status, page = paired.call("/sync/log/pull", {"have": have, "limit": 50})
            assert status == 200
            with phone_db.begin() as conn:
                assert not changelog.receive(conn, page["entries"])["errors"]
            if not page["more"]:
                break
        with phone_db.begin() as conn:  # away from home
            vocab.set_status(conn, "de", "Fenster", "", "learning", pos="NOUN", save=True)
            batch, _ = changelog.missing(conn, page["versions"])
        status, pushed = paired.call("/sync/log/push", {"entries": batch})
        assert status == 200 and pushed["applied"] == len(batch) and not pushed["errors"]
        assert pushed["versions"]["PHONEDB"] == batch[-1]["hlc"]
        words = client.get("/api/vocab/words", params={"lang": "de", "q": "Fenster"}).json()
        assert [w["status"] for w in words["items"] if w["lemma"] == "Fenster"] == ["learning"]
        with client.app.state.engine.connect() as laptop, phone_db.connect() as phone:
            assert changelog.differences(changelog.snapshot(laptop), changelog.snapshot(phone)) == []
    finally:
        phone_db.dispose()


def test_a_sync_shows_its_progress_on_the_computer(client, paired) -> None:
    """The first pull page says how many entries there are in all; the phone's progress shows on the computer until it's done."""
    from app.sync import activity

    activity.clear()
    assert client.get("/api/sync/activity").json() == {"syncs": []}
    status, page = paired.call("/sync/log/pull", {"have": {}, "limit": 5, "count": True, "progress": {"fraction": 0.1, "phase": "receiving", "seconds_left": 12}})
    assert status == 200
    assert page["remaining"] >= len(page["entries"]) and (page["remaining"] > 5) == page["more"]
    status, later = paired.call("/sync/log/pull", {"have": {}, "limit": 5})
    assert "remaining" not in later  # only counted when asked (the first page)

    [sync] = client.get("/api/sync/activity").json()["syncs"]
    assert sync["state"] == "syncing" and sync["fraction"] == 0.1 and sync["seconds_left"] == 12 and sync["name"]

    status, _ = paired.call("/sync/log/done", {"ok": True})
    assert status == 200
    [sync] = client.get("/api/sync/activity").json()["syncs"]
    assert sync["state"] == "done" and sync["fraction"] == 1.0

    activity.clear()
    paired.call("/sync/log/pull", {"have": {}, "limit": 5, "progress": {"fraction": 0.4}})
    paired.call("/sync/log/done", {"ok": False})  # cut off: the computer says so instead of "done"
    assert client.get("/api/sync/activity").json()["syncs"][0]["state"] == "interrupted"
    activity.clear()


def test_a_phone_that_disconnects_or_pairs_again_leaves_one_pairing_listed(client, cfg, paired) -> None:
    """Disconnecting ends the pairing on the computer; a new code replaces the one before; and a phone that paired anew
    while the computer was out of reach is known by its copy of your data, so its older pairing goes when it syncs."""
    engine = client.app.state.engine

    def listed() -> list[str]:
        return [d["id"] for d in client.get("/api/sync/status").json()["devices"] if d["kind"] == "android" and not d["revoked_at"]]

    def pair_again(**message) -> Phone:
        qr = json.loads(client.post("/api/sync/pair", json={"name": "Pixel"}).json()["qr"])
        assert qr["copy"]  # the computer's copy of your data: the phone keeps its own when it pairs this one again
        phone = Phone(paired.sync, qr)
        assert phone.call("/sync/pair", {"name": "Pixel", **message})[0] == 200
        return phone

    # 1. a new code while paired: the old pairing is replaced
    second = pair_again(replaces=paired.device)
    assert listed() == [second.device]
    assert paired.call("/sync/rpc", {"method": "GET", "path": "/api/settings"})[0] == 403
    # 2. disconnecting: the computer ends it too
    assert second.call("/sync/unpair", {}) == (200, {"unpaired": True})
    assert listed() == []
    # 3. disconnected out of reach, then paired again: its first sync names its copy, and the older pairing goes
    third = pair_again()
    assert third.call("/sync/log/pull", {"have": {}, "limit": 10, "count": True, "copy": "PHONECOPY"})[0] == 200
    fourth = pair_again()
    assert set(listed()) == {third.device, fourth.device}
    assert fourth.call("/sync/log/pull", {"have": {}, "limit": 10, "count": True, "copy": "PHONECOPY"})[0] == 200
    assert listed() == [fourth.device]
    assert third.call("/sync/rpc", {"method": "GET", "path": "/api/settings"})[0] == 403
    with engine.connect() as conn:
        assert conn.execute(text("SELECT copy_id FROM devices WHERE id = :d"), {"d": fourth.device}).scalar() == "PHONECOPY"


def test_items_travel_by_their_global_id_because_each_device_numbers_them_its_own_way(client, paired) -> None:
    add = lambda title: client.post("/api/content/text", json={"lang": "de", "title": title, "text": "Die Kinder spielen im Park."}).json()["id"]  # noqa: E731
    first, second = add("Eins"), add("Zwei")
    with client.app.state.engine.connect() as conn:
        gid = conn.execute(text("SELECT gid FROM content_items WHERE id = :i"), {"i": second}).scalar()

    def asks(path: str, content_gid: str, method: str = "GET", body=None) -> dict:
        return paired.call("/sync/rpc", {"method": method, "path": path, "body": body, "content_gid": content_gid})[1]

    # the phone's own number for "Zwei" happens to be the computer's number for "Eins"
    assert asks(f"/api/content/{first}", gid)["json"]["title"] == "Zwei"
    assert asks(f"/api/content/{first}", "nowhere")["status"] == 404
    asks(f"/api/content/{first}/dismiss", gid, "POST")
    with client.app.state.engine.connect() as conn:
        status = dict(conn.execute(text("SELECT title, status FROM content_items WHERE title IN ('Eins', 'Zwei')")).all())
    assert status["Zwei"] == "dismissed" and status["Eins"] != "dismissed"
    # and what the computer answers names its items the same way
    assert [p["item_gid"] for p in paired.rpc("GET", "/api/packs")["json"]] == []
    paired.rpc("GET", f"/api/packs/{second}")
    assert [p["item_gid"] for p in paired.rpc("GET", "/api/packs")["json"]] == [gid]
