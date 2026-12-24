"""Two-way sync (docs/SYNC.md, phase 2): devices that change things apart swap entries and end up with the same data,
whatever order they swap in, with the merge rules: the later change wins field by field, counters add up, and
reading progress never goes backwards."""

from __future__ import annotations

import json
import random
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path

import pytest
from sqlalchemy import Engine, text

from app.db import migrate, settings_store
from app.db.engine import make_engine
from app.services import vocab
from app.services.reading import record_page_progress
from app.sync import changelog


class Device:
    def __init__(self, path: Path, name: str) -> None:
        migrate.apply_migrations(path, "main")
        self.name = name
        self.engine: Engine = make_engine(path)
        with self.engine.begin() as conn:
            changelog.start(conn, name)

    @contextmanager
    def tx(self) -> Iterator:  # noqa: ANN001
        with self.engine.begin() as conn:
            yield conn

    def snapshot(self) -> dict:
        with self.engine.connect() as conn:
            return changelog.snapshot(conn)

    def close(self) -> None:
        self.engine.dispose()


@pytest.fixture
def devices(tmp_path: Path) -> Iterator[list[Device]]:
    made = [Device(tmp_path / f"{n}.db", n) for n in ("LAPTOP", "PHONE", "TABLET")]
    for device in made:  # each device sets up German on its own, before they ever meet
        with device.tx() as conn:
            conn.execute(text("INSERT INTO languages (code, name, native_name) VALUES ('de', 'German', 'Deutsch')"))
    yield made
    for device in made:
        device.close()


def sync(a: Device, b: Device) -> None:
    with a.tx() as ca, b.tx() as cb:
        changelog.sync_pair(ca, cb, limit=7)  # small pages: paging must not lose or reorder anything


def sync_all(devs: list[Device]) -> None:
    for _ in range(2):
        for a in devs:
            for b in devs:
                if a is not b:
                    sync(a, b)


def assert_same(devs: list[Device], tmp_path: Path) -> None:
    first = devs[0].snapshot()
    for other in devs[1:]:
        assert changelog.differences(first, other.snapshot()) == [], other.name
    for device in devs:  # and each one's data is still exactly what its own log rebuilds
        scratch = tmp_path / f"verify-{device.name}-{random.random()}"
        scratch.mkdir()
        with device.tx() as conn:
            result = changelog.verify(conn, scratch)
        assert result["identical"], json.dumps(result, ensure_ascii=False)[:3000]


def word(device: Device, lemma: str) -> dict:
    with device.engine.connect() as conn:
        row = conn.execute(
            text(
                "SELECT w.status, w.lookups, w.saved FROM user_words w JOIN lexemes l ON l.id = w.lexeme_id "
                "WHERE l.lemma = :l"
            ),
            {"l": lemma},
        ).one()
    return dict(zip(("status", "lookups", "saved"), row))


def add_item(conn, external_id: str, title: str = "Video") -> int:  # noqa: ANN001
    return conn.execute(
        text(
            "INSERT INTO content_items (language_code, type, title, origin, source, external_id, status) "
            "VALUES ('de', 'youtube', :t, 'user_added', 'youtube', :e, 'library')"
        ),
        {"t": title, "e": external_id},
    ).lastrowid


def item_id(conn, external_id: str) -> int | None:  # noqa: ANN001
    return conn.execute(text("SELECT id FROM content_items WHERE external_id = :e"), {"e": external_id}).scalar()


def test_word_changes_made_apart_merge(devices: list[Device], tmp_path: Path) -> None:
    laptop, phone, _ = devices
    with laptop.tx() as conn:
        vocab.record_lookup(conn, "de", "Haus", "", "NOUN", 200, 0.9)
        vocab.set_status(conn, "de", "Haus", "", "learning", pos="NOUN", save=True)
    with phone.tx() as conn:  # the phone hasn't seen any of that
        vocab.record_lookup(conn, "de", "Haus", "", "NOUN", 200, 0.9)
        vocab.record_lookup(conn, "de", "Haus", "", "NOUN", 200, 0.9)
        vocab.set_status(conn, "de", "Haus", "", "known", pos="NOUN")  # later: wins
    sync(phone, laptop)
    assert word(laptop, "Haus") == word(phone, "Haus") == {"status": "known", "lookups": 3, "saved": 1}
    assert_same(devices[:2], tmp_path)


def test_progress_never_goes_backwards_unless_you_start_again(devices: list[Device], tmp_path: Path) -> None:
    laptop, phone, _ = devices
    with laptop.tx() as conn:
        add_item(conn, "book1", "Buch")
    sync(laptop, phone)
    with phone.tx() as conn:
        record_page_progress(conn, item_id(conn, "book1"), 50, 100)
    with laptop.tx() as conn:  # later, without having seen the phone's reading
        record_page_progress(conn, item_id(conn, "book1"), 30, 100)
    sync(laptop, phone)
    for device in (laptop, phone):
        with device.engine.connect() as conn:
            row = conn.execute(text("SELECT progress, position_ref FROM content_items WHERE external_id = 'book1'")).one()
        assert tuple(row) == (0.5, "page:50"), device.name
    with laptop.tx() as conn:  # now having seen it: starting again is a deliberate change
        conn.execute(text("UPDATE content_items SET progress = 0, position_ref = NULL WHERE external_id = 'book1'"))
    sync(laptop, phone)
    with phone.engine.connect() as conn:
        assert conn.execute(text("SELECT progress FROM content_items WHERE external_id = 'book1'")).scalar() == 0
    assert_same(devices[:2], tmp_path)


def test_a_deletion_wins_over_an_earlier_edit_made_apart(devices: list[Device], tmp_path: Path) -> None:
    laptop, phone, _ = devices
    with laptop.tx() as conn:
        item = add_item(conn, "v1")
        conn.execute(text("INSERT INTO item_impressions (content_item_id, shown) VALUES (:i, 1)"), {"i": item})
    sync(laptop, phone)
    with phone.tx() as conn:
        conn.execute(text("UPDATE content_items SET title = 'Renamed' WHERE external_id = 'v1'"))
        conn.execute(text("UPDATE item_impressions SET shown = shown + 1"))
    with laptop.tx() as conn:
        conn.execute(text("DELETE FROM content_items WHERE external_id = 'v1'"))
    sync(laptop, phone)
    for device in (laptop, phone):
        with device.engine.connect() as conn:
            assert conn.execute(text("SELECT COUNT(*) FROM content_items")).scalar() == 0
            assert conn.execute(text("SELECT COUNT(*) FROM item_impressions")).scalar() == 0
    assert_same(devices[:2], tmp_path)


def test_the_same_video_found_on_two_devices_is_one_row(devices: list[Device], tmp_path: Path) -> None:
    laptop, phone, _ = devices
    with laptop.tx() as conn:
        item = add_item(conn, "same", "From the laptop")
        conn.execute(text("INSERT INTO item_impressions (content_item_id, shown) VALUES (:i, 2)"), {"i": item})
    with phone.tx() as conn:
        item = add_item(conn, "same", "From the phone")
        conn.execute(text("INSERT INTO item_impressions (content_item_id, shown) VALUES (:i, 1)"), {"i": item})
    sync(laptop, phone)
    with laptop.engine.connect() as conn:
        assert conn.execute(text("SELECT title FROM content_items")).scalars().all() == ["From the laptop"]  # first
        assert conn.execute(text("SELECT shown FROM item_impressions")).scalar() == 3
    assert_same(devices[:2], tmp_path)


def test_a_device_changes_after_what_it_received_even_with_a_slow_clock(devices: list[Device]) -> None:
    laptop, phone, _ = devices
    with laptop.tx() as conn:  # the laptop's clock is an hour ahead
        conn.execute(text("UPDATE sync_clock SET millis = millis + 3600000"))
        settings_store.put(conn, "self_level.de", {"band": "B1"})
    sync(laptop, phone)
    with phone.tx() as conn:
        settings_store.put(conn, "self_level.de", {"band": "B2"})
    sync(laptop, phone)
    for device in (laptop, phone):
        with device.engine.connect() as conn:
            assert settings_store.get(conn, "self_level.de") == {"band": "B2"}, device.name


def test_entries_from_a_device_go_round_through_a_third(devices: list[Device], tmp_path: Path) -> None:
    laptop, phone, tablet = devices
    with phone.tx() as conn:
        vocab.set_status(conn, "de", "gehen", "", "known", pos="VERB")
    sync(phone, tablet)
    sync(tablet, laptop)  # the laptop never met the phone
    assert word(laptop, "gehen")["status"] == "known"
    with laptop.engine.connect() as conn:
        assert "PHONE" in changelog.versions(conn)
    assert_same([laptop, tablet], tmp_path)


def test_compaction_keeps_only_the_deletion(devices: list[Device], tmp_path: Path) -> None:
    laptop, phone, tablet = devices
    with laptop.tx() as conn:
        for n in range(5):
            add_item(conn, f"c{n}")
        conn.execute(text("UPDATE content_items SET status = 'candidate'"))
    sync(laptop, phone)
    with laptop.tx() as conn:
        conn.execute(text("DELETE FROM content_items WHERE external_id IN ('c0', 'c1', 'c2')"))
        before = conn.execute(text("SELECT COUNT(*) FROM change_log WHERE entity = 'content_items'")).scalar()
        removed = changelog.compact(conn)
        after = conn.execute(text("SELECT COUNT(*) FROM change_log WHERE entity = 'content_items'")).scalar()
    assert removed == 6 and after == before - 6  # each deleted item: its insert and status change
    sync(laptop, phone)  # the phone had the inserts: the deletions still reach it
    sync(laptop, tablet)  # the tablet never had them: it gets only deletions, which change nothing
    assert_same(devices, tmp_path)


def test_random_changes_on_three_devices_converge(devices: list[Device], tmp_path: Path) -> None:
    rng = random.Random(7)
    lemmas = ["Haus", "gehen", "schnell", "Baum"]
    statuses = ["seen", "learning", "familiar", "known", "ignored"]
    for _step in range(160):
        device = rng.choice(devices)
        action = rng.randrange(8)
        with device.tx() as conn:
            lemma = rng.choice(lemmas)
            ext = f"v{rng.randrange(4)}"
            item = item_id(conn, ext)
            if action == 0:
                vocab.set_status(conn, "de", lemma, "", rng.choice(statuses), pos="X", save=rng.random() < 0.3)
            elif action == 1:
                vocab.record_lookup(conn, "de", lemma, "", "X", 100, 0.5, content_item_id=item)
            elif action == 2:
                settings_store.put(conn, rng.choice(["self_level.de", "goals"]), {"n": rng.randrange(100)})
            elif action == 3 and item is None:
                add_item(conn, ext, f"T{rng.randrange(100)}")
            elif action == 4 and item is not None:
                record_page_progress(conn, item, rng.randrange(1, 100), 100)
            elif action == 5 and item is not None and rng.random() < 0.4:
                conn.execute(text("DELETE FROM content_items WHERE id = :i"), {"i": item})
            elif action == 6 and item is not None:
                conn.execute(
                    text(
                        "INSERT INTO item_impressions (content_item_id, shown) VALUES (:i, 1) "
                        "ON CONFLICT (content_item_id) DO UPDATE SET shown = shown + 1"
                    ),
                    {"i": item},
                )
            elif action == 7 and item is not None:
                conn.execute(text("UPDATE content_items SET title = :t WHERE id = :i"), {"t": f"R{rng.randrange(100)}", "i": item})
        if rng.random() < 0.25:
            a, b = rng.sample(devices, 2)
            sync(a, b)
        if rng.random() < 0.05:
            with rng.choice(devices).tx() as conn:
                changelog.compact(conn)
    sync_all(devices)
    assert_same(devices, tmp_path)


def test_missing_pages_in_order_and_receiving_twice_changes_nothing(devices: list[Device]) -> None:
    laptop, phone, _ = devices
    with laptop.tx() as conn:
        for i in range(25):
            settings_store.put(conn, f"self_level.p{i}", i)
        have: dict[str, str] = {}
        seen: list[str] = []
        while True:
            batch, more = changelog.missing(conn, have, limit=6)
            seen += [e["hlc"] for e in batch]
            for e in batch:
                have[e["device"]] = max(have.get(e["device"], ""), e["hlc"])
            if not more:
                break
        assert seen == [e["hlc"] for e in changelog.entries(conn)]
        everything, _ = changelog.missing(conn, {}, limit=10_000)
    with phone.tx() as conn:
        first = changelog.receive(conn, everything)
        again = changelog.receive(conn, everything)
    assert not first["errors"] and again["duplicates"] == len(everything) and again["applied"] == 0


def test_a_text_added_on_one_device_arrives_with_its_paragraphs_and_is_analysed_there(devices, tmp_path) -> None:
    """Phase 5: the paragraphs of a text you added sync (and only those: other text comes from files each device has);
    the computer queues its own analysis of a text that arrived."""
    from app.sync.arrivals import after_receive

    laptop, phone_, _ = devices
    with phone_.tx() as conn:
        item = conn.execute(text(
            "INSERT INTO content_items (language_code, type, title, origin, source) VALUES ('de', 'text', 'Notiz', 'user_added', 'paste')"
        )).lastrowid
        book = conn.execute(text(
            "INSERT INTO content_items (language_code, type, title, origin, source, external_id) "
            "VALUES ('de', 'epub', 'Buch', 'user_added', 'epub', 'b.epub')"
        )).lastrowid
        for seq, para in enumerate(["Erster Absatz.", "Zweiter Absatz."]):
            conn.execute(text("INSERT INTO content_chunks (content_item_id, seq, locator, text) VALUES (:i, :s, :l, :t)"),
                         {"i": item, "s": seq, "l": f"s0:p{seq}", "t": para})
            conn.execute(text("INSERT INTO content_chunks (content_item_id, seq, locator, text) VALUES (:i, :s, :l, :t)"),
                         {"i": book, "s": seq, "l": f"s0:p{seq}", "t": para})
        sent = [e for e in changelog.entries(conn)]
    assert sum(1 for e in sent if e["entity"] == "content_chunks") == 2  # the book's text stays with its file
    with laptop.tx() as conn:
        assert changelog.receive(conn, sent)["errors"] == []
    with laptop.tx() as conn:
        there = conn.execute(text("SELECT id FROM content_items WHERE title = 'Notiz'")).scalar()
        assert conn.execute(text("SELECT group_concat(text, '|') FROM content_chunks WHERE content_item_id = :i"),
                            {"i": there}).scalar() == "Erster Absatz.|Zweiter Absatz."
    from types import SimpleNamespace

    texts = [e for e in sent if e["entity"] != "languages"]  # (a language arriving would fetch its tools)
    assert after_receive(SimpleNamespace(), laptop.engine, texts)["analysing"] == 1
    assert after_receive(SimpleNamespace(), laptop.engine, texts)["analysing"] == 0  # queued once
    with laptop.tx() as conn:
        payload = conn.execute(text("SELECT payload_json FROM jobs WHERE kind = 'analyze_content'")).scalar()
    assert json.loads(payload) == {"item_id": there}
    sync_all(devices)
    assert_same(devices, tmp_path)


def test_an_article_a_phone_found_is_read_here_from_its_site(devices, monkeypatch) -> None:
    """PEERS.md, phase C: a find's text stays on the phone, so the computer reads it itself; one that can't be read is
    left out from then on, and what this computer found is left alone."""
    from types import SimpleNamespace

    from app.ingest import documents
    from app.jobs.analysis import read_found_articles
    from app.sync.arrivals import after_receive

    laptop, phone_, _ = devices
    with phone_.tx() as conn:
        for name, meta in (("gut", '{"found_on": "phone"}'), ("weg", '{"found_on": "phone"}'), ("hier", "{}")):
            conn.execute(text(
                "INSERT INTO content_items (language_code, type, title, origin, source, source_url, external_id, status, metadata_json) "
                "VALUES ('de', 'article', :n, 'scraper', 'web', :u, :u, 'candidate', :m)"
            ), {"n": name, "u": f"https://a.example/{name}", "m": meta})
        sent = [e for e in changelog.entries(conn)]
    with laptop.tx() as conn:
        assert changelog.receive(conn, sent)["errors"] == []
    items = [e for e in sent if e["entity"] != "languages"]
    assert after_receive(SimpleNamespace(), laptop.engine, items)["reading"] == 2
    asked = []

    def fetch(url: str):
        asked.append(url)
        if url.endswith("weg"):
            raise documents.DocumentError("the site answered 404")
        return documents.Document("Im Wald", None, None, [documents.Section(None, ["Der Wald ist sehr groß.", "Die Bäume sind alt."])])

    monkeypatch.setattr(documents, "fetch_article", fetch)
    ctx = SimpleNamespace(engine=laptop.engine, cancelled=lambda: False, progress=lambda *_: None)
    assert read_found_articles(ctx) == {"read": 1, "failed": 1}
    assert sorted(asked) == ["https://a.example/gut", "https://a.example/weg"]
    with laptop.tx() as conn:
        states = dict(conn.execute(text("SELECT title, analysis_status FROM content_items WHERE type = 'article'")).all())
        assert states == {"gut": "done", "weg": "no_text", "hier": "pending"}
        assert conn.execute(text("SELECT COUNT(*) FROM jobs WHERE kind = 'extract_text'")).scalar() == 1
    assert read_found_articles(ctx) == {"read": 0, "failed": 0}


# ---------------------------------------------------------------------------------------------------------------
# The same thing found on two devices apart (docs/PEERS.md, "Risks"): a show followed on both, or two shows that number
# their episodes alike, end up as they would on one device.
# ---------------------------------------------------------------------------------------------------------------

def feed(title: str, host: str, guids: list[str]) -> str:
    items = "".join(
        f"<item><title>{title} {g}</title><guid>{g}</guid>"
        f'<enclosure url="https://{host}/{g}.mp3" type="audio/mpeg"/><itunes:duration>10:00</itunes:duration></item>'
        for g in guids
    )
    return (
        '<?xml version="1.0"?><rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd"><channel>'
        f"<title>{title}</title><language>de</language>{items}</channel></rss>"
    )


def follow(device: Device, url: str, page: str) -> None:
    from app.services import podcasts

    with device.tx() as conn:
        podcasts.subscribe(conn, "de", url, fetch={url: page}.__getitem__)


def shows(device: Device) -> dict[str, list[tuple]]:
    """Each followed show's feed, with its episodes (their guid in the feed, progress), as this device has them."""
    with device.engine.connect() as conn:
        rows = conn.execute(
            text(
                "SELECT c.source_url, c.id, i.external_id, i.progress FROM collections c "
                "LEFT JOIN content_items i ON i.collection_id = c.id WHERE c.kind = 'podcast' ORDER BY c.source_url, c.id, i.external_id"
            )
        ).all()
    out: dict[str, list[tuple]] = {}
    for url, cid, guid, progress in rows:
        out.setdefault(f"{url}#{cid}", []).extend([(guid.rsplit("#", 1)[-1], progress)] if guid else [])
    return out


def sync_checked(a: Device, b: Device) -> None:
    """A sync that must merge every entry (sync_pair reports what it couldn't)."""
    with a.tx() as ca, b.tx() as cb:
        result = changelog.sync_pair(ca, cb, limit=7)
    assert result["errors"] == [], result["errors"][:3]


@pytest.mark.parametrize("phone_first", [False, True])
def test_a_show_followed_on_two_devices_is_one_show(devices: list[Device], tmp_path: Path, phone_first: bool) -> None:
    laptop, phone_, tablet = devices
    url = "https://example.org/feed.xml"
    first, second = (phone_, laptop) if phone_first else (laptop, phone_)
    follow(first, url, feed("Langsam", "example.org", ["ep-1", "ep-2"]))
    follow(second, url, feed("Langsam", "example.org", ["ep-1", "ep-2", "ep-3"]))  # a new episode out meanwhile
    with phone_.tx() as conn:  # listened to half of the first episode on the phone
        conn.execute(text("UPDATE content_items SET progress = 0.5, position_ref = 't:300' WHERE external_id LIKE '%#ep-1'"))
    sync_checked(laptop, phone_)
    sync_checked(tablet, laptop)
    for device in (laptop, phone_, tablet):
        found = shows(device)
        assert len(found) == 1, (device.name, found)
        assert next(iter(found.values())) == [("ep-1", 0.5), ("ep-2", 0), ("ep-3", 0)], device.name
    assert_same(devices, tmp_path)
    # and following it again, or checking it for new episodes, keeps it one show
    follow(phone_, url, feed("Langsam", "example.org", ["ep-1", "ep-2", "ep-3", "ep-4"]))
    sync_checked(phone_, laptop)
    assert [len(eps) for eps in shows(laptop).values()] == [4]


def test_two_shows_numbering_episodes_alike_stay_apart_across_devices(devices: list[Device], tmp_path: Path) -> None:
    """Feeds that use "1", "2"… as guids: each show stores them under its own feed's name, so two devices that followed
    them in a different order still agree on which episode is whose."""
    laptop, phone_, _ = devices
    a, b = "https://a.example/feed.xml", "https://b.example/feed.xml"
    follow(laptop, a, feed("Show A", "a.example", ["1", "2"]))
    follow(laptop, b, feed("Show B", "b.example", ["1", "2"]))
    follow(phone_, b, feed("Show B", "b.example", ["1", "2"]))
    follow(phone_, a, feed("Show A", "a.example", ["1", "2"]))
    sync_checked(laptop, phone_)
    for device in (laptop, phone_):
        with device.engine.connect() as conn:
            by_show = conn.execute(
                text(
                    "SELECT c.title, COUNT(i.id), COUNT(DISTINCT i.metadata_json) FROM collections c "
                    "JOIN content_items i ON i.collection_id = c.id GROUP BY c.id ORDER BY c.title"
                )
            ).all()
        assert [tuple(r) for r in by_show] == [("Show A", 2, 2), ("Show B", 2, 2)], device.name
        with device.engine.connect() as conn:  # every episode still plays its own show's audio
            wrong = conn.execute(
                text(
                    "SELECT COUNT(*) FROM content_items i JOIN collections c ON c.id = i.collection_id "
                    "WHERE json_extract(i.metadata_json, '$.enclosure_url') NOT LIKE '%' || "
                    "CASE c.title WHEN 'Show A' THEN 'a.example' ELSE 'b.example' END || '%'"
                )
            ).scalar()
        assert wrong == 0, device.name
    assert_same(devices[:2], tmp_path)


def test_a_history_file_imported_on_two_devices_counts_once(devices: list[Device], tmp_path: Path) -> None:
    from app.ingest.immersion_tracker import import_tracker_file
    from conftest import FIXTURES

    csv = FIXTURES / "tracker" / "immersion_log_de.csv"
    for n, device in enumerate(devices[:2]):
        with device.tx() as conn:
            assert import_tracker_file(conn, tmp_path / str(n), csv, "de").imported == 6
    with devices[1].tx() as conn:  # one row came from an older version, which named sessions at random
        assert conn.execute(text("SELECT client_uuid FROM activity_sessions WHERE external_ref = 'a2'")).scalar() == "import:a2"
        conn.execute(text("UPDATE activity_sessions SET client_uuid = 'old-random-name' WHERE external_ref = 'a4'"))
    sync_all(devices[:2])
    for device in devices[:2]:
        with device.tx() as conn:
            assert conn.execute(text("SELECT COUNT(*), SUM(active_seconds) FROM activity_sessions")).one() == (6, 36000 + 600 * 2 + 1200 + 957 + 1800)
