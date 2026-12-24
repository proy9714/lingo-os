"""Playlists: found by search next to videos, opened in order, saved whole to Watch later or Favourites, taken off again."""

from __future__ import annotations

import pytest
from sqlalchemy import text

from app.ingest import youtube
from app.ingest.subtitles import Cue
from app.jobs import playlists as measure_job
from app.jobs.runner import JobContext
from app.services import playlists

PID = "PLtest0000000000000000000000000001"


def listing(n: int) -> youtube.Listing:
    return youtube.Listing(video_id=f"pl{n:09d}", title=f"Folge {n}", channel="Kanal", duration=300 + n)


@pytest.fixture
def remote(monkeypatch):
    """YouTube's side of a playlist, without the network: `videos` is the playlist as YouTube has it now."""
    state = {"videos": [listing(n) for n in range(1, 8)], "calls": 0}

    def fake(playlist_id, limit=50, start=1, lang=None):  # noqa: ANN001, ANN202, ARG001
        state["calls"] += 1
        videos = list(enumerate(state["videos"], start=1))[start - 1 : start - 1 + limit]
        head = youtube.Playlist(playlist_id, "Deutsch lernen", "Kanal", "https://www.youtube.com/@kanal", "pl000000001",
                                count=len(state["videos"]))
        return head, videos

    monkeypatch.setattr(youtube, "playlist", fake)
    playlists._CACHE.clear()
    return state


def test_playlist_ids_are_read_from_links_and_mixes_are_refused() -> None:
    assert youtube.parse_playlist_id(f"https://www.youtube.com/playlist?list={PID}") == PID
    assert youtube.parse_playlist_id(f"https://youtu.be/abcdefghijk?list={PID}&t=4") == PID
    assert youtube.parse_playlist_id(PID) == PID
    assert youtube.parse_playlist_id("https://www.youtube.com/watch?v=abcdefghijk&list=RDabcdefghijk") is None  # a mix
    assert youtube.parse_playlist_id("deutsch lernen") is None


def test_an_unsaved_playlist_is_listed_from_youtube_in_order(client, remote) -> None:
    body = client.get(f"/api/playlists/{PID}", params={"lang": "de", "limit": 5}).json()
    assert body["title"] == "Deutsch lernen" and body["count"] == 7 and body["saved"] is False
    assert [e["index"] for e in body["entries"]] == [1, 2, 3, 4, 5] and body["more"] is True
    rest = client.get(f"/api/playlists/{PID}", params={"lang": "de", "offset": 5, "limit": 5}).json()
    assert [e["title"] for e in rest["entries"]] == ["Folge 6", "Folge 7"] and rest["more"] is False
    after = client.get(f"/api/playlists/{PID}", params={"lang": "de", "after": 6, "limit": 3}).json()
    assert [e["index"] for e in after["entries"]] == [7]


def test_saving_a_playlist_puts_it_on_watch_later_once(client, remote) -> None:
    saved = client.post(f"/api/playlists/{PID}/save", json={"lang": "de"})
    assert saved.status_code == 200, saved.text
    body = saved.json()
    assert body["saved"] is True and body["added"] == 7 and body["lists"] == ["later"]
    assert [e["index"] for e in body["entries"]] == list(range(1, 8))
    assert all(e["item"] for e in body["entries"])  # every video is in the app, so the playlist opens offline

    # Watch later lists the playlist once, not its seven videos one by one
    later = client.get("/api/playlists", params={"lang": "de"}).json()["playlists"]
    assert [p["playlist_id"] for p in later] == [PID]
    assert later[0]["summary"]["videos"] == 7 and later[0]["summary"]["watched"] == 0
    assert later[0]["summary"]["next"]["index"] == 1
    singles = client.get("/api/content", params={"lang": "de", "shelf": "watch", "state": "later"}).json()
    assert singles["total"] == 0

    # a saved playlist is read from the app: YouTube isn't asked again
    calls = remote["calls"]
    again = client.get(f"/api/playlists/{PID}", params={"lang": "de", "limit": 3}).json()
    assert remote["calls"] == calls and [e["index"] for e in again["entries"]] == [1, 2, 3] and again["more"] is True

    # the player's "next in this playlist"
    after = client.get(f"/api/playlists/{PID}", params={"lang": "de", "after": 3, "limit": 2}).json()
    assert [e["index"] for e in after["entries"]] == [4, 5]

    with client.app.state.engine.connect() as conn:
        job = conn.execute(text("SELECT kind, lane FROM jobs WHERE kind = 'fetch_subtitles'")).first()
    assert job == ("fetch_subtitles", "net")  # the next videos' levels are checked in the background


def test_watching_moves_the_next_video_on(client, remote) -> None:
    client.post(f"/api/playlists/{PID}/save", json={"lang": "de"})
    first = client.get(f"/api/playlists/{PID}", params={"lang": "de"}).json()["entries"][0]["item"]["id"]
    assert client.post(f"/api/content/{first}/watched", json={"watched": True}).status_code == 200
    summary = client.get("/api/playlists", params={"lang": "de"}).json()["playlists"][0]["summary"]
    assert summary["watched"] == 1 and summary["next"]["index"] == 2


def test_saving_again_follows_the_playlist_on_youtube(client, remote) -> None:
    client.post(f"/api/playlists/{PID}/save", json={"lang": "de"})
    remote["videos"] = [listing(n) for n in (1, 2, 3, 9)]  # 4–7 taken out, 9 added on YouTube
    playlists._CACHE.clear()
    body = client.post(f"/api/playlists/{PID}/save", json={"lang": "de"}).json()
    assert [e["title"] for e in body["entries"]] == ["Folge 1", "Folge 2", "Folge 3", "Folge 9"]
    assert body["added"] == 1


def test_taking_a_playlist_off_keeps_what_you_touched(client, remote) -> None:
    body = client.post(f"/api/playlists/{PID}/save", json={"lang": "de"}).json()
    opened, single = body["entries"][0]["item"]["id"], body["entries"][1]["item"]["id"]
    untouched = body["entries"][2]["item"]["id"]
    client.get(f"/api/content/{opened}")  # opening it is noted
    client.post(f"/api/content/{single}/later", json={"later": True})
    off = client.post(f"/api/playlists/{PID}/save", json={"lang": "de", "saved": False}).json()
    assert off == {"playlist_id": PID, "saved": False, "lists": [], "videos": 7}
    assert client.get("/api/playlists", params={"lang": "de"}).json()["playlists"] == []
    with client.app.state.engine.connect() as conn:
        status = dict(conn.execute(text(f"SELECT id, status FROM content_items WHERE id IN ({opened}, {single}, {untouched})")).all())
        left = conn.execute(text("SELECT COUNT(*) FROM collections WHERE kind = 'youtube_playlist'")).scalar()
    assert status == {opened: "library", single: "library", untouched: "candidate"} and left == 0
    singles = client.get("/api/content", params={"lang": "de", "shelf": "watch", "state": "later"}).json()
    assert [i["id"] for i in singles["items"]] == [single]


def test_a_playlist_can_be_a_favourite_as_well_as_on_watch_later(client, remote) -> None:
    fav = client.post(f"/api/playlists/{PID}/save", json={"lang": "de", "list": "favourites"}).json()
    assert fav["saved"] is True and fav["lists"] == ["favourites"] and fav["added"] == 7
    listed = lambda name: [p["playlist_id"] for p in client.get("/api/playlists", params={"lang": "de", "list": name}).json()["playlists"]]  # noqa: E731
    assert listed("favourites") == [PID] and listed("later") == []
    assert client.get("/api/playlists", params={"lang": "de"}).json()["playlists"][0]["lists"] == ["favourites"]

    both = client.post(f"/api/playlists/{PID}/save", json={"lang": "de", "list": "later"}).json()
    assert both["lists"] == ["later", "favourites"] and both["added"] == 0
    assert listed("favourites") == [PID] and listed("later") == [PID]
    assert client.get(f"/api/playlists/{PID}", params={"lang": "de"}).json()["lists"] == ["later", "favourites"]

    # off Watch later, still a favourite: its videos stay as they are, read from the app
    off = client.post(f"/api/playlists/{PID}/save", json={"lang": "de", "saved": False, "list": "later"}).json()
    assert off == {"playlist_id": PID, "saved": True, "lists": ["favourites"], "videos": 7}
    assert listed("later") == [] and listed("favourites") == [PID]
    calls = remote["calls"]
    page = client.get(f"/api/playlists/{PID}", params={"lang": "de"}).json()
    assert remote["calls"] == calls and page["saved"] is True and len(page["entries"]) == 7

    # off its last list: gone, as before
    gone = client.post(f"/api/playlists/{PID}/save", json={"lang": "de", "saved": False, "list": "favourites"}).json()
    assert gone == {"playlist_id": PID, "saved": False, "lists": [], "videos": 7}
    assert client.get("/api/playlists", params={"lang": "de"}).json()["playlists"] == []
    assert client.get("/api/playlists", params={"lang": "de", "list": "watch"}).status_code == 422
    assert client.post(f"/api/playlists/{PID}/save", json={"lang": "de", "list": "watch"}).status_code == 422


def test_a_playlist_saved_before_favourites_is_on_watch_later(client, remote) -> None:
    client.post(f"/api/playlists/{PID}/save", json={"lang": "de"})
    with client.app.state.engine.begin() as conn:  # as saved by the earlier version: no `lists`
        conn.execute(text("UPDATE collections SET metadata_json = json_remove(metadata_json, '$.lists') WHERE kind = 'youtube_playlist'"))
    assert [p["lists"] for p in client.get("/api/playlists", params={"lang": "de", "list": "later"}).json()["playlists"]] == [["later"]]
    fav = client.post(f"/api/playlists/{PID}/save", json={"lang": "de", "list": "favourites"}).json()
    assert fav["lists"] == ["later", "favourites"]


def test_the_next_videos_levels_are_checked_in_the_background(client, cfg, remote, monkeypatch) -> None:
    client.post(f"/api/playlists/{PID}/save", json={"lang": "de"})
    monkeypatch.setattr(measure_job, "PAUSE_SECONDS", 0)
    asked: list[str] = []

    def captions(video_id, lang, info=None, strict=False):  # noqa: ANN001, ANN202, ARG001
        asked.append(video_id)
        if video_id == "pl000000002":
            return None  # no captions in the language
        cues = [Cue(0, 2000, "Ich gehe heute mit meinem Hund in den Park."), Cue(2000, 4000, "Das Wetter ist schön.")]
        return youtube.Captions(kind="manual", track_lang="de", fmt="vtt", cues=cues)

    monkeypatch.setattr(measure_job, "fetch_captions", captions)
    engine = client.app.state.engine
    result = measure_job.fetch_subtitles(JobContext(engine=engine, cfg=cfg, job_id=None, payload={"lang": "de"}))
    assert result["measured"] == 6 and result["no_captions"] == 1 and result["errors"] == 0
    assert asked == [f"pl{n:09d}" for n in range(1, 8)]  # in the playlist's order
    summary = client.get("/api/playlists", params={"lang": "de"}).json()["playlists"][0]["summary"]
    assert summary["measured"] == 6 and summary["coverage"] is not None
    with engine.connect() as conn:
        assert playlists.to_measure(conn, "de") == []  # nothing is asked twice


def test_the_level_check_lets_finding_new_content_go_first(client, cfg, remote, monkeypatch) -> None:
    client.post(f"/api/playlists/{PID}/save", json={"lang": "de"})
    monkeypatch.setattr(measure_job, "PAUSE_SECONDS", 0)
    monkeypatch.setattr(measure_job, "BATCH", 3)
    monkeypatch.setattr(measure_job, "fetch_captions", lambda *a, **k: None)  # quick: no captions anywhere
    engine = client.app.state.engine
    with engine.begin() as conn:  # the job saving queued is the one running now; then finding new content waits
        conn.execute(text("UPDATE jobs SET status = 'running' WHERE kind = 'fetch_subtitles'"))
        conn.execute(text("INSERT INTO jobs (kind, lane, status) VALUES ('update_content', 'net', 'queued')"))
    result = measure_job.fetch_subtitles(JobContext(engine=engine, cfg=cfg, job_id=None, payload={"lang": "de"}))
    assert result["no_captions"] == 3 and result["continues_later"] is True
    with engine.connect() as conn:
        queued = conn.execute(text("SELECT kind FROM jobs WHERE status = 'queued' ORDER BY id")).scalars().all()
    assert queued == ["update_content", "fetch_subtitles"]  # the rest comes after it


def test_search_finds_playlists_next_to_videos(client, cfg, monkeypatch) -> None:
    from app.services import search

    with client.app.state.engine.begin() as conn:  # already a favourite: search says so
        playlists.save(conn, "de", PID, (youtube.Playlist(PID, "Deutsch lernen", "Kanal", None, "pl000000001", count=1), [(1, listing(1))]),
                       "favourites")
    monkeypatch.setitem(search.FETCH, "library", lambda *a: [])
    monkeypatch.setitem(search.FETCH, "youtube", lambda *a: [])
    monkeypatch.setattr(youtube, "search_playlists", lambda q, limit, lang=None, start=1: [
        youtube.Playlist(PID, "Deutsch lernen", "Kanal", None, "pl000000001")
    ] if start == 1 else [])
    try:
        started = search.start(client.app.state.engine, cfg, "de", "video", "deutsch lernen")
        import time

        end = time.monotonic() + 5
        while (state := search.snapshot(client.app.state.engine, started["id"]))["running"] and time.monotonic() < end:
            time.sleep(0.02)
        assert [(r["key"], r["state"], r["saved"], r["lists"]) for r in state["results"]] == [(f"pl:{PID}", "playlist", True, ["favourites"])]
        assert state["pending"] == 0  # a playlist isn't measured: its videos are, once it's saved
    finally:
        with search._LOCK:
            search._SEARCHES.clear()
            search._RECENT.clear()


def test_a_pasted_link_opens_its_playlist_or_its_channels_videos(client, remote, monkeypatch) -> None:
    monkeypatch.setattr(youtube, "_flat_info", lambda url, start, end: {"channel_id": "UCabcdefghijklmnopqrstuv"} if "/@kanal/" in url else {})
    opened = lambda link: client.post("/api/playlists/open", json={"lang": "de", "link": link})  # noqa: E731
    assert opened(f"https://www.youtube.com/playlist?list={PID}").json() == {"playlist_id": PID}
    for link in ("https://www.youtube.com/@kanal/videos", "@kanal", "https://m.youtube.com/channel/UCabcdefghijklmnopqrstuv"):
        assert opened(link).json() == {"playlist_id": "UULFabcdefghijklmnopqrstuv"}, link
    assert opened("https://www.youtube.com/@niemand").status_code == 422
    assert opened("https://example.com/video").status_code == 422
    remote["videos"] = []  # nothing but Shorts: the list with them
    assert opened("@kanal").json() == {"playlist_id": "UUabcdefghijklmnopqrstuv"}
