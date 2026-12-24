"""How the suggestions keep learning from you: kinds and formats you spend time on, the share of native content you take
to, how often new channels work out, the things you enjoyed each kept as an interest ("because you watched …"),
re-uploads, weights fitted to how much of each card you watched, a screen spread over many channels, Up next beside
what you're watching, and discovery steered by all of it."""

from __future__ import annotations

import math
import random
from collections import Counter

import pytest
from sqlalchemy import text

from app.services import discover, podcasts, ranker, recommend, taste, variety
from test_ranker import _contains, _item, _session


@pytest.fixture(autouse=True)
def _fresh_caches():
    """Learned profiles are kept per language for a minute or two: each test starts from its own database."""
    taste.invalidate()
    recommend.invalidate()
    yield
    taste.invalidate()
    recommend.invalidate()


def _video(n: int, creator: str, score: float, *, audience: str = "native", estimated: bool = False) -> dict:
    return {"id": n, "type": "youtube", "title": f"Video {n}", "creator": creator, "audience": audience, "format": None,
            "score": score, "estimated": estimated, "band": "i_plus_1", "kind": "video"}


def _owners(items: list[dict]) -> Counter:
    return Counter(i["creator"] for i in items)


# ------------------------------------------------------------------ a screen spread over many channels


def test_the_channel_you_like_most_does_not_fill_the_screen() -> None:
    """One channel scoring best all the way down used to take 2 of every 8 places; within a screenful it now tires."""
    items = [_video(n, "Liebling", 0.95 - n * 0.002) for n in range(40)]
    items += [_video(100 + n, f"Kanal {n % 20}", 0.7 - n * 0.002) for n in range(60)]
    items.sort(key=lambda i: -i["score"])
    placed = ranker.diversify(items, lambda i: i["score"], {}, None, explore=False, balance=True, whole=True)
    first = _owners(placed[:24])
    assert first["Liebling"] <= 4, first  # still the most of any one channel, but not a quarter of the screen
    assert first["Liebling"] == max(first.values())
    assert len(first) >= 15
    assert sorted(i["id"] for i in placed) == sorted(i["id"] for i in items)  # reordered, nothing dropped


def test_a_channel_far_down_the_list_still_competes_for_the_first_screen() -> None:
    """Four channels with a hundred close fits between them, and one other channel scored well below: its best item
    is brought into every place's shortlist, so it gets a place on the first screen."""
    items = [_video(n, f"Nah {n % 4}", 0.9 - n * 0.0005) for n in range(100)]
    items.append(_video(999, "Fern", 0.3))
    placed = ranker.diversify(items, lambda i: i["score"], {}, None, explore=False, balance=True, whole=True)
    assert 999 in [i["id"] for i in placed[:24]]


def test_exploring_places_reach_far_down_for_something_new() -> None:
    known = [_video(n, f"Bekannt {n % 6}", 0.95 - n * 0.003) for n in range(200)]
    new = _video(500, "Neu", 0.36, estimated=True)
    ctx = {"learning": {}, "tried": {f"bekannt{n}" for n in range(6)}, "explore_every": 4}
    placed = ranker.diversify(known + [new], lambda i: i["score"], {}, ctx, whole=True)
    position = [i["id"] for i in placed].index(500)
    assert position == ranker.EXPLORE_FIRST and placed[position]["_explore"]
    explored = [n for n, i in enumerate(placed[:20]) if i.get("_explore")]
    assert explored == [ranker.EXPLORE_FIRST]  # the one new thing, at the first exploring place
    assert all((n - ranker.EXPLORE_FIRST) % 4 == 0 for n in explored)
    # but not for something that hardly fits you
    placed = ranker.diversify(known + [_video(501, "Neu", 0.02, estimated=True)], lambda i: i["score"], {}, ctx, whole=True)
    assert not any(i.get("_explore") for i in placed[:20])


def test_challenges_mixed_in_come_from_channels_not_already_on_screen() -> None:
    core = [_video(n, f"Kanal {n % 5}", 0.9 - n * 0.01) for n in range(20)]
    reach = [{**_video(100 + n, "Kanal 0", 0.5), "reach": "challenge"} for n in range(3)]
    reach.append({**_video(200, "Anderswo", 0.4), "reach": "challenge"})
    out = variety.interleave_reach(core, reach, lambda i: i["score"])
    first_reach = next(i for i in out if i.get("reach"))
    assert first_reach["creator"] == "Anderswo"  # the best challenge is from a channel the screen already shows
    assert sorted(i["id"] for i in out) == sorted(i["id"] for i in core + reach)


# ------------------------------------------------------------------ the kinds of content you spend time on


def test_today_gives_each_kind_places_in_proportion_to_your_time() -> None:
    quotas = recommend.kind_quotas({"video": 900.0, "reading": 120.0}, {"video", "reading", "podcast"}, 12)
    assert quotas["video"] == math.ceil(recommend.KIND_MAX_SHARE * 12)  # most of the list, never all of it
    assert quotas["video"] > quotas["reading"] >= quotas["podcast"] >= 1  # a kind you haven't tried keeps a place
    even = recommend.kind_quotas({}, {"video", "reading", "podcast"}, 12)
    assert even == {"video": 4, "reading": 4, "podcast": 4}  # nothing known yet: equal shares
    assert recommend.kind_quotas({"video": 10.0}, {"video"}, 12) == {"video": 12}


def _watched(conn, title: str, creator: str, *, share: float, days_ago: float = 3, kind: str = "youtube",
             duration: int = 600, words: int | None = None) -> int:
    item = _item(conn, title, creator=creator, kind=kind, duration=duration, words=words, opened=True,
                 status="finished" if share >= 0.9 else "in_progress")
    seconds = int(share * duration) if kind != "article" else int(share * (words or 600) / 150 * 60)
    if kind == "article":
        conn.execute(text("UPDATE content_items SET progress = :p WHERE id = :i"), {"p": share, "i": item})
    _session(conn, item, days_ago, seconds=max(seconds, 1))
    return item


def test_taste_learns_kinds_formats_and_how_native_you_like_it(client) -> None:
    with client.app.state.engine.begin() as conn:
        for n in range(6):  # documentaries and interviews for native speakers: watched to the end
            _watched(conn, f"Doku: Die Alpen {n}", f"Doku-Kanal {n % 3}", share=1.0, days_ago=2 + n)
            _watched(conn, f"Interview mit einer Bäckerin {n}", f"Gespräch {n % 2}", share=0.9, days_ago=4 + n)
        for n in range(5):  # lessons: opened and left within a minute
            _watched(conn, f"Deutsch lernen: Lektion {n} (A2)", f"Deutsch mit Anja {n % 2}", share=0.05, days_ago=3 + n)
        _watched(conn, "Ein Artikel über Vulkane", "Spektrum", share=1.0, kind="article", words=1500)
        profile = taste.build(conn, "de")
    assert profile.formats["documentary"] > 0.3 and profile.formats["interview"] > 0.3
    assert profile.formats["lesson"] < 0
    assert profile.native_share > 0.6  # the lists lean toward content made for native speakers
    shares = profile.kind_share()
    assert shares["video"] > shares["reading"] > 0 and shares["podcast"] == 0
    assert ranker.EXPLORE_FIRST <= profile.explore_every and 4 <= profile.explore_every <= 8
    summary = profile.summary()
    assert [f["format"] for f in summary["formats"]][:2] in (["documentary", "interview"], ["interview", "documentary"])
    assert summary["fewer_formats"][0]["format"] == "lesson"
    assert summary["kinds"][0]["kind"] == "video"
    reasons = profile.multiplier({"type": "youtube", "title": "Doku: Vulkane in Island", "creator": "Unbekannt"})[1]
    assert "a kind you enjoy (documentary)" in reasons


def test_what_you_tried_first_from_new_channels_sets_the_exploring_rate(client) -> None:
    with client.app.state.engine.begin() as conn:
        for n in range(10):  # ten channels tried once each, every one of them watched to the end
            _watched(conn, f"Video {n}", f"Neu {n}", share=1.0, days_ago=1 + n)
        keen = taste.build(conn, "de").explore_every
        conn.execute(text("DELETE FROM activity_sessions"))
        conn.execute(text("UPDATE content_items SET status = 'in_progress', last_opened_at = NULL"))
        for n in range(10):  # ten more, each left at once
            _watched(conn, f"Anderes {n}", f"Fremd {n}", share=0.02, days_ago=1 + n)
        wary = taste.build(conn, "de").explore_every
    assert keen < wary
    assert keen >= taste.EXPLORE_RANGE[0] and wary <= taste.EXPLORE_RANGE[1]


# ------------------------------------------------------------------ interests: because you watched …, re-uploads


def _anchored_profile() -> taste.TasteProfile:
    profile = taste.TasteProfile("de", signals=2)  # too few for daily channel draws: deterministic
    volcano = {1: 0.6, 2: 0.5, 3: 0.4, 4: 0.48}
    profile.anchors = [taste.Anchor(10, "Vulkane in Island", "video", "dokukanal", 1.0, volcano)]
    profile.avoid = [taste.Anchor(11, "Börsenkurse heute", "video", "finanz", 1.0, {20: 0.7, 21: 0.7})]
    profile.index()
    return profile


def test_something_close_to_one_thing_you_enjoyed_says_so() -> None:
    profile = _anchored_profile()
    near = {1: 0.5, 2: 0.3, 9: 0.81}  # shares a few of its words: on the same subject
    factor, reasons = profile.multiplier({"id": 50, "type": "youtube", "title": "Lava", "creator": "Anderer Kanal"}, near)
    assert factor > 1.0 and "because you watched “Vulkane in Island”" in reasons
    away = {20: 0.7, 21: 0.7}
    assert profile.multiplier({"id": 51, "type": "youtube", "title": "Aktien", "creator": "Börse"}, away)[0] < 1.0


def test_a_re_upload_of_something_you_watched_sinks() -> None:
    profile = _anchored_profile()
    same = {1: 0.6, 2: 0.5, 3: 0.4, 4: 0.48}  # the same words, on another channel: most likely the same video again
    factor, reasons = profile.multiplier({"id": 52, "type": "youtube", "title": "Vulkane", "creator": "Kopie"}, same)
    assert factor < 1.0
    assert reasons and reasons[0].startswith("looks a lot like “Vulkane in Island”")
    own = profile.multiplier({"id": 53, "type": "youtube", "title": "Vulkane 2", "creator": "Doku-Kanal"}, same)
    assert own[0] > 1.0  # from the channel itself: a follow-up, not a copy


# ------------------------------------------------------------------ weights fitted to how much you watched


def test_how_much_of_a_card_you_watched_counts_not_just_the_click() -> None:
    assert ranker.outcome(False, None) == 0.0
    assert ranker.outcome(True, None) == 0.5
    assert ranker.outcome(True, 1.3) == 1.0
    assert ranker.outcome(True, -1.0) == 0.1  # opened and left at once: barely better than passed by


def test_weights_follow_what_you_watched_through_and_recent_cards_count_more(monkeypatch) -> None:
    from app.db import settings_store

    stored: dict = {}
    monkeypatch.setattr(settings_store, "get", lambda conn, key, default=None: stored.get(key, default))
    monkeypatch.setattr(settings_store, "put", lambda conn, key, value: stored.__setitem__(key, value))
    monkeypatch.setattr(settings_store, "put_now", lambda conn, key, value: stored.__setitem__(key, value))
    rng = random.Random(4)
    rows = []
    for n in range(300):
        learn = rng.uniform(-0.5, 0.5)
        recent = n % 3 != 0
        # lately: cards that teach more are opened and watched through; long ago, you opened the others and left them
        good = learn > 0 if recent else learn < 0
        opened = good or rng.random() < 0.2
        engaged = (1.0 if good else -0.4) if opened else None
        rows.append(({"learn": learn, "reinforce": 0.0}, ranker.outcome(opened, engaged), 1.0 if recent else 0.02))
    fitted = ranker.fit_weights(None, "de", rows, force=True)
    assert fitted["fitted"] and fitted["weights"]["learn"] > ranker.WEIGHTS["learn"]
    assert fitted["opened"] > 0 and 0 < fitted["effective"] < len(rows)
    flipped = [(parts, label, 1.0 if weight < 1 else 0.02) for parts, label, weight in rows]  # the other way round
    assert ranker.fit_weights(None, "de", flipped, force=True)["weights"]["learn"] < fitted["weights"]["learn"]


# ------------------------------------------------------------------ up next


def test_a_like_or_dislike_beside_what_you_watch_teaches_the_suggestions(client) -> None:
    """A thumbs up or down outweighs the time spent: a video left at once but liked counts for its channel, one
    watched through but disliked counts against; a disliked item is never suggested again, yet stays in your history."""
    with client.app.state.engine.begin() as conn:
        liked = _watched(conn, "Kurz reingeschaut", "Lieblingskanal", share=0.05)
        disliked = _watched(conn, "Ganz gesehen", "Nervkanal", share=1.0)
        waiting = _item(conn, "Noch nicht gesehen", creator="Anderer Kanal")
    body = client.post(f"/api/content/{liked}/opinion", json={"opinion": "like"})
    assert body.status_code == 200 and body.json()["metadata"]["opinion"] == "like"
    assert client.post(f"/api/content/{disliked}/opinion", json={"opinion": "dislike"}).status_code == 200
    with client.app.state.engine.connect() as conn:
        profile = taste.build(conn, "de")
    assert profile.channel_affinity("Lieblingskanal") > 0.3 and profile.channel_affinity("Nervkanal") < -0.3

    def suggested() -> set[int]:
        with client.app.state.engine.connect() as conn:
            return {i["id"] for i in recommend.candidates(conn, "de")}

    assert waiting in suggested()
    client.post(f"/api/content/{waiting}/opinion", json={"opinion": "dislike"})
    assert waiting not in suggested()
    taken_back = client.post(f"/api/content/{waiting}/opinion", json={"opinion": None}).json()
    assert "opinion" not in taken_back["metadata"] and waiting in suggested()

    watched = client.get("/api/content", params={"lang": "de", "shelf": "watch", "state": "watched"}).json()
    assert disliked in [i["id"] for i in watched["items"]]  # still in your history
    assert client.post(f"/api/content/{liked}/opinion", json={"opinion": "love"}).status_code == 422
    assert client.post("/api/content/999999/opinion", json={"opinion": "like"}).status_code == 404


def _topic_words(conn, prefix: str, count: int) -> list[int]:
    return [
        conn.execute(
            text("INSERT INTO lexemes (language_code, lemma, freq_rank, pos) VALUES ('de', :l, :r, 'NOUN')"),
            {"l": f"{prefix}{n}", "r": 3000 + hash((prefix, n)) % 20000},
        ).lastrowid
        for n in range(count)
    ]


def test_up_next_follows_the_series_then_the_channel_then_the_topic(client) -> None:
    with client.app.state.engine.begin() as conn:
        series = conn.execute(text("INSERT INTO collections (language_code, kind, title) VALUES ('de', 'podcast', 'Reihe')")).lastrowid
        volcano = _topic_words(conn, "vulkan", 6)
        episodes = []
        for n in (1, 2, 3):
            item = _item(conn, f"Vulkane, Teil {n}", creator="Doku-Kanal")
            conn.execute(text("UPDATE content_items SET collection_id = :c, collection_index = :n WHERE id = :i"),
                         {"c": series, "n": n, "i": item})
            _contains(conn, item, *volcano[:4])
            episodes.append(item)
        same_channel = _item(conn, "Etwas ganz anderes", creator="Doku-Kanal")
        article = _item(conn, "Wie Vulkane entstehen", creator="Spektrum", kind="article", words=900)
        _contains(conn, article, *volcano)
        for n in range(16):  # the rest of the library, on other subjects
            other = _item(conn, f"Kochen {n}", creator=f"Koch {n % 8}")
            _contains(conn, other, *_topic_words(conn, f"thema{n}-", 5))
        for n in range(2):  # two more things to read, on other subjects
            text_ = _item(conn, f"Lesestoff {n}", creator=f"Zeitung {n}", kind="article", words=800)
            _contains(conn, text_, *_topic_words(conn, f"lesen{n}-", 5))
    current = episodes[0]
    got = client.get(f"/api/content/{current}/related", params={"n": 8})
    assert got.status_code == 200
    items = got.json()["items"]
    assert items[0]["id"] == episodes[1] and items[0]["related"] == "next"
    assert items[0]["reasons"][0] == "the next one in this series"
    by_id = {i["id"]: i for i in items}
    assert current not in by_id
    assert by_id[same_channel]["related"] == "owner" and by_id[same_channel]["reasons"][0] == "more from Doku-Kanal"
    assert by_id[article]["related"] == "topic"  # another kind of content joins because it's on the same subject
    assert by_id[article]["reasons"][0] == "on a similar topic, as something to read"
    assert sum(1 for i in items if i["creator"] == "Doku-Kanal") <= recommend.RELATED_PER_OWNER
    after_text = client.get(f"/api/content/{article}/related").json()["items"]
    assert [i["kind"] for i in after_text[:2]] == ["reading", "reading"]  # after a text, more to read comes first
    assert any(i["kind"] == "video" and i["related"] == "topic" for i in after_text)  # the videos on its subject after
    assert client.get("/api/content/999999/related").status_code == 404


# ------------------------------------------------------------------ discovery steered by what you finish


def _sources() -> dict:
    import yaml

    from app.config import ROOT

    return yaml.safe_load((ROOT / "config" / "sources.yaml").read_text(encoding="utf-8"))["languages"]


def test_video_searches_lean_toward_formats_you_finish() -> None:
    spec = _sources()["de"]
    likes = {"interview": 0.9, "documentary": -0.4}
    counts = {"plain": Counter(), "taste": Counter()}
    for run in range(60):
        plain = discover._queries(spec, "B1", run, count=3)
        leaning = discover._queries(spec, "B1", run, count=3, formats=likes)
        for name, queries in (("plain", plain), ("taste", leaning)):
            assert len(queries) == 3 and len(set(queries)) == 3, queries
            lessons = discover._templated(spec["searches"], spec.get("topics") or [""], "B1", run, 3)
            assert sum(1 for q in queries if q in lessons) == 1, queries  # still one search for lessons
            counts[name].update("interview" if q.startswith("Interview") else "doku" if q.endswith(("Doku", "Reportage")) else "other"
                                for q in queries if q not in lessons)
    assert counts["taste"]["interview"] > counts["plain"]["interview"] * 1.3
    assert counts["taste"]["doku"] < counts["plain"]["doku"]
    assert counts["taste"]["doku"] > 0  # leaning, not narrowing: every format still comes up
    assert discover._queries(spec, "B1", 5, count=3, formats={}) == discover._queries(spec, "B1", 5, count=3)


def test_podcast_browse_topics_lean_toward_formats_you_finish() -> None:
    natives = podcasts.NATIVE_QUERIES["de"]
    plain, leaning = Counter(), Counter()
    for day in range(739000, 739200):
        plain.update(podcasts._browse_topics(natives, day, None))
        topics = podcasts._browse_topics(natives, day, {"interview": 0.9, "news": -0.5})
        assert len(topics) == len(set(topics)) == podcasts.NATIVE_PER_DAY
        leaning.update(topics)
    talk, news = natives[podcasts.NATIVE_FORMATS.index("interview")], natives[podcasts.NATIVE_FORMATS.index("news")]
    assert leaning[talk] > plain[talk] and leaning[news] < plain[news]
    assert set(leaning) == set(natives)  # every topic still comes up on some days


def test_whisper_measures_first_what_is_highest_on_your_listen_list(client) -> None:
    with client.app.state.engine.begin() as conn:
        episodes = [_item(conn, f"Folge {n}", creator="Show", kind="podcast_episode", fit=0.9 - n * 0.1) for n in range(4)]
        conn.execute(text("UPDATE content_scores SET estimated = 1"))
        assert podcasts.to_transcribe(conn, "de", limit=2) == episodes[:2]  # no list yet: the best estimated fit
        order = [episodes[3], 12345, episodes[1]]
        assert podcasts.to_transcribe(conn, "de", limit=3, order=order) == [episodes[3], episodes[1], episodes[0]]
        assert podcasts.to_transcribe(conn, "de", limit=0, order=order) == []
