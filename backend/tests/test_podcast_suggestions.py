"""Podcast levels and shows to try (services/podcasts.py, podcast_suggestions.py). No network: fetchers are fakes."""

from __future__ import annotations

import json
from typing import Any

import pytest
from sqlalchemy import text

from app.db import settings_store
from app.ingest.subtitles import parse_podcast_json
from app.services import podcast_suggestions as suggest
from app.services import podcasts

VTT = "WEBVTT\n\n" + "\n\n".join(
    f"00:00:{n:02d}.000 --> 00:00:{n + 1:02d}.000\nSatz {n}: Das Wetter ist heute schön und die Kinder spielen im Park." for n in range(10)
)


def feed(name: str, *, about: str = "", episodes: int = 3, transcript: str | None = None, language: str = "de") -> str:
    items = "".join(
        f"<item><title>Folge {n}</title><guid>https://{name}.example/{n}</guid><pubDate>Mon, {n:02d} Nov 2026 06:00:00 +0000</pubDate>"
        f'<enclosure url="https://{name}.example/{n}.mp3" type="audio/mpeg"/><itunes:duration>600</itunes:duration>'
        + (f'<podcast:transcript url="{transcript}" type="text/vtt"/>' if transcript and n == episodes else "") + "</item>"
        for n in range(episodes, 0, -1)
    )
    return (
        '<rss xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd" xmlns:podcast="https://podcastindex.org/namespace/1.0"><channel>'
        f"<title>{name}</title><itunes:author>{name}</itunes:author><language>{language}</language><description>{about}</description>{items}</channel></rss>"
    )


FEEDS = {
    "https://gut.example/f": feed("gut", transcript="https://gut.example/t.vtt"),
    "https://b1.example/f": feed("Deutsch lernen B1"),
    "https://c2.example/f": feed("Deutsch lernen C2"),
    "https://news.example/f": feed("news"),
    "https://franz.example/f": feed("franz", language="fr"),
    "https://gut.example/t.vtt": VTT,
}


def fetch(url: str) -> str:
    if url not in FEEDS:
        raise podcasts.feeds.FeedError("no such page")
    return FEEDS[url]


class Directory:
    """Apple's directory: the same shows for every term."""

    def __init__(self, *names: str) -> None:
        self.names, self.asked = names, 0

    def get(self, _url: str, params: dict[str, Any], **_: Any) -> Any:
        self.asked += 1
        names = self.names

        class Answer:
            status_code = 200

            @staticmethod
            def json() -> dict[str, Any]:
                return {"results": [{"collectionName": n, "artistName": n, "feedUrl": f"https://{n}.example/f", "primaryGenreName": n} for n in names]}

        return Answer()


def level(engine, value: str) -> None:  # noqa: ANN001
    with engine.begin() as conn:
        conn.execute(text("DELETE FROM proficiency_profiles WHERE language_code = 'de'"))
        conn.execute(
            text("INSERT INTO proficiency_profiles (language_code, version, vocab_r50, vocab_k, est_vocab_size, est_level, level_confidence) "
                 "VALUES ('de', 1, 3000, 1.5, 3000, :l, 0.5)"),
            {"l": value},
        )


def test_transcripts_as_json_are_lines_or_single_words() -> None:
    lines = parse_podcast_json(json.dumps({"version": "1.0.0", "segments": [{"startTime": 1.5, "endTime": 3, "body": "Das ist ein ganzer Satz."}]}))
    assert [(c.start_ms, c.end_ms, c.text) for c in lines] == [(1500, 3000, "Das ist ein ganzer Satz.")]
    words = [{"startTime": n / 2, "endTime": n / 2 + 0.4, "body": w} for n, w in enumerate("Das ist gut. Und das auch.".split())]
    assert [c.text for c in parse_podcast_json(json.dumps({"segments": words}))] == ["Das ist gut.", "Und das auch."]
    assert parse_podcast_json("{broken") == [] and parse_podcast_json("[1, 2]") == []


def test_a_level_the_show_names_counts_and_nothing_is_made_up(client) -> None:
    engine = client.app.state.engine
    level(engine, "B1")
    with engine.begin() as conn:
        named = podcasts.subscribe(conn, "de", "https://b1.example/f", fetch=fetch)["collection_id"]
        unknown = podcasts.subscribe(conn, "de", "https://news.example/f", fetch=fetch)["collection_id"]
        mine = podcasts.episodes(conn, named)["items"]
        assert {(i["band"], i["estimated"], i["metadata"]["level_named"]) for i in mine} == {("i_plus_1", True, "B1")}
        # nothing known: no level is shown, only the order of the list uses a guess
        assert {(i["band"], i["coverage"], i["estimated"]) for i in podcasts.episodes(conn, unknown)["items"]} == {(None, None, False)}
    listen = client.get("/api/feed", params={"lang": "de", "shelf": "listen"}).json()["items"]
    by_show = {i["creator"]: i for i in listen}
    assert "level estimated from what the show says it's for" in by_show["Deutsch lernen B1"]["reasons"]
    assert by_show["news"]["band"] is None and by_show["news"]["reasons"][0] == "level not measured yet"


def test_one_measured_episode_estimates_the_older_ones_of_its_show(client) -> None:
    engine = client.app.state.engine
    pages = {**FEEDS, "https://gut.example/f": feed("gut", episodes=2)}
    with engine.begin() as conn:
        show = podcasts.subscribe(conn, "de", "https://gut.example/f", fetch=pages.__getitem__)["collection_id"]
        assert {i["metadata"]["level_from"] for i in podcasts.episodes(conn, show)["items"]} == {"language"}
    pages["https://gut.example/f"] = FEEDS["https://gut.example/f"]  # a third episode, with a transcript
    assert podcasts.refresh(engine, "de", force=True, fetch=pages.__getitem__)["added"] == 1
    with engine.connect() as conn:
        items = podcasts.episodes(conn, show)["items"]
        assert [(i["estimated"], (i["metadata"].get("level_from"))) for i in items] == [(False, None), (True, "show"), (True, "show")]


def test_a_transcript_in_another_language_is_not_measured(client) -> None:
    english = "WEBVTT\n\n" + "\n\n".join(f"00:00:{n:02d}.000 --> 00:00:{n + 1:02d}.000\nThis is what we are going to talk about for the next few minutes." for n in range(10))
    pages = {**FEEDS, "https://gut.example/t.vtt": english}
    with client.app.state.engine.begin() as conn:
        show = podcasts.subscribe(conn, "de", "https://gut.example/f", fetch=pages.__getitem__)["collection_id"]
        assert all(i["transcript_kind"] is None and i["band"] is None for i in podcasts.episodes(conn, show)["items"])


def test_shows_to_try_are_at_your_level_with_an_episode_and_kept(client) -> None:
    engine = client.app.state.engine
    level(engine, "B1")
    directory = Directory("gut", "b1", "c2", "news", "franz", "gone")
    assert client.get("/api/podcasts/suggestions", params={"lang": "de"}).json()["due"]
    state = suggest.find(engine, "de", fetch=fetch, http=directory)
    shows = {s["feed_url"].split("//")[1].split(".")[0]: s for s in state["shows"]}
    assert "franz" not in shows and "gone" not in shows  # another language; a feed that doesn't answer
    assert shows["b1"]["level"] == {"coverage": None, "band": "i_plus_1", "basis": "label", "named": "B1"}
    assert shows["news"]["level"] is None and shows["news"]["episode"]["title"] == "Folge 3"
    assert not state["due"]
    asked = directory.asked
    assert suggest.find(engine, "de", fetch=fetch, http=directory)["shows"] == state["shows"] and directory.asked == asked  # kept, not searched again

    # not for me; followed; heard
    left = client.post("/api/podcasts/dismiss", json={"lang": "de", "feed_url": "https://news.example/f"}).json()["shows"]
    assert "https://news.example/f" not in [s["feed_url"] for s in left]
    item = client.post("/api/podcasts/try", json={"lang": "de", "feed_url": "https://b1.example/f", "guid": "https://Deutsch lernen B1.example/3"}).json()
    assert item["type"] == "podcast_episode" and item["metadata"]["enclosure_url"].endswith("3.mp3")
    assert client.get("/api/podcasts", params={"lang": "de"}).json()["shows"] == []  # trying isn't following
    client.post(f"/api/content/{item['id']}/watched", json={"watched": True})
    now = {s["feed_url"]: s for s in client.get("/api/podcasts/suggestions", params={"lang": "de"}).json()["shows"]}
    assert now["https://b1.example/f"]["episode"]["title"] == "Folge 2"  # the one heard isn't offered again
    again = suggest.find(engine, "de", force=True, fetch=fetch, http=directory)
    assert "https://news.example/f" not in [s["feed_url"] for s in again["shows"]]


def test_a_measured_show_off_your_level_is_left_out(client, monkeypatch) -> None:
    engine = client.app.state.engine
    monkeypatch.setattr(suggest, "text_level", lambda *_: {"coverage": 0.5, "band": "too_hard", "basis": "measured", "named": None})
    assert suggest.find(engine, "de", fetch=fetch, http=Directory("gut", "news"))["shows"][0]["title"] == "news"


def test_no_answer_from_the_directory_is_said(client) -> None:
    with pytest.raises(podcasts.PodcastError):
        suggest.find(client.app.state.engine, "de", fetch=fetch, http=Directory())
    with client.app.state.engine.connect() as conn:
        assert settings_store.get(conn, suggest._found_key("de")) is None
    assert client.post("/api/podcasts/try", json={"lang": "de", "feed_url": "https://x.example/f", "guid": "1"}).status_code == 422
