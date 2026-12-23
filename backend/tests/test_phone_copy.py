"""The phone's own copy (docs/SYNC.md, phase 3), checked against the computer.

The app on the phone keeps its data in its own SQLite database (frontend/src/local), built from the same migration
files, and merges change-log entries with a TypeScript port of app/sync/changelog.py. Here a real phone copy runs
under Node (frontend/tests/tools/phone-device.ts) and:

* receives the computer's whole log and ends up with exactly the computer's data;
* answers the app's requests from it as the computer's API does;
* makes changes of its own, which the computer receives, after which both are equal again.
"""

from __future__ import annotations

import json
import math
import shutil
import subprocess
from pathlib import Path
from typing import Any

import pytest
from sqlalchemy import text

from app import phone_export
from app.config import ROOT
from app.sync import changelog

TOOL = ROOT / "frontend" / "tests" / "tools" / "phone-device.ts"
NODE = shutil.which("node")
needs_node = pytest.mark.skipif(
    not NODE or not (ROOT / "frontend" / "node_modules" / "sql.js").exists(), reason="needs Node and `npm install` in frontend/"
)


def _same_numbers(a: Any, b: Any) -> bool:
    """Equal, but numbers only to 11 significant digits: Windows and Linux maths libraries differ in the last ones."""
    if isinstance(a, float) or isinstance(b, float):
        return isinstance(a, (int, float)) and isinstance(b, (int, float)) and math.isclose(a, b, rel_tol=1e-11, abs_tol=1e-300)
    if isinstance(a, list) and isinstance(b, list):
        return len(a) == len(b) and all(_same_numbers(x, y) for x, y in zip(a, b, strict=True))
    if isinstance(a, dict) and isinstance(b, dict):
        return a.keys() == b.keys() and all(_same_numbers(a[k], b[k]) for k in a)
    return a == b


def test_the_phone_carries_the_current_sync_rules_and_catalogue() -> None:
    """`lingo phone export` writes these; run it after changing app/sync/changelog.py or the language registry."""
    for path, content in phone_export.outputs(ROOT).items():
        stale = f"{path.name} is out of date: run `lingo phone export`"
        if path.suffix == ".json":  # the computer's answers: the same to 11 digits on every platform
            assert _same_numbers(json.loads(path.read_text(encoding="utf-8")), json.loads(content)), stale
        else:
            assert path.read_text(encoding="utf-8") == content, stale


class PhoneDevice:
    def __init__(self, folder: Path, device: str = "PHONE") -> None:
        self.folder, self.device, self.runs = folder, device, 0

    def run(self, steps: list[dict[str, Any]]) -> dict[str, Any]:
        self.runs += 1
        plan = self.folder / f"plan{self.runs}.json"
        results = self.folder / f"results{self.runs}.json"
        plan.write_text(
            json.dumps({"db": str(self.folder / "phone.db"), "device": self.device, "results": str(results), "steps": steps}),
            encoding="utf-8",
        )
        done = subprocess.run([NODE, str(TOOL), str(plan)], capture_output=True, text=True, timeout=120, cwd=ROOT / "frontend")
        assert done.returncode == 0, done.stderr[-3000:]
        return json.loads(results.read_text(encoding="utf-8"))


def _entries_file(folder: Path, name: str, items: list[dict[str, Any]]) -> str:
    path = folder / name
    path.write_text(json.dumps(items, ensure_ascii=False), encoding="utf-8")
    return str(path)


def _normalise(value: Any) -> Any:
    """Leave out what legitimately differs: dictionary ranks (the computer's frequency lists) and word row numbers
    (each device numbers its words itself), and the tracker file's path (on the computer)."""
    if isinstance(value, dict):
        return {
            k: _normalise(v) for k, v in value.items() if k not in {"tracker_path"} and (k not in {"rank", "lexeme_id", "id"} or not isinstance(v, (int, type(None))))
        }
    if isinstance(value, list):
        return [_normalise(v) for v in value]
    return value


def _make_some_data(client) -> dict[str, int]:  # noqa: ANN001
    engine = client.app.state.engine
    with engine.begin() as conn:
        ids = {}
        for ext, kind, title in (("v1", "youtube", "Ein Video"), ("v2", "youtube", "Noch eins"), ("t1", "text", "Ein Buch")):
            ids[ext] = conn.execute(
                text(
                    "INSERT INTO content_items (language_code, type, title, origin, source, external_id, status) "
                    "VALUES ('de', :k, :t, 'user_added', :s, :e, 'library')"
                ),
                {"k": kind, "t": title, "s": "youtube" if kind == "youtube" else "web", "e": ext},
            ).lastrowid
    client.patch("/api/settings", json={"active_language": "de", "goals": {"de": 40}})
    client.post("/api/vocab/status", json={"lang": "de", "lemma": "Haus", "status": "learning", "save": True,
                                           "context": {"sentence": "Das Haus ist groß.", "surface": "Haus"}})
    client.post("/api/vocab/status", json={"lang": "de", "lemma": "gehen", "status": "known"})
    client.post("/api/activity/manual", json={"language": "de", "activity": "podcast", "minutes": 25, "title": "Podcast"})
    client.post("/api/activity/heartbeat", json={"lang": "de", "activity": "video", "session": "sess-0001", "seconds": 20,
                                                 "content_item_id": ids["v1"], "position_ms": 60_000, "duration_ms": 600_000})
    client.post(f"/api/content/{ids['v1']}/later", json={"later": True})
    client.post(f"/api/content/{ids['v2']}/opinion", json={"opinion": "like"})
    client.post(f"/api/content/{ids['t1']}/read-progress", json={"page": 3, "total": 10})
    return ids


READS = [
    ("GET", "/api/settings"),
    ("GET", "/api/languages"),
    ("GET", "/api/stats/today?lang=de"),
    ("GET", "/api/activity/recent?lang=de"),
    ("GET", "/api/content?lang=de&shelf=watch&state=all"),
    ("GET", "/api/content?lang=de&shelf=watch&state=later"),
    ("GET", "/api/content?lang=de&shelf=read&state=mine"),
    ("GET", "/api/vocab/words?lang=de"),
    ("GET", "/api/vocab/words?lang=de&status=saved"),
    ("GET", "/api/vocab/summary?lang=de"),
]


@needs_node
def test_the_phone_copy_matches_the_computer(client, tmp_path: Path) -> None:
    engine = client.app.state.engine
    ids = _make_some_data(client)
    phone = PhoneDevice(tmp_path)

    # 1. the phone receives everything and has exactly the computer's data
    with engine.connect() as conn:
        everything, _ = changelog.missing(conn, {}, limit=100_000)
        laptop = changelog.snapshot(conn)
    reads = [{"call": [m, p, None], "name": p} for m, p in READS]
    reads += [{"call": ["GET", f"/api/content/{i}?peek=true", None], "name": f"item{i}"} for i in ids.values()]
    first = phone.run([{"receive": _entries_file(tmp_path, "laptop.json", everything), "name": "received"},
                       {"snapshot": True, "name": "snapshot"}, *reads])
    assert not first["received"]["errors"], first["received"]["errors"][:3]
    assert changelog.differences(laptop, first["snapshot"]) == []

    # 2. it answers the app's requests as the computer does
    for method, path in READS:
        mine = first[path]
        assert mine["status"] == 200, (path, mine)
        theirs = client.request(method, path).json()
        assert _normalise(mine["json"]) == _normalise(theirs), path
    for i in ids.values():
        theirs = client.get(f"/api/content/{i}", params={"peek": "true"}).json()
        assert first[f"item{i}"]["json"] == theirs  # the same row number on both, thanks to the id hints

    # 3. changes made on the phone reach the computer, and they're equal again
    with engine.connect() as conn:
        laptop_versions = changelog.versions(conn)
    changes = [
        ("POST", "/api/vocab/status", {"lang": "de", "lemma": "Fenster", "status": "familiar", "save": True}),
        ("POST", "/api/nlp/lookup", {"lang": "de", "lemma": "Haus"}),
        ("POST", "/api/activity/manual", {"language": "de", "activity": "reading", "minutes": 15}),
        ("POST", "/api/activity/heartbeat", {"lang": "de", "activity": "reading", "session": "phone-001", "seconds": 25,
                                             "content_item_id": ids["t1"]}),
        ("POST", f"/api/content/{ids['t1']}/read-progress", {"page": 6, "total": 10}),
        ("POST", f"/api/content/{ids['v2']}/watched", {"watched": True}),
        ("POST", f"/api/content/{ids['v1']}/dismiss", None),
        ("PATCH", "/api/settings", {"goals": {"de": 45}}),
    ]
    second = phone.run([
        *[{"call": [m, p, b], "name": f"change{i}"} for i, (m, p, b) in enumerate(changes)],
        {"missing": laptop_versions, "name": "for_laptop"},
        {"snapshot": True, "name": "snapshot"},
    ])
    for i in range(len(changes)):
        assert second[f"change{i}"]["status"] == 200, second[f"change{i}"]
    with engine.begin() as conn:
        result = changelog.receive(conn, second["for_laptop"])
        assert not result["errors"], result["errors"][:3]
        assert changelog.differences(changelog.snapshot(conn), second["snapshot"]) == []
        assert {e["device"] for e in second["for_laptop"]} == {"PHONE"}
    words = client.get("/api/vocab/words", params={"lang": "de", "q": "Fenster"}).json()["items"]
    assert [(w["lemma"], w["status"], w["saved"]) for w in words] == [("Fenster", "familiar", True)]
    assert client.get("/api/settings").json()["goals"]["de"] == 45


ENGINE_READS = [
    ("GET", "/api/stats/overview"),
    ("GET", "/api/level/de/overview"),
    ("GET", "/api/languages/de/start"),
    ("GET", "/api/content?lang=de&shelf=watch&state=all"),
    ("GET", "/api/feed?lang=de&shelf=watch"),
    ("GET", "/api/feed?lang=de&shelf=watch&level=right"),
]
# the suggestions as each ranks them itself, from the same history, wishes and measurements
RANKED_READS = [
    ("GET", "/api/feed?lang=de&shelf=watch&limit=60"),
    ("GET", "/api/feed?lang=de&shelf=listen&limit=60"),
    ("GET", "/api/feed?lang=de&shelf=read&limit=60"),
    ("GET", "/api/recommend?lang=de&n=12"),
    ("GET", "/api/continue?lang=de"),
    ("GET", "/api/interests?lang=de"),
    ("GET", "/api/taste?lang=de"),
]


def _make_a_library(client) -> None:  # noqa: ANN001
    """Some sixty suggestions of every kind, and a few weeks of watching, liking, hiding and wishing."""
    from datetime import timedelta

    from app.timeutil import to_iso, utc_now

    titles = ["Die Geschichte der Alpen", "Kochen mit Anna", "Nachrichten von heute", "Reise durch Island", "Interview mit einer Ärztin",
              "Easy German {n}", "Wissen: Wie Vulkane entstehen", "Mein Alltag Vlog", "Dokumentation Wölfe", "Fußball am Samstag"]
    kinds = [("youtube", "scraper", "youtube"), ("podcast_episode", "user_added", "podcast"), ("article", "scraper", "web")]
    bands = [("i_plus_1", 0.94, 0.9), ("comfortable", 0.97, 0.6), ("stretch", 0.89, 0.55), ("too_easy", 0.99, 0.2), ("too_hard", 0.7, 0.05)]
    now = utc_now()
    with client.app.state.engine.begin() as conn:
        ids = []
        for n in range(66):
            kind, origin, source = kinds[n % 3]
            band, coverage, fit = bands[(n * 7) % 5 if n % 4 else 0]
            meta = {"site": f"seite{n % 5}.de"} if kind == "article" else {"channel_level": "B1"} if n % 11 == 0 else {}
            ids.append(conn.execute(
                text("INSERT INTO content_items (language_code, type, title, creator, origin, source, external_id, status, analysis_status, duration_sec, "
                     "word_count, published_at, metadata_json) VALUES ('de', :k, :t, :c, :o, :s, :e, 'candidate', 'done', :d, :w, :p, :m)"),
                {"k": kind, "t": f"{titles[n % 10].format(n=n)} {chr(65 + n % 26)}{chr(97 + n // 3)}", "c": f"Kanal {n % 9}", "o": origin, "s": source, "e": f"lib{n}",
                 "d": None if kind == "article" else 240 + 97 * (n % 13), "w": 300 + 40 * (n % 9) if kind == "article" else None,
                 "p": to_iso(now - timedelta(days=n)), "m": json.dumps(meta)},
            ).lastrowid)
            conn.execute(
                text("INSERT INTO content_scores (content_item_id, profile_version, coverage, expected_unknown, unknown_density, i1_score, band) "
                     "VALUES (:i, 1, :c, 12, 1.5, :f, :b)"), {"i": ids[-1], "c": coverage, "f": fit - n / 1000, "b": band})
        for n in range(0, 24, 2):
            conn.execute(
                text("INSERT INTO activity_sessions (language_code, activity, modality, tracking, started_at, active_seconds, content_item_id, title) "
                     "VALUES ('de', 'video', 'listening', 'auto', :at, :s, :i, 'x')"),
                {"at": to_iso(now - timedelta(days=n + 1)), "s": 20 + 45 * (n % 7), "i": ids[n]})
        conn.execute(text("UPDATE content_items SET progress = 0.4, last_opened_at = :at WHERE id = :i"), {"at": to_iso(now - timedelta(days=2)), "i": ids[9]})
    client.post(f"/api/content/{ids[30]}/dismiss", json={"reason": "channel"})
    client.post(f"/api/content/{ids[31]}/dismiss", json={})
    client.post(f"/api/content/{ids[33]}/opinion", json={"opinion": "like"})
    client.post(f"/api/content/{ids[36]}/opinion", json={"opinion": "dislike"})
    client.post("/api/recommend/seen", json={"ids": ids[40:50], "surface": "watch"})
    client.put("/api/interests", json={"lang": "de", "kind": "subject", "name": "history", "wish": "more"})
    client.put("/api/interests", json={"lang": "de", "kind": "format", "name": "news", "wish": "less"})


@needs_node
def test_the_phone_ranks_the_suggestions_as_the_computer(client, tmp_path: Path) -> None:
    from app.sync import phone_packs

    _make_a_library(client)
    with client.app.state.engine.begin() as conn:
        everything, _ = changelog.missing(conn, {}, limit=100_000)
        suggestions = phone_packs.suggestions(conn, "de")
    pack_file = tmp_path / "suggestions.json"
    pack_file.write_text(json.dumps(suggestions["body"], ensure_ascii=False), encoding="utf-8")
    got = PhoneDevice(tmp_path).run([
        {"receive": _entries_file(tmp_path, "laptop.json", everything), "name": "received"},
        {"pack": ["suggestions", "de", suggestions["version"], str(pack_file)]},
        *[{"call": [m, p, None], "name": p} for m, p in RANKED_READS],
    ])
    assert not got["received"]["errors"], got["received"]["errors"][:3]

    def rounded(value: Any) -> Any:  # a time a second later moves the last digit
        if isinstance(value, dict):
            return {k: rounded(v) for k, v in value.items()}
        if isinstance(value, list):
            return [rounded(v) for v in value]
        return round(value, 2) if isinstance(value, float) else value

    for method, path in RANKED_READS:
        mine, theirs = got[path], client.request(method, path).json()
        assert mine["status"] == 200, (path, mine)
        for listed in ("items", "picks"):
            if listed in theirs:
                assert [i["title"] for i in mine["json"][listed]] == [i["title"] for i in theirs[listed]], path
        assert rounded(_normalise(mine["json"])) == rounded(_normalise(theirs)), path
    assert len(got[RANKED_READS[0][1]]["json"]["items"]) >= 8
    assert got["/api/continue?lang=de"]["json"]["items"]


@needs_node
def test_the_phones_engine_answers_as_the_computer(client, tmp_path: Path) -> None:
    """Phase 4: your overview, level and starting point, and (from the computer's suggestions pack) each item's level
    and the suggestions, as the computer gives them."""
    from app.sync import phone_packs

    engine = client.app.state.engine
    ids = _make_some_data(client)
    assert client.put("/api/languages/de/level", json={"level": "B1"}).status_code == 200
    with engine.begin() as conn:
        for ext, coverage, band in (("v1", 0.93, "i_plus_1"), ("v2", 0.99, "too_easy")):
            conn.execute(text("UPDATE content_items SET analysis_status = 'done', status = 'candidate', origin = 'scraper' WHERE id = :i"), {"i": ids[ext]})
            conn.execute(
                text("INSERT INTO content_scores (content_item_id, profile_version, coverage, expected_unknown, unknown_density, i1_score, band) "
                     "VALUES (:i, 1, :c, 12, 1.5, 0.8, :b)"),
                {"i": ids[ext], "c": coverage, "b": band},
            )
        everything, _ = changelog.missing(conn, {}, limit=100_000)
        suggestions = phone_packs.suggestions(conn, "de")
    pack_file = tmp_path / "suggestions.json"
    pack_file.write_text(json.dumps(suggestions["body"], ensure_ascii=False), encoding="utf-8")
    phone = PhoneDevice(tmp_path)
    got = phone.run([
        {"receive": _entries_file(tmp_path, "laptop.json", everything), "name": "received"},
        {"pack": ["suggestions", "de", suggestions["version"], str(pack_file)]},
        *[{"call": [m, p, None], "name": p} for m, p in ENGINE_READS],
    ])
    assert not got["received"]["errors"], got["received"]["errors"][:3]
    for method, path in ENGINE_READS:
        mine = got[path]
        assert mine["status"] == 200, (path, mine)
        assert _normalise(mine["json"]) == _normalise(client.request(method, path).json()), path
    assert len(got["/api/feed?lang=de&shelf=watch"]["json"]["items"]) == 1  # the other one was watched for a while: never suggested again
    assert got["/api/level/de/overview"]["json"]["hours_estimate"]["basis"] == "chosen level"
    assert [i["id"] for i in got["/api/feed?lang=de&shelf=watch"]["json"]["items"]] == [i["id"] for i in client.get("/api/feed", params={"lang": "de", "shelf": "watch"}).json()["items"]]


def test_the_phone_gets_its_packs_only_when_they_changed(client) -> None:
    from app.sync import phone_packs

    _make_some_data(client)
    cfg = client.app.state.cfg
    with client.app.state.engine.connect() as conn, client.app.state.dict_engine.connect() as dict_conn:
        first = phone_packs.packs(cfg, conn, dict_conn, "de", {})
        assert first["suggestions"]["version"] and first["suggestions"]["body"]["columns"][0] == "gid"
        again = phone_packs.packs(cfg, conn, dict_conn, "de", {n: (p or {}).get("version") for n, p in first.items()})
        assert again["suggestions"] is None


def _older_device(path: Path, name: str, gid: str, episodes: dict[str, float]) -> list[dict[str, Any]]:
    """The entries an older version wrote for a podcast it followed: the show under a random id of its own."""
    from app.db import migrate
    from app.db.engine import make_engine

    migrate.apply_migrations(path, "main")
    engine = make_engine(path)
    try:
        with engine.begin() as conn:
            changelog.start(conn, name)
            conn.execute(text("INSERT INTO languages (code, name, native_name) VALUES ('de', 'German', 'Deutsch')"))
            show = conn.execute(
                text(
                    "INSERT INTO collections (language_code, kind, title, source_url, subscribed, created_at, gid) "
                    "VALUES ('de', 'podcast', 'Langsam', 'https://example.org/feed.xml', 1, '2026-11-01T00:00:00.000Z', :g)"
                ),
                {"g": gid},
            ).lastrowid
            for guid, progress in episodes.items():
                conn.execute(
                    text(
                        "INSERT INTO content_items (language_code, type, title, collection_id, origin, source, external_id, "
                        "status, progress, added_at) VALUES ('de', 'podcast_episode', :t, :c, 'user_added', 'podcast', :e, "
                        "'library', :p, '2026-11-01T00:00:00.000Z')"
                    ),
                    {"t": guid, "c": show, "e": f"https://example.org/{guid}", "p": progress},
                )
            return list(changelog.entries(conn))
    finally:
        engine.dispose()


@needs_node
def test_the_phone_makes_one_show_of_two_as_the_computer_does(client, tmp_path: Path) -> None:
    """Two older devices followed the same show apart, each under its own random id. The computer and the phone each
    move it to its natural id on their own, agree, and an entry still naming an old id lands on the one show."""
    engine = client.app.state.engine
    a = _older_device(tmp_path / "a.db", "OLDA", "a" * 32, {"ep-1": 0.5, "ep-2": 0})
    b = _older_device(tmp_path / "b.db", "OLDB", "b" * 32, {"ep-2": 0.25, "ep-3": 0})
    # an episode OLDA added afterwards, still naming the show by its old id
    first = next(e for e in a if e["entity"] == "content_items")
    data = {k: v for k, v in first["data"].items() if k != "#id"}
    gid = "x" + "podcast|https://example.org/ep-4".encode().hex()
    late = {**first, "hlc": "9999999999999-0000-OLDA", "key": [gid],
            "data": {**data, "gid": gid, "title": "ep-4", "external_id": "https://example.org/ep-4", "progress": 0}}
    assert late["data"]["collection"] == "a" * 32
    phone = PhoneDevice(tmp_path / "phone")
    (tmp_path / "phone").mkdir()
    with engine.connect() as conn:  # the phone starts with the computer's data
        start, _ = changelog.missing(conn, {}, limit=100_000)
    assert phone.run([{"receive": _entries_file(tmp_path, "start.json", start), "name": "r"}])["r"]["errors"] == []
    batches = [a + b, [late]]
    for n, batch in enumerate(batches):
        with engine.begin() as conn:
            result = changelog.receive(conn, batch)
            assert result["errors"] == [], result["errors"][:3]
        got = phone.run([{"receive": _entries_file(tmp_path, f"batch{n}.json", batch), "name": "received"}])
        assert got["received"]["errors"] == [], got["received"]["errors"][:3]
    with engine.connect() as conn:
        laptop = changelog.snapshot(conn)
        shows = conn.execute(text("SELECT gid FROM collections WHERE kind = 'podcast'")).scalars().all()
        episodes = conn.execute(
            text(
                "SELECT i.title, i.progress FROM content_items i JOIN collections c ON c.id = i.collection_id "
                "WHERE c.kind = 'podcast' ORDER BY i.title"
            )
        ).all()
        laptop_versions = changelog.versions(conn)
    assert len(shows) == 1 and shows[0].startswith("c")  # one show, under its natural id
    assert [tuple(r) for r in episodes] == [("ep-1", 0.5), ("ep-2", 0.25), ("ep-3", 0), ("ep-4", 0)]
    mine = phone.run([{"snapshot": True, "name": "snapshot"}, {"missing": laptop_versions, "name": "for_laptop"}])
    assert changelog.differences(laptop, mine["snapshot"]) == []
    # and once they swap what each did to get there, nothing changes and nothing fails
    with engine.begin() as conn:
        everything, _ = changelog.missing(conn, {}, limit=100_000)
        assert changelog.receive(conn, mine["for_laptop"])["errors"] == []
        laptop = changelog.snapshot(conn)
    final = phone.run([{"receive": _entries_file(tmp_path, "back.json", everything), "name": "received"},
                       {"snapshot": True, "name": "snapshot"}])
    assert final["received"]["errors"] == []
    assert changelog.differences(laptop, final["snapshot"]) == []
    scratch = tmp_path / "verify"
    scratch.mkdir()
    with engine.begin() as conn:
        assert changelog.verify(conn, scratch)["identical"]
    # what the phone can't merge, it shows on its own sync screens until cleared, as the computer does
    bad = {"hlc": "0000000000001-0000-OTHER", "device": "OTHER", "entity": "from_a_newer_app", "key": ["x"], "op": "insert",
           "data": {"a": 1}}
    shown = phone.run([
        {"receive": _entries_file(tmp_path, "bad.json", [bad]), "name": "received"},
        {"call": ["GET", "/api/sync/problems", None], "name": "problems"},
        {"call": ["DELETE", "/api/sync/problems", None], "name": "cleared"},
    ])
    assert shown["received"]["errors"] and shown["problems"]["json"]["count"] == 1
    assert shown["problems"]["json"]["recent"][0]["hlc"] == bad["hlc"]
    assert shown["cleared"]["json"] == {"count": 0, "last_at": None, "recent": []}
