"""Work one device asks another to do, and whole files between devices (docs/PEERS.md, phase F)."""

from __future__ import annotations

import base64
import dataclasses
import hashlib
import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import text

from app.db import settings_store
from app.jobs.runner import HANDLERS, JobContext
from app.main import create_app
from app.services import content, manga, work_requests
from app.services.manga import inbox_root
from app.sync import blobs, changelog, files
from tests.test_manga import make_mokuro_volume, png
from tests.test_phase3 import _epub
from tests.test_phone_copy import NODE
from tests.test_sync_hub import paired  # noqa: F401 - a fixture


class Computer:
    def __init__(self, cfg, client) -> None:  # noqa: ANN001
        self.cfg, self.client, self.engine = cfg, client, client.app.state.engine

    def one(self, sql: str, **params):  # noqa: ANN003, ANN201
        with self.engine.connect() as conn:
            return conn.execute(text(sql), params).scalar()

    def run(self, sql: str, **params) -> None:  # noqa: ANN003
        with self.engine.begin() as conn:
            conn.execute(text(sql), params)

    def requests(self) -> list[dict]:
        return self.client.get("/api/work-requests").json()["requests"]

    def tick(self) -> None:
        work_requests.tick(self.cfg, self.engine)

    def work(self) -> None:
        """Do the queued jobs that a request made, as the worker would."""
        with self.engine.begin() as conn:
            waiting = conn.execute(text("SELECT id, kind, payload_json FROM jobs WHERE status = 'queued' AND kind IN ('transcribe', 'ocr_manga')")).all()
        for job, kind, payload in waiting:
            try:
                HANDLERS[kind](JobContext(self.engine, self.cfg, job, json.loads(payload)))
                self.run("UPDATE jobs SET status = 'done' WHERE id = :i", i=job)
            except Exception as exc:  # noqa: BLE001
                self.run("UPDATE jobs SET status = 'failed', error = :e WHERE id = :i", i=job, e=str(exc))


@pytest.fixture(autouse=True)
def ready(monkeypatch):
    monkeypatch.setattr("app.ingest.whisper.model_ready", lambda cfg, size: True)
    monkeypatch.setattr("app.services.backup._download_missing", lambda cfg, engine: [])

    def listen(ctx: JobContext) -> dict:
        from app.ingest.subtitles import Cue

        with ctx.engine.begin() as conn:
            content.save_transcript(conn, ctx.payload["item_id"], "de", "whisper", "whisper", [Cue(0, 1500, "Das Haus ist groß."), Cue(1500, 3000, "Ich gehe heim.")])
        return {}

    monkeypatch.setitem(HANDLERS, "transcribe", listen)


@pytest.fixture
def computers(cfg, client, tmp_path):
    """Two computers that sync with each other."""
    other = dataclasses.replace(cfg, data_dir=tmp_path / "other")
    with TestClient(create_app(other, run_jobs=False), base_url="http://127.0.0.1:8787") as second:
        yield Computer(cfg, client), Computer(other, second)


def swap(a: Computer, b: Computer) -> None:
    from app.sync.arrivals import after_receive

    for one, two in ((a, b), (b, a)):
        with one.engine.connect() as source, two.engine.connect() as target:
            batch, _ = changelog.missing(source, changelog.versions(target), limit=50_000)
        with two.engine.begin() as conn:
            assert changelog.receive(conn, batch)["errors"] == []
        after_receive(two.cfg, two.engine, batch)


def carry(giver: Computer, taker: Computer) -> list[str]:
    """Bring `taker` every file it wants from `giver`."""
    brought = []
    for want in blobs.wanted(taker.cfg, taker.engine):
        have = want["have"]
        while have < want["bytes"]:
            data, _ = blobs.read_chunk(giver.cfg, giver.engine, want["sha256"], have)
            have = blobs.take_chunk(taker.cfg, taker.engine, want["sha256"], have, data)["received"]
        brought.append(want["sha256"])
    return brought


def video(computer: Computer, external_id: str = "abcdefghijk", **more) -> int:  # noqa: ANN003
    with computer.engine.begin() as conn:
        return conn.execute(
            text(
                "INSERT INTO content_items (language_code, type, title, origin, source, external_id, status, duration_sec, metadata_json) "
                "VALUES ('de', :k, 'Video', 'user_added', :s, :e, 'library', :d, :m)"
            ),
            {"k": more.get("type", "youtube"), "s": more.get("source", "youtube"), "e": external_id, "d": more.get("seconds", 60),
             "m": json.dumps(more.get("metadata", {}))},
        ).lastrowid


def ask(computer: Computer, item_id: int, what: str = "transcribe") -> dict:
    return computer.client.post("/api/work-requests", json={"item_id": item_id, "what": what}).json()


def test_a_request_is_done_and_its_text_comes_back(computers) -> None:
    desk, laptop = computers
    item = video(desk)
    made = ask(desk, item)
    assert made["status"] == "waiting" and ask(desk, item)["id"] == made["id"]
    swap(desk, laptop)  # arrives, and is taken at once
    assert laptop.requests()[0]["status"] == "working"
    laptop.work()
    laptop.tick()
    swap(laptop, desk)
    assert desk.requests()[0]["status"] == "done"
    assert len(carry(laptop, desk)) == 1
    lines = desk.one("SELECT group_concat(c.text, ' ') FROM transcript_cues c JOIN transcripts t ON t.id = c.transcript_id WHERE t.content_item_id = :i", i=item)
    assert lines == "Das Haus ist groß. Ich gehe heim."
    assert desk.one("SELECT analysis_status FROM content_items WHERE id = :i", i=item) == "done"
    assert blobs.wanted(desk.cfg, desk.engine) == [] and list(blobs.root(desk.cfg).iterdir()) == []


def test_only_known_work_on_what_the_item_names(computers) -> None:
    desk, laptop = computers
    item = video(desk)
    assert desk.client.post("/api/work-requests", json={"item_id": item, "what": "run-a-command"}).status_code == 400
    assert desk.client.post("/api/work-requests", json={"item_id": item, "what": "manga-ocr"}).status_code == 400
    assert desk.client.post("/api/work-requests", json={"item_id": 999, "what": "transcribe"}).status_code == 404
    bad = [
        video(desk, "../../x; rm"),
        video(desk, "ep1", type="podcast_episode", source="rss", metadata={"enclosure_url": "http://127.0.0.1:8787/api/settings"}),
        video(desk, "ep2", type="podcast_episode", source="rss", metadata={"enclosure_url": "file:///C:/secret.mp3"}),
        video(desk, "longlonglon", seconds=5 * 3600),
    ]
    for each in bad:
        ask(desk, each)
    # another app's row, or a hand-made one: kept, never taken
    desk.run("INSERT INTO work_requests (content_item_id, what, asked_by, asked_at) VALUES (:i, 'run-a-command', 'X', '2026-01-01')", i=item)
    swap(desk, laptop)
    assert laptop.one("SELECT COUNT(*) FROM jobs WHERE kind = 'transcribe'") == 0
    states = {r["item_id"]: r["status"] for r in laptop.requests()}
    assert [states[laptop.one("SELECT id FROM content_items WHERE gid = :g", g=desk.one("SELECT gid FROM content_items WHERE id = :i", i=i))] for i in bad] == ["failed"] * 4
    assert laptop.one("SELECT COUNT(*) FROM work_claims WHERE what = 'run-a-command'") == 0


def test_two_computers_take_it_and_the_earlier_claim_wins(computers) -> None:
    desk, laptop = computers
    item = video(desk)
    ask(desk, item)
    with desk.engine.connect() as source, laptop.engine.begin() as target:  # it reaches the laptop, which isn't told
        changelog.receive(target, changelog.missing(source, changelog.versions(target), limit=50_000)[0])
    desk.tick()
    laptop.tick()
    assert desk.requests()[0]["status"] == laptop.requests()[0]["status"] == "working"
    swap(desk, laptop)
    swap(desk, laptop)
    assert {desk.one("SELECT state FROM work_claims WHERE job_id IS NOT NULL"), laptop.one("SELECT state FROM work_claims WHERE job_id IS NOT NULL")} == {"taken", "dropped"}
    first = desk.one("SELECT device FROM work_claims ORDER BY claimed LIMIT 1")
    assert desk.one("SELECT device FROM work_claims WHERE state = 'taken'") == first
    assert sorted([desk.one("SELECT status FROM jobs WHERE kind = 'transcribe'"), laptop.one("SELECT status FROM jobs WHERE kind = 'transcribe'")]) == ["cancelled", "queued"]


def test_cancel_fail_retry_and_one_at_a_time(computers, monkeypatch) -> None:
    desk, laptop = computers
    monkeypatch.setattr("app.ingest.whisper.model_ready", lambda cfg, size: cfg is laptop.cfg)  # only one can
    first, second = video(desk), video(desk, "bbbbbbbbbbb")
    a, b = ask(desk, first), ask(desk, second)
    swap(desk, laptop)
    assert sorted(r["status"] for r in laptop.requests()) == ["waiting", "working"]
    assert desk.client.post(f"/api/work-requests/{a['id']}/cancel").json()["status"] == "cancelled"
    swap(desk, laptop)
    assert laptop.one("SELECT COUNT(*) FROM jobs WHERE status = 'cancelled'") == 1  # and the next one starts
    laptop.run("UPDATE jobs SET status = 'failed', error = 'No speech was found in this recording.' WHERE status = 'queued' AND kind = 'transcribe'")
    laptop.tick()
    swap(laptop, desk)
    assert {(r["id"], r["status"], r["note"]) for r in desk.requests()} == {(a["id"], "cancelled", None), (b["id"], "failed", "No speech was found in this recording.")}
    assert desk.client.post(f"/api/work-requests/{b['id']}/retry").json()["status"] == "waiting"
    swap(desk, laptop)
    assert next(r for r in laptop.requests() if r["status"] != "cancelled")["status"] == "working"


def test_without_the_tool_it_waits_and_says_so(computers, monkeypatch) -> None:
    desk, laptop = computers
    monkeypatch.setattr("app.ingest.whisper.model_ready", lambda cfg, size: False)
    ask(desk, video(desk))
    swap(desk, laptop)
    swap(desk, laptop)
    found = desk.requests()[0]
    assert found["status"] == "waiting" and "speech model" in found["note"]
    assert desk.one("SELECT COUNT(*) FROM jobs WHERE kind IN ('transcribe', 'download_model')") == 0
    entries = laptop.one("SELECT COUNT(*) FROM change_log")
    laptop.tick()
    assert laptop.one("SELECT COUNT(*) FROM change_log") == entries  # nothing new to say, nothing to sync
    abilities = desk.client.get("/api/work-requests").json()["abilities"]["transcribe"]
    assert abilities["ready"] is False and abilities["computers"] >= 1
    monkeypatch.setattr("app.ingest.whisper.model_ready", lambda cfg, size: True)
    laptop.tick()
    assert laptop.requests()[0]["status"] == "working"


def test_a_removed_phones_requests_are_left(client, cfg, paired) -> None:  # noqa: F811
    here = Computer(cfg, client)
    here.run("UPDATE devices SET copy_id = 'PHONECOPY' WHERE kind = 'android'")
    item = video(here)
    here.run("INSERT INTO work_requests (content_item_id, what, asked_by, asked_at) VALUES (:i, 'transcribe', 'PHONECOPY', '2026-01-01')", i=item)
    client.delete(f"/api/devices/{paired.device}")
    here.tick()
    assert here.one("SELECT COUNT(*) FROM work_claims") == 0


def upload(computer: Computer, tmp_path: Path) -> int:
    with _epub(tmp_path / "buch.epub").open("rb") as fh:
        made = computer.client.post("/api/content/upload", files={"file": ("buch.epub", fh)}, data={"lang": "de"})
    assert made.status_code == 201, made.text
    found = made.json()
    return found.get("item_id") or found["id"]


def test_a_book_goes_to_the_other_computer_through_a_broken_transfer(computers, tmp_path) -> None:
    desk, laptop = computers
    item = upload(desk, tmp_path)
    assert blobs.list_own(desk.cfg, desk.engine) == 1 and blobs.list_own(desk.cfg, desk.engine) == 0
    swap(desk, laptop)
    there = laptop.one("SELECT id FROM content_items WHERE type = 'epub'")
    assert laptop.one("SELECT local_path FROM content_items WHERE id = :i", i=there) is None  # a path is never sent
    want = blobs.wanted(laptop.cfg, laptop.engine)[0]
    whole, size = blobs.read_chunk(desk.cfg, desk.engine, want["sha256"], 0)
    assert len(whole) == size == want["bytes"]
    assert blobs.take_chunk(laptop.cfg, laptop.engine, want["sha256"], 0, whole[:100]) == {"received": 100, "done": False}
    # the connection broke: it says how much is here, and a chunk for another place changes nothing
    assert blobs.wanted(laptop.cfg, laptop.engine)[0]["have"] == 100
    assert blobs.take_chunk(laptop.cfg, laptop.engine, want["sha256"], 0, whole[:50]) == {"received": 100, "done": False}
    assert blobs.take_chunk(laptop.cfg, laptop.engine, want["sha256"], 100, whole[100:])["done"]
    count = "SELECT COUNT(*) FROM content_chunks WHERE content_item_id = :i"
    assert laptop.one(count, i=there) == desk.one(count, i=item) > 0
    assert laptop.one("SELECT COUNT(*) FROM content_items WHERE type = 'epub'") == 1
    assert blobs.wanted(laptop.cfg, laptop.engine) == [] and blobs.locate(laptop.cfg, laptop.engine, want["sha256"])


def test_wrong_or_unlisted_bytes_are_refused(computers, tmp_path) -> None:
    desk, laptop = computers
    upload(desk, tmp_path)
    blobs.list_own(desk.cfg, desk.engine)
    swap(desk, laptop)
    want = blobs.wanted(laptop.cfg, laptop.engine)[0]
    with pytest.raises(blobs.BlobError, match="damaged"):
        blobs.take_chunk(laptop.cfg, laptop.engine, want["sha256"], 0, b"x" * want["bytes"])
    assert blobs.wanted(laptop.cfg, laptop.engine)[0]["have"] == 0
    with pytest.raises(blobs.BlobError, match="size"):
        blobs.take_chunk(laptop.cfg, laptop.engine, want["sha256"], 0, b"x" * (want["bytes"] + 1))
    for name in (hashlib.sha256(b"other").hexdigest(), "../lingo.db", "", want["sha256"].upper()):
        with pytest.raises(blobs.BlobError):
            blobs.take_chunk(laptop.cfg, laptop.engine, name, 0, b"x")
        with pytest.raises(blobs.BlobError):
            blobs.read_chunk(desk.cfg, desk.engine, name, 0)


def test_a_file_that_cant_be_read_isnt_asked_for_again(computers) -> None:
    desk, laptop = computers
    rubbish = b"not a book"
    item = video(desk, "x.epub", type="epub", source="upload")
    with desk.engine.begin() as conn:
        blobs.note_file(conn, item, "book", hashlib.sha256(rubbish).hexdigest(), len(rubbish), "x.epub")
    swap(desk, laptop)
    want = blobs.wanted(laptop.cfg, laptop.engine)[0]
    assert blobs.take_chunk(laptop.cfg, laptop.engine, want["sha256"], 0, rubbish)["done"]
    assert blobs.wanted(laptop.cfg, laptop.engine) == []
    assert laptop.one("SELECT COUNT(*) FROM content_items WHERE type = 'epub'") == 1


def test_a_path_from_another_device_opens_nothing(computers) -> None:
    desk, _ = computers
    secret = desk.cfg.data_dir / "secret.epub"
    secret.write_bytes(b"secret")
    item = video(desk, "s.epub", type="epub", source="upload")
    for path in ("secret.epub", "library/books/../../secret.epub", str(secret)):
        desk.run("UPDATE content_items SET local_path = :p WHERE id = :i", p=path, i=item)
        assert blobs.publish(desk.cfg, desk.engine, item, ("book",)) == []


def test_manga_goes_across_and_corrections_follow(computers) -> None:
    desk, laptop = computers
    make_mokuro_volume(inbox_root(desk.cfg))
    item = desk.client.post("/api/manga/scan").json()["results"][0]["item_id"]
    blobs.list_own(desk.cfg, desk.engine)
    swap(desk, laptop)
    there = laptop.one("SELECT id FROM content_items WHERE type = 'manga_volume'")
    fix = lambda computer, volume, lines: computer.client.put(  # noqa: E731
        f"/api/manga/blocks/{computer.client.get(f'/api/manga/{volume}/page/2').json()['blocks'][0]['id']}", json={"lines": lines})
    fix(desk, item, ["公園で走る。"])  # before the pages are there
    swap(desk, laptop)
    carry(desk, laptop)
    page = laptop.client.get(f"/api/manga/{there}/page/2").json()
    assert [line["text"] for line in page["blocks"][0]["lines"]] == ["公園で走る。"] and page["blocks"][0]["corrected"]
    assert laptop.one("SELECT COUNT(*) FROM content_items WHERE type = 'manga_volume'") == 1
    fix(laptop, there, ["公園で", "歩く。"])  # and the other way round
    swap(laptop, desk)
    page = desk.client.get(f"/api/manga/{item}/page/2").json()
    assert [line["text"] for line in page["blocks"][0]["lines"]] == ["公園で", "歩く。"]
    entries = desk.one("SELECT COUNT(*) FROM change_log WHERE entity = 'manga_corrections'")
    swap(desk, laptop)
    assert desk.one("SELECT COUNT(*) FROM change_log WHERE entity = 'manga_corrections'") == entries  # no echo


def test_manga_text_read_on_request(computers, monkeypatch) -> None:
    desk, laptop = computers
    folder = inbox_root(desk.cfg) / "Vol 01"
    folder.mkdir(parents=True)
    for n in (1, 2):
        (folder / f"p{n:03d}.png").write_bytes(png(20, 30))
    item = desk.client.post("/api/manga/scan").json()["results"][0]["item_id"]
    blobs.list_own(desk.cfg, desk.engine)
    monkeypatch.setattr(manga, "mokuro_available", lambda: False)
    ask(desk, item, "manga-ocr")
    swap(desk, laptop)
    swap(desk, laptop)
    assert "pages" in desk.requests()[0]["note"]
    carry(desk, laptop)
    laptop.tick()
    assert "mokuro" in laptop.requests()[0]["note"]
    monkeypatch.setattr(manga, "mokuro_available", lambda: True)

    def read(ctx: JobContext) -> dict:
        with ctx.engine.begin() as conn:
            row = content.get_item(conn, ctx.payload["item_id"])
            dest = ctx.cfg.data_dir / row["local_path"]
            data = json.loads((dest / "volume.mokuro").read_text(encoding="utf-8"))
            data["pages"][0].update(ocr=True, blocks=[{"box": [1, 1, 9, 9], "vertical": True, "lines": ["今日は"]}])
            (dest / "volume.mokuro").write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
            manga.fill_volume(conn, ctx.cfg, ctx.payload["item_id"], "ja", dest)
        return {}

    monkeypatch.setitem(HANDLERS, "ocr_manga", read)
    laptop.tick()
    laptop.work()
    laptop.tick()
    swap(laptop, desk)
    assert desk.requests()[0]["status"] == "done"
    assert carry(laptop, desk)
    assert desk.client.get(f"/api/manga/{item}/page/1").json()["blocks"][0]["lines"][0]["text"] == "今日は"


def test_the_phone_moves_files_over_the_encrypted_channel(client, cfg, paired, tmp_path) -> None:  # noqa: F811
    here = Computer(cfg, client)
    upload(here, tmp_path)
    blobs.list_own(cfg, here.engine)
    sha, size = here.one("SELECT sha256 FROM content_files"), here.one("SELECT bytes FROM content_files")
    assert paired.sync.post("/sync/hello").json()["blobs"] == 1
    status, got = paired.call("/sync/blobs/get", {"sha256": sha, "offset": 0})
    assert status == 200 and got["bytes"] == size and hashlib.sha256(base64.b64decode(got["b64"])).hexdigest() == sha
    assert "error" in paired.call("/sync/blobs/get", {"sha256": "../../lingo.db", "offset": 0})[1]
    assert "error" in paired.call("/sync/blobs/put", {"sha256": "0" * 64, "offset": 0, "b64": "eA=="})[1]
    assert paired.call("/sync/blobs/want", {})[1]["files"] == []
    assert paired.sync.post("/sync/blobs/get", json={"sha256": sha}).status_code == 403  # nothing without the pairing


@pytest.mark.parametrize("passphrase", [None, "correct horse"])
def test_files_through_a_shared_folder(computers, tmp_path, passphrase) -> None:
    desk, laptop = computers
    shared = tmp_path / "shared"
    shared.mkdir()
    upload(desk, tmp_path)
    blobs.list_own(desk.cfg, desk.engine)
    sha = desk.one("SELECT sha256 FROM content_files")
    for each in (desk, laptop, desk, laptop):  # listed; wanted; put there; taken
        files.sync_folder(each.cfg, each.engine, shared, passphrase)
    assert laptop.one("SELECT COUNT(*) FROM content_chunks") > 0
    here = [p for p in shared.rglob("*") if p.is_file() and p.parent.name == "files" and p.suffix == ".00000"]
    assert len(here) == 1 and (sha in here[0].name) == (passphrase is None)
    if passphrase:
        assert b"PK\x03\x04" not in here[0].read_bytes() and all(sha.encode() not in p.read_bytes() for p in shared.rglob("*") if p.is_file())
    files.sync_folder(desk.cfg, desk.engine, shared, passphrase)
    assert not here[0].exists()  # nobody wants it any more


def test_entries_from_before_the_update_are_taken_in(client, cfg) -> None:
    """A device not updated yet keeps changes to tables it doesn't know; once updated, it makes their rows."""
    here = Computer(cfg, client)
    item = video(here)
    ask(here, item)
    with here.engine.begin() as conn:
        log = conn.execute(text("SELECT hlc, entity_key, data_json FROM change_log WHERE entity = 'work_requests'")).one()
        conn.execute(text("UPDATE sync_clock SET capture = 0"))
        conn.execute(text("DELETE FROM work_requests"))
        settings_store.put(conn, "sync.merge_errors", {"count": 2, "recent": [
            {"hlc": log[0], "error": "unknown entity or op 'work_requests' 'insert'", "at": "x"}, {"hlc": "1", "error": "another", "at": "x"}]})
        conn.execute(text("UPDATE sync_clock SET capture = 1"))
        before = conn.execute(text("SELECT COUNT(*) FROM change_log")).scalar()
        assert changelog.start(conn, changelog.versions(conn) and conn.execute(text("SELECT device FROM sync_clock")).scalar())["caught_up"] == 1
        assert conn.execute(text("SELECT COUNT(*) FROM change_log")).scalar() == before
        assert [e["error"] for e in changelog.merge_errors(conn)["recent"]] == ["another"]
    assert here.requests()[0]["status"] == "waiting"


@pytest.mark.skipif(not NODE, reason="needs Node")
@pytest.mark.parametrize("passphrase", [None, "correct horse"])
def test_the_phone_and_the_computer_through_a_folder(client, cfg, tmp_path, passphrase) -> None:
    """The phone asks and adds a book, never meeting the computer: the transcript comes back, the book goes over, and
    both hold the same data."""
    from tests.test_phone_copy import PhoneDevice

    here = Computer(cfg, client)
    shared = tmp_path / "shared"
    shared.mkdir()
    item = video(here)
    files.sync_folder(cfg, here.engine, shared, passphrase)
    phone = PhoneDevice(tmp_path)
    folder = [{"folderSync": [str(shared), passphrase]}, {"shareFiles": [str(shared), passphrase], "name": "files"}]
    _epub(tmp_path / "Mein Buch.epub")
    first = phone.run([
        *folder, {"call": ["GET", "/api/content?lang=de", None], "name": "items"},
        {"addBook": [str(tmp_path / "Mein Buch.epub"), "de"], "name": "book"}, {"listFiles": True, "name": "listed"},
    ])
    assert first["listed"] == 1
    there = next(i["id"] for i in first["items"]["json"]["items"] if i["type"] == "youtube")
    asked = phone.run([{"call": ["POST", "/api/work-requests", {"item_id": there, "what": "transcribe"}], "name": "ask"}, *folder])
    assert asked["ask"]["json"]["status"] == "waiting"
    files.sync_folder(cfg, here.engine, shared, passphrase)
    here.work()
    here.tick()
    files.sync_folder(cfg, here.engine, shared, passphrase)
    phone.run(folder)  # it hears it's done and that there's a file; and gives the book the computer wants
    files.sync_folder(cfg, here.engine, shared, passphrase)
    done = phone.run([
        *folder, {"call": ["GET", "/api/work-requests", None], "name": "requests"},
        {"call": ["GET", f"/api/content/{there}/transcript", None], "name": "transcript"},
    ])
    assert done["requests"]["json"]["requests"][0]["status"] == "done"
    assert [c["text"] for c in done["transcript"]["json"]["cues"]] == ["Das Haus ist groß.", "Ich gehe heim."]
    book = here.one("SELECT id FROM content_items WHERE type = 'epub'")
    assert here.one("SELECT COUNT(*) FROM content_chunks WHERE content_item_id = :i", i=book) > 0
    files.sync_folder(cfg, here.engine, shared, passphrase)
    last = phone.run([*folder, {"snapshot": True, "name": "snapshot"}])
    files.sync_folder(cfg, here.engine, shared, passphrase)
    with here.engine.connect() as conn:
        assert changelog.differences(changelog.snapshot(conn), last["snapshot"]) == []


def test_an_existing_database_is_upgraded(tmp_path, monkeypatch) -> None:
    """From the version before: corrections made earlier are kept for the other devices, the log still rebuilds the
    same data, and a path in an older device's changes is left out."""
    from app.db import migrate
    from app.db.engine import make_engine

    every = migrate.available("main")
    monkeypatch.setattr(migrate, "available", lambda name: [p for p in every if p.stem < "0018"])
    path = tmp_path / "old.db"
    migrate.apply_migrations(path, "main")
    engine = make_engine(path)
    with engine.begin() as conn:
        conn.execute(text("UPDATE sync_clock SET device = 'OLD', capture = 1 WHERE id = 1"))
        conn.execute(text("INSERT INTO languages (code, name, native_name) VALUES ('ja', 'Japanese', '日本語')"))
        conn.execute(text(
            "INSERT INTO content_items (id, language_code, type, title, origin, source, external_id, status, local_path) "
            "VALUES (1, 'ja', 'manga_volume', 'Vol', 'user_added', 'mokuro', 'u1', 'library', 'library/manga/ja/x')"))
        conn.execute(text("INSERT INTO manga_pages (id, content_item_id, page_index, image_path, width, height) VALUES (1, 1, 0, 'x.png', 1, 1)"))
        conn.execute(text(
            "INSERT INTO manga_text_blocks (page_id, seq, x1, y1, x2, y2, vertical, lines_json, text, user_corrected) "
            "VALUES (1, 0, 0, 0, 1, 1, 1, :l, '走る。', 1)"), {"l": '[{"text": "走る。", "coords": null}]'})
    monkeypatch.undo()
    assert migrate.apply_migrations(path, "main")[-1] == "0018_work_and_files"
    with engine.begin() as conn:
        changelog.start(conn, "OLD")
        assert json.loads(conn.execute(text("SELECT lines_json FROM manga_corrections")).scalar()) == ["走る。"]
        assert conn.execute(text("SELECT local_path FROM content_items")).scalar() == "library/manga/ja/x"
        scratch = tmp_path / "scratch"
        scratch.mkdir()
        assert changelog.verify(conn, scratch)["identical"]
        entries, _ = changelog.missing(conn, {}, limit=1000)
    assert any("local_path" in (e["data"] or {}) for e in entries)  # as the older version wrote it
    new = tmp_path / "new.db"
    migrate.apply_migrations(new, "main")
    other = make_engine(new)
    with other.begin() as conn:
        changelog.start(conn, "NEW")
        assert changelog.receive(conn, entries)["errors"] == []
        assert conn.execute(text("SELECT local_path FROM content_items")).scalar() is None
    engine.dispose()
    other.dispose()
