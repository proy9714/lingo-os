"""Your history and your wishes in the suggestions: never what you've had, what you started kept apart, what each card
offered remembered, what you said you want more of or never, and × with a reason (services/history.py, preferences.py,
feedback.py)."""

from __future__ import annotations

import pytest
from sqlalchemy import text

from app.services import discover, history, ranker, recommend, subjects, taste, variety
from test_ranker import _item, _session


@pytest.fixture(autouse=True)
def _fresh_caches():
    def clear():
        taste.invalidate()
        recommend.invalidate()
        subjects.forget()

    clear()
    yield
    clear()


def _suggested(client, shelf: str) -> list[int]:
    return [i["id"] for i in client.get("/api/feed", params={"lang": "de", "shelf": shelf, "limit": 60}).json()["items"]]


@pytest.mark.parametrize(("kind", "shelf"), [("youtube", "watch"), ("podcast_episode", "listen"), ("article", "read"), ("epub", "read")])
def test_nothing_you_have_had_is_suggested_again(client, kind: str, shelf: str) -> None:
    with client.app.state.engine.begin() as conn:
        def item(name: str, **more) -> int:
            return _item(conn, name, creator=f"von {name}", kind=kind, words=800, **more)

        new, peeked = item("Neu"), item("Kurz hineingeschaut", opened=True)
        _session(conn, peeked, 1, seconds=20)  # opened by mistake: still new to you
        finished = item("Fertig", status="finished")
        half = item("Halb gesehen", opened=True, status="in_progress")
        _session(conn, half, 5, seconds=300)
        moved = item("Ein Stück weit", status="in_progress")
        conn.execute(text("UPDATE content_items SET progress = 0.3 WHERE id = :i"), {"i": moved})
        marked = item("Woanders gesehen")
        conn.execute(text("UPDATE content_items SET metadata_json = '{\"marked_watched\": 1}' WHERE id = :i"), {"i": marked})
        imported = item("Aus dem Tracker")
        _session(conn, imported, 40, seconds=10)
        conn.execute(text("UPDATE activity_sessions SET tracking = 'import' WHERE content_item_id = :i"), {"i": imported})
    assert set(_suggested(client, shelf)) == {new, peeked}
    today = client.get("/api/recommend", params={"lang": "de"}).json()
    assert {p["id"] for p in today["picks"]} == {new, peeked}
    beside = client.get(f"/api/content/{finished}/related").json()["items"]
    assert not {i["id"] for i in beside} & {finished, half, moved, marked, imported}
    # what you started is kept apart, the latest first; not what you've finished
    started = client.get("/api/continue", params={"lang": "de"}).json()["items"]
    assert [i["id"] for i in started] == [half]


def test_a_minute_spent_takes_it_off_the_list_at_once(client) -> None:
    with client.app.state.engine.begin() as conn:
        a, b = _item(conn, "Eins", creator="A"), _item(conn, "Zwei", creator="B")
        _session(conn, a, 0, seconds=30)
    assert set(_suggested(client, "watch")) == {a, b}
    with client.app.state.engine.begin() as conn:  # the same session goes on: nothing else changes
        conn.execute(text("UPDATE activity_sessions SET active_seconds = 90 WHERE content_item_id = :i"), {"i": a})
    assert _suggested(client, "watch") == [b]


def test_another_copy_of_something_you_have_had_is_not_new(client) -> None:
    with client.app.state.engine.begin() as conn:
        _item(conn, "Die geheime Welt der Vulkane", creator="Doku-Kanal", status="finished")
        _item(conn, "Die geheime Welt der Vulkane!", creator="Zweitkanal")  # uploaded again
        _item(conn, "Ausblick", creator="Kanal", status="finished")
        other = _item(conn, "Ausblick.", creator="Anderer Kanal")  # a short title says too little on another channel
        first = _item(conn, "Ein langer Abend in Berlin", creator="Eins", fit=0.9)
        _item(conn, "Ein langer Abend in Berlin?", creator="Zwei", fit=0.5)  # the same one twice: once is enough
        conn.execute(text("INSERT INTO activity_sessions (language_code, activity, modality, tracking, title, started_at, active_seconds) "
                          "VALUES ('de', 'video', 'listening', 'import', 'Wanderung durch die Sächsische Schweiz', '2026-11-01T10:00:00.000Z', 900)"))
        _item(conn, "Wanderung durch die Sächsische Schweiz", creator="Berge")
    assert set(_suggested(client, "watch")) == {other, first}


def test_what_each_card_offered_is_remembered_once_per_showing(client) -> None:
    with client.app.state.engine.begin() as conn:
        item = _item(conn, "Rezept: Apfelstrudel", creator="Küche")
    _suggested(client, "watch")
    assert client.post("/api/recommend/seen", json={"ids": [item], "surface": "watch"}).json() == {"counted": 1}
    assert client.post("/api/recommend/seen", json={"ids": [item]}).json() == {"counted": 0}
    with client.app.state.engine.begin() as conn:
        rows = conn.execute(text("SELECT content_item_id, surface, place, json_extract(offered_json, '$.subject'), json_extract(offered_json, '$.level') FROM suggestion_log")).all()
        assert [tuple(r)[:4] for r in rows] == [(item, "watch", 0, "cooking")] and rows[0][4] < 0
        assert history.lessons(conn, "de")[0]["opened"] is False
        conn.execute(text("UPDATE content_items SET last_opened_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+5 minutes') WHERE id = :i"), {"i": item})
        assert history.lessons(conn, "de")[0]["opened"] is True


def test_what_you_ask_for_leads_and_never_means_never(client) -> None:
    with client.app.state.engine.begin() as conn:
        food = _item(conn, "Rezept: Apfelstrudel", creator="Küche", fit=0.7)
        sport = _item(conn, "Fußball am Samstag", creator="Stadion", fit=0.7)
        news = _item(conn, "Nachrichten am Abend", creator="Studio", fit=0.8)
    put = lambda **body: client.put("/api/interests", json={"lang": "de", **body})  # noqa: E731
    assert put(kind="subject", name="sport", wish="more").json()["interests"] == [{"kind": "subject", "name": "sport", "wish": "more"}]
    items = client.get("/api/feed", params={"lang": "de", "shelf": "watch"}).json()["items"]
    assert items[0]["id"] == sport and "you asked for more sport" in items[0]["reasons"]
    put(kind="format", name="news", wish="never")
    put(kind="channel", name="Küche", wish="never")
    assert _suggested(client, "watch") == [sport]
    assert put(kind="format", name="news", wish=None).status_code == 200 and news in _suggested(client, "watch")
    assert food not in _suggested(client, "watch")
    assert put(kind="subject", name="knitting", wish="more").status_code == 422
    assert client.put("/api/interests/surprise", json={"surprise": "surprising"}).json() == {"surprise": "surprising"}
    shown = client.get("/api/interests", params={"lang": "de"}).json()
    assert shown["surprise"] == "surprising" and "history" in shown["subjects"]


def test_hiding_a_card_can_say_why_and_be_taken_back(client) -> None:
    with client.app.state.engine.begin() as conn:
        a = _item(conn, "Rezept: Apfelstrudel", creator="Küche")
        b = _item(conn, "Kuchen", creator="Küche")
        c = _item(conn, "Fußball am Samstag", creator="Stadion")
    dismiss = lambda i, **body: client.post(f"/api/content/{i}/dismiss", json=body)  # noqa: E731
    said = dismiss(a).json()
    assert said["about"] == {"channel": "Küche", "subject": "cooking", "format": None}
    assert set(_suggested(client, "watch")) == {b, c}
    dismiss(a, reason="channel")  # and why
    assert _suggested(client, "watch") == [c]
    dismiss(a, dismissed=False)  # takes both back
    assert set(_suggested(client, "watch")) == {a, b, c}
    assert client.get("/api/interests", params={"lang": "de"}).json()["interests"] == []
    assert dismiss(c, reason="format").status_code == 422  # nothing is known about its format
    dismiss(c, reason="hard")
    with client.app.state.engine.connect() as conn:
        assert conn.execute(text("SELECT perceived_difficulty FROM content_items WHERE id = :i"), {"i": c}).scalar() == 5
        assert taste.build(conn, "de").channel_affinity("Stadion") == 0.0  # too hard isn't about the channel
    dismiss(c, dismissed=False)
    dismiss(b, reason="seen")
    watched = client.get("/api/content", params={"lang": "de", "shelf": "watch", "state": "watched"}).json()["items"]
    assert [i["id"] for i in watched] == [b]


def test_leaving_something_too_hard_says_nothing_about_taste() -> None:
    left = {"type": "youtube", "dismissed_by_you": 0, "seconds": 20, "opened": True, "duration_sec": 900, "status": "in_progress", "sessions": 1}
    assert taste.engagement({**left, "band": "i_plus_1"}) == -0.4
    assert taste.engagement({**left, "band": "too_hard"}) is None and taste.engagement({**left, "rated": 5}) is None


def test_a_series_has_one_card_at_a_time(client) -> None:
    with client.app.state.engine.begin() as conn:
        bulletins = [_item(conn, f"{day}.11.2026 – Langsam gesprochene Nachrichten", creator="DW", kind="article", words=500, fit=0.9 - day / 100) for day in (17, 18, 19)]
        for n, item in enumerate(bulletins):
            conn.execute(text("UPDATE content_items SET published_at = :t WHERE id = :i"), {"t": f"2026-11-{17 + n}T06:00:00.000Z", "i": item})
        parts = [_item(conn, f"Die Wanderung, Teil {n}", creator="Berge", kind="article", words=500, status="finished" if n == 1 else "candidate", fit=0.5 + n / 20) for n in (1, 2, 3)]
        plain = _item(conn, "Ein Haus am See", creator="Zeitung", kind="article", words=500, fit=0.3)
    shown = _suggested(client, "read")
    assert set(shown[:3]) == {bulletins[2], parts[1], plain}  # the latest issue, and the part after the one you've read
    assert set(shown[3:]) == {bulletins[0], bulletins[1], parts[2]}  # the others wait behind everything else
    assert variety.series_of("x", "Vulkane") == (None, False, None)


def test_one_format_or_subject_does_not_take_the_list_over() -> None:
    items = [{"id": n, "type": "article", "creator": f"Seite {n}", "kind": "reading", "format": "news" if n < 40 else None,
              "subject": None if n < 40 else ["travel", "cooking", "history"][n % 3], "audience": "native", "score": 0.9 - n * 0.004, "estimated": False} for n in range(70)]
    ctx = {"learning": {}, "tried": set(), "mix": ranker.mix_targets({"format": {"news": 300.0}}, {})}
    placed = ranker.diversify(items, lambda i: i["score"], {}, ctx, explore=False, balance=True, whole=True)
    assert sum(1 for i in placed[:24] if i["format"] == "news") <= 14  # what you read most, still at most about half
    fewer = ranker.diversify(items, lambda i: i["score"], {}, {**ctx, "mix": ranker.mix_targets({"format": {"news": 300.0}}, {"format": {"news": -0.5}})},
                             explore=False, balance=True, whole=True)
    assert sum(1 for i in fewer[:24] if i["format"] == "news") < sum(1 for i in placed[:24] if i["format"] == "news")
    assert sorted(i["id"] for i in placed) == list(range(70))


def test_what_you_like_carries_over_faintly_to_a_new_language(client) -> None:
    with client.app.state.engine.begin() as conn:
        for n in range(6):
            _session(conn, _item(conn, f"Rezept {chr(65 + n)}: Kuchen", creator="Küche", opened=True), n)
        here = taste.build(conn, "de").subjects["cooking"]
        there = taste.build(conn, "es").subjects["cooking"]
    assert 0 < there < here


def test_looking_for_new_things_turns_away_from_what_the_shelf_is_full_of() -> None:
    leanings = discover.widened({"documentary": 0.4, "news": 0.2}, {"news": 0.7, "travel": 0.1})
    assert leanings["news"] < -0.5 and leanings["documentary"] == 0.4 and "travel" not in leanings
    spec = {"searches": ["Deutsch lernen {topic}"], "topics": ["Reisen"], "native_searches": ["{topic} Doku", "{topic} Vlog"],
            "native_topics": ["Geschichte", "Kochen", "Fußball"]}
    asked = [q for run in range(20) for q in discover._queries(spec, "B1", run, 3, {"cooking": 1.0, "sport": -1.0})[1:2]]
    assert sum("Kochen" in q for q in asked) > 10 and not any("Fußball" in q for q in asked)


def test_the_daily_draw_is_the_same_on_every_device() -> None:
    draws = [taste.daily_draw("de", "neu", f"2026-11-{d:02d}", 1.5, 1.5) for d in range(1, 31)]
    assert draws == [taste.daily_draw("de", "neu", f"2026-11-{d:02d}", 1.5, 1.5) for d in range(1, 31)]
    assert min(draws) < -0.3 and max(draws) > 0.3 and abs(sum(draws) / 30) < 0.35
