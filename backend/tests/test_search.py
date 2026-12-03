"""Search: providers answer side by side, results show as they arrive, and no valid result is ever left out."""

from __future__ import annotations

import threading
import time

import httpx
import pytest
from sqlalchemy import text

from app.services import search


def wait_for(check, timeout: float = 5.0):  # noqa: ANN001, ANN201
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        value = check()
        if value:
            return value
        time.sleep(0.02)
    raise AssertionError("timed out")


def video(n: int, **extra) -> dict:  # noqa: ANN003
    return {"video_id": f"vid{n:08d}", "title": f"Video {n}", "channel": f"Kanal {n % 4}", "duration_sec": 600,
            "state": "measuring", **extra}


@pytest.fixture
def fake(monkeypatch):
    """Providers and measuring without the network: each provider answers from a table, optionally after a gate."""
    calls: list[tuple[str, int]] = []
    gates: dict[str, threading.Event] = {}
    pages: dict[str, dict[int, list[dict]]] = {}
    errors: dict[str, Exception] = {}
    outcomes: dict[str, str] = {}  # video id -> state after measuring ("ready:<band>", "no_captions", …)

    def provider(name):  # noqa: ANN001, ANN202
        def fetch(engine, lang, query, page, kind):  # noqa: ANN001, ANN202, ARG001
            calls.append((name, page))
            if name in gates:
                assert gates[name].wait(5)
            if name in errors:
                raise errors[name]
            return [dict(r) for r in pages.get(name, {}).get(page, [])]

        return fetch

    def measure(engine, cfg, lang, kind, result):  # noqa: ANN001, ANN202, ARG001
        outcome = outcomes.get(result.get("video_id") or result.get("url"), "ready:i_plus_1")
        if not outcome.startswith("ready:"):
            result["state"] = outcome
            return
        band = outcome.split(":")[1]
        with engine.begin() as conn:
            if not result.get("item_id"):  # an article is read and stored when it's measured
                result["item_id"] = conn.execute(
                    text("INSERT INTO content_items (language_code, type, title, origin, source, source_url, status) "
                         "VALUES (:l, 'article', :t, 'scraper', 'web', :u, 'candidate')"),
                    {"l": lang, "t": result["title"], "u": result["url"]},
                ).lastrowid
            conn.execute(text("UPDATE content_items SET analysis_status = 'done' WHERE id = :i"), {"i": result["item_id"]})
            conn.execute(
                text("INSERT INTO content_scores (content_item_id, profile_version, coverage, expected_unknown, i1_score, band, estimated) "
                     "VALUES (:i, 1, :c, 10, :s, :b, 0)"),
                {"i": result["item_id"], "c": 0.95 if band != "too_hard" else 0.7, "s": 0.9 if band == "i_plus_1" else 0.05, "b": band},
            )
        result["state"] = "ready"

    for name in ("library", "youtube", "playlists", "news", "wikipedia"):
        monkeypatch.setitem(search.FETCH, name, provider(name))
    monkeypatch.setattr(search, "_measure", measure)
    yield type("Fake", (), {"calls": calls, "gates": gates, "pages": pages, "errors": errors, "outcomes": outcomes})
    for gate in gates.values():
        gate.set()
    with search._LOCK:
        search._QUEUE.clear()
        search._SEARCHES.clear()
        search._RECENT.clear()


def test_results_show_before_every_provider_has_answered(client, cfg, fake) -> None:
    engine = client.app.state.engine
    fake.gates["youtube"] = threading.Event()
    fake.pages["library"] = {0: [video(1, title="Schon gefunden")]}
    fake.pages["youtube"] = {0: [video(2), video(3)]}
    first = search.start(engine, cfg, "de", "video", "Berlin")  # returns at once, with nothing fetched yet
    assert first["running"] >= 1
    early = wait_for(lambda: (s := search.snapshot(engine, first["id"]))["results"] and s)
    assert [r["title"] for r in early["results"]] == ["Schon gefunden"]
    assert {p["name"]: p["state"] for p in early["providers"]}["youtube"] == "running"
    assert early["timing"]["first_result_ms"] is not None
    fake.gates["youtube"].set()
    done = wait_for(lambda: (s := search.snapshot(engine, first["id"]))["running"] == 0 and s["pending"] == 0 and s)
    assert [r["title"] for r in done["results"]] == ["Schon gefunden", "Video 2", "Video 3"]  # added in arrival order
    assert all(r["item"] for r in done["results"])  # YouTube finds are saved so they can be opened


def test_the_same_video_from_two_providers_is_shown_once(client, cfg, fake) -> None:
    engine = client.app.state.engine
    fake.pages["library"] = {0: [video(7)]}
    fake.gates["youtube"] = threading.Event()
    fake.pages["youtube"] = {0: [video(7), video(8)]}
    started = search.start(engine, cfg, "de", "video", "Kanal")
    wait_for(lambda: search.snapshot(engine, started["id"])["results"])
    fake.gates["youtube"].set()
    done = wait_for(lambda: (s := search.snapshot(engine, started["id"]))["running"] == 0 and s)
    keys = [r["key"] for r in done["results"]]
    assert keys == ["yt:vid00000007", "yt:vid00000008"] and len(set(keys)) == len(keys)
    assert done["results"][0]["also"] == ["youtube"]


def test_articles_with_the_same_address_are_merged() -> None:
    a = search.normalize_url("https://www.spiegel.de/wissen/klima-a-1.html?utm_source=bing&x=1")
    b = search.normalize_url("http://spiegel.de/wissen/klima-a-1.html/?x=1")
    assert a == b


def test_a_failing_provider_leaves_the_others_results(client, cfg, fake) -> None:
    engine = client.app.state.engine
    fake.errors["news"] = httpx.ConnectError("offline")
    fake.pages["wikipedia"] = {0: [{"url": "https://de.wikipedia.org/wiki/Berlin", "title": "Berlin", "site": "Wikipedia"}]}
    started = search.start(engine, cfg, "de", "article", "Berlin")
    done = wait_for(lambda: (s := search.snapshot(engine, started["id"]))["running"] == 0 and s["pending"] == 0 and s)
    providers = {p["name"]: p for p in done["providers"]}
    assert providers["news"]["state"] == "failed" and providers["news"]["error"]
    assert providers["wikipedia"]["state"] == "done"
    assert [r["title"] for r in done["results"]] == ["Berlin"]
    # scrolling on asks the failed provider for its first page again
    search.more(engine, cfg, started["id"])
    wait_for(lambda: fake.calls.count(("news", 0)) >= 2)


def test_results_off_your_level_or_unreadable_stay_in_the_list(client, cfg, fake) -> None:
    engine = client.app.state.engine
    fake.pages["youtube"] = {0: [video(n) for n in range(1, 6)]}
    fake.outcomes.update({
        "vid00000001": "ready:too_hard", "vid00000002": "no_captions", "vid00000003": "other_language",
        "vid00000004": "failed", "vid00000005": "ready:i_plus_1",
    })
    started = search.start(engine, cfg, "de", "video", "Doku")
    done = wait_for(lambda: (s := search.snapshot(engine, started["id"]))["running"] == 0 and s["pending"] == 0 and len(s["results"]) == 5 and s)
    by_title = {r["title"]: r for r in done["results"]}
    assert [r["state"] for r in done["results"]] == ["ready", "no_captions", "other_language", "failed", "ready"]
    assert by_title["Video 1"]["item"]["band"] == "too_hard" and not by_title["Video 1"]["pick"]
    assert by_title["Video 5"]["pick"]  # right for your level: marked, not moved
    assert by_title["Video 5"]["rank"] > by_title["Video 1"]["rank"]
    assert all(r["rank"] is not None for r in done["results"])  # everything rated, nothing hidden


def test_ranking_waits_for_nothing(client, cfg, fake, monkeypatch) -> None:
    engine = client.app.state.engine
    taste_gate = threading.Event()
    monkeypatch.setattr(search, "_load_taste", lambda engine, state: taste_gate.wait(5) and None)
    fake.pages["youtube"] = {0: [video(1)]}
    started = search.start(engine, cfg, "de", "video", "Musik")
    done = wait_for(lambda: (s := search.snapshot(engine, started["id"]))["pending"] == 0 and s["results"] and s)
    assert done["ranked"] is False  # your taste isn't worked out yet: the results are there all the same
    assert done["results"][0]["state"] == "ready" and done["results"][0]["rank"] is not None
    taste_gate.set()


def test_scrolling_pages_through_every_provider_without_repeats(client, cfg, fake, monkeypatch) -> None:
    engine = client.app.state.engine
    monkeypatch.setitem(search.PAGE_SIZE, "youtube", 3)
    fake.pages["youtube"] = {0: [video(1), video(2), video(3)], 1: [video(3), video(4), video(5)], 2: [video(6)]}
    started = search.start(engine, cfg, "de", "video", "Reise")
    wait_for(lambda: search.snapshot(engine, started["id"])["running"] == 0)
    fake.gates["youtube"] = threading.Event()
    search.more(engine, cfg, started["id"])
    search.more(engine, cfg, started["id"])  # a second scroll event while the page is loading asks for nothing more
    fake.gates["youtube"].set()
    wait_for(lambda: search.snapshot(engine, started["id"])["running"] == 0)
    assert fake.calls.count(("youtube", 1)) == 1 and ("youtube", 2) not in fake.calls
    search.more(engine, cfg, started["id"])
    done = wait_for(lambda: (s := search.snapshot(engine, started["id"]))["running"] == 0 and s["exhausted"] and s)
    keys = [r["key"] for r in done["results"]]
    assert len(keys) == len(set(keys)) == 6
    assert [r["position"] for r in done["results"]] == [0, 1, 2, 4, 5, 6]  # their places in YouTube's own list


def test_searching_again_reuses_the_results(client, cfg, fake) -> None:
    engine = client.app.state.engine
    fake.pages["youtube"] = {0: [video(1)]}
    first = search.start(engine, cfg, "de", "video", "Fußball")
    wait_for(lambda: search.snapshot(engine, first["id"])["running"] == 0)
    again = search.start(engine, cfg, "de", "video", "  fußball ")
    assert again["id"] == first["id"] and fake.calls.count(("youtube", 0)) == 1


def test_the_newest_search_is_measured_first_and_left_searches_stop() -> None:
    old = {"language": "de", "kind": "video", "generation": 1, "superseded": False}
    new = {"language": "de", "kind": "video", "generation": 2, "superseded": False}
    left = [{"order": n, "state": "measuring"} for n in range(2)]
    fresh = [{"order": n, "state": "measuring"} for n in range(2)]
    with search._LOCK:  # the measuring workers wait while the queue is read here by hand
        try:
            search._QUEUE.extend([(old, r, None, None) for r in left] + [(new, r, None, None) for r in fresh])
            assert search._pick_job()[1] is fresh[0]
            search._SEARCHES.update({"old": old, "new": new})
            search._supersede(new)
            assert search._pick_job()[1] is fresh[1]
            assert [r["state"] for r in left] == ["unchecked", "unchecked"] and not search._QUEUE
            assert search._pick_job() is None
        finally:
            search._QUEUE.clear()
            search._SEARCHES.clear()


def test_the_search_api_answers_at_once_and_pages(client, fake) -> None:
    fake.gates["youtube"] = threading.Event()
    fake.pages["youtube"] = {0: [video(1)]}
    began = time.monotonic()
    started = client.post("/api/search", json={"lang": "de", "kind": "video", "q": "Berlin"})
    assert started.status_code == 200 and time.monotonic() - began < 2  # not held up by the slow provider
    body = started.json()
    assert body["running"] >= 1 and {p["name"] for p in body["providers"]} == {"library", "youtube", "playlists"}
    fake.gates["youtube"].set()
    wait_for(lambda: client.get(f"/api/search/{body['id']}").json()["running"] == 0)
    assert client.post(f"/api/search/{body['id']}/more").status_code == 200
    assert client.get("/api/search/nope").status_code == 404
