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
            k: _normalise(v) for k, v in value.items() if k != "tracker_path" and (k not in {"rank", "lexeme_id", "id"} or not isinstance(v, (int, type(None))))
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
    assert len(got["/api/feed?lang=de&shelf=watch"]["json"]["items"]) == 2
    assert got["/api/level/de/overview"]["json"]["hours_estimate"]["basis"] == "chosen level"
    assert [i["id"] for i in got["/api/feed?lang=de&shelf=watch"]["json"]["items"]] == [i["id"] for i in client.get("/api/feed", params={"lang": "de", "shelf": "watch"}).json()["items"]]


def test_the_phone_gets_its_packs_only_when_they_changed(client) -> None:
    from app.sync import phone_packs

    _make_some_data(client)
    cfg = client.app.state.cfg
    with client.app.state.engine.connect() as conn, client.app.state.dict_engine.connect() as dict_conn:
        first = phone_packs.packs(cfg, conn, dict_conn, "de", {})
        assert first["suggestions"]["version"] and first["suggestions"]["body"]["columns"][0] == "gid"
        assert first["level"] == {"version": None, "body": None}  # no dictionary here: the computer runs the test
        again = phone_packs.packs(cfg, conn, dict_conn, "de", {n: (p or {}).get("version") for n, p in first.items()})
        assert again["suggestions"] is None
