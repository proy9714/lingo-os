"""Transcription with Whisper: off until chosen, then a job that makes and analyses a transcript."""

from __future__ import annotations

from sqlalchemy import text

from app.ingest import whisper
from app.ingest.subtitles import Cue
from app.jobs.runner import JobContext
from app.jobs.transcribe import transcribe


def _video(client) -> int:
    with client.app.state.engine.begin() as conn:
        return conn.execute(
            text("INSERT INTO content_items (language_code, type, title, origin, source, external_id, status, duration_sec) "
                 "VALUES ('de', 'youtube', 'Ohne Untertitel', 'user_added', 'youtube', 'nocaptions1', 'library', 90)")
        ).lastrowid


def _downloaded(client, size: str = "base") -> None:
    folder = whisper.model_dir(client.app.state.cfg, size)
    folder.mkdir(parents=True, exist_ok=True)
    (folder / "model.bin").write_bytes(b"x")


def test_transcription_is_off_until_a_model_is_chosen(client) -> None:
    item = _video(client)
    assert client.get("/api/whisper").json()["model"] is None
    assert client.post(f"/api/content/{item}/transcribe").status_code == 409
    body = client.put("/api/whisper", json={"model": "base"}).json()
    assert body["model"] == "base" and {m["id"] for m in body["models"]} == {"base", "small"}
    assert client.put("/api/whisper", json={"model": "huge"}).status_code == 422
    _downloaded(client)
    first = client.post(f"/api/content/{item}/transcribe").json()["job_id"]
    assert client.post(f"/api/content/{item}/transcribe").json()["job_id"] == first  # not twice


def test_the_job_saves_and_analyses_the_transcript(client, monkeypatch, tmp_path) -> None:
    item = _video(client)
    client.put("/api/whisper", json={"model": "base"})
    audio = tmp_path / "a.m4a"
    audio.write_bytes(b"x")
    _downloaded(client)
    monkeypatch.setattr(whisper, "youtube_audio", lambda vid, folder: audio)
    monkeypatch.setattr(
        whisper, "transcribe",
        lambda model, path, lang, on_progress=None, duration=None: whisper.Transcription(
            [Cue(0, 2500, "Heute kochen wir zusammen."), Cue(2600, 5000, "Das Essen ist sehr lecker.")], "de", 0.99),
    )
    ctx = JobContext(client.app.state.engine, client.app.state.cfg, None, {"item_id": item})
    assert transcribe(ctx) == {"item_id": item, "lines": 2, "model": "base"}
    body = client.get(f"/api/content/{item}/transcript").json()
    assert [c["text"] for c in body["cues"]] == ["Heute kochen wir zusammen.", "Das Essen ist sehr lecker."]
    assert client.get(f"/api/content/{item}").json()["transcript_kind"] == "whisper"


# Issue #9: a video YouTube won't serve. yt-dlp's message as it arrives, terminal colours and all.
UNAVAILABLE = "\x1b[0;31mERROR:\x1b[0m [youtube] Q5AWnEJLGg4: This video is not available\nTraceback (most recent call last):"


def test_youtube_errors_are_one_plain_line() -> None:
    from app.ingest.youtube import short_error

    assert short_error(RuntimeError(UNAVAILABLE)) == (
        "this video isn't available (it may be private, removed, or blocked in your country)"
    )
    assert short_error(RuntimeError("ERROR: [youtube] abcdefghijk: Sign in to confirm your age")) == "Sign in to confirm your age"
    assert short_error(RuntimeError("")) == "RuntimeError"


def test_an_unavailable_video_fails_at_once_with_a_plain_message(client, monkeypatch) -> None:
    from app.jobs.runner import Runner, enqueue, get_job

    item = _video(client)
    client.put("/api/whisper", json={"model": "base"})

    class Refusing:
        def __init__(self, options) -> None: ...
        def __enter__(self): return self
        def __exit__(self, *exc) -> None: ...
        def extract_info(self, url, download):
            raise RuntimeError(UNAVAILABLE)

    import yt_dlp

    monkeypatch.setattr(yt_dlp, "YoutubeDL", Refusing)
    _downloaded(client)
    engine = client.app.state.engine
    with engine.begin() as conn:
        job_id = enqueue(conn, "transcribe", {"item_id": item}, lane="gpu", dedupe=False)
    Runner(engine, client.app.state.cfg, lane="gpu")._run(job_id, "transcribe", {"item_id": item})
    with engine.connect() as conn:
        job = get_job(conn, job_id)
    assert job["status"] == "failed"
    assert job["error"] == ("the audio couldn't be fetched: this video isn't available "
                            "(it may be private, removed, or blocked in your country)")  # no traceback, no colour codes


# Issue #9, again: the video played, but yt-dlp couldn't solve the JavaScript challenge in YouTube's new player, so
# every format was dropped and yt-dlp reported "This video is not available". These are the warnings it logged first.
SOLVER_FAILED = [
    '[youtube] [jsc] Error solving n challenge request using "node" provider: TypeError: a.addOnDisposeCallback is not a function',
    "[youtube] Q5AWnEJLGg4: n challenge solving failed: Some formats may be missing.",
    "[youtube] Q5AWnEJLGg4: Some web client https formats have been skipped as they are missing a URL.",
]


def _fake_ydl(info=None, warnings=(), error=None):
    class FakeYDL:
        def __init__(self, options) -> None:
            self.log = options["logger"]
            self.ignore = options.get("ignore_no_formats_error", False)
        def __enter__(self): return self
        def __exit__(self, *exc) -> None: ...
        def extract_info(self, url, download):
            for w in warnings:
                self.log.warning(w)
            if error and not self.ignore:
                raise RuntimeError(error)
            return info
        def prepare_filename(self, info): return "nowhere.m4a"
    return FakeYDL


def test_a_player_yt_dlp_cant_read_is_not_blamed_on_the_video(tmp_path, monkeypatch) -> None:
    import yt_dlp

    from app.ingest import whisper
    from app.ingest.youtube import OUTDATED, short_error

    assert short_error(RuntimeError(UNAVAILABLE), SOLVER_FAILED) == OUTDATED
    assert "fine" in OUTDATED and "npm run setup" in OUTDATED
    monkeypatch.setattr(yt_dlp, "YoutubeDL", _fake_ydl(warnings=SOLVER_FAILED, error=UNAVAILABLE))
    try:
        whisper.youtube_audio("Q5AWnEJLGg4", tmp_path)
    except whisper.WhisperError as exc:
        assert str(exc) == f"the audio couldn't be fetched: {OUTDATED}"
    else:
        raise AssertionError("expected the audio to fail")


def test_captions_come_through_when_the_formats_dont(monkeypatch) -> None:
    import yt_dlp

    from app.ingest import youtube

    info = {"title": "Phineas și Ferb", "language": "ro", "formats": [],
            "automatic_captions": {"ro-orig": [{"ext": "json3", "url": "https://example.invalid/captions"}]}}
    monkeypatch.setattr(yt_dlp, "YoutubeDL", _fake_ydl(info=info, warnings=SOLVER_FAILED, error=UNAVAILABLE))
    got = youtube.fetch_info("Q5AWnEJLGg4")  # formats aren't needed for the title or the captions
    assert got.title == "Phineas și Ferb"
    assert youtube.choose_track(got.raw, "ro")[:2] == ("auto_caption", "ro-orig")


def test_a_video_with_nothing_at_all_still_says_why(monkeypatch) -> None:
    import yt_dlp

    from app.ingest import youtube

    removed = ["[youtube] This video is unavailable", "No video formats found!", "Requested format is not available"]
    monkeypatch.setattr(yt_dlp, "YoutubeDL", _fake_ydl(info={"formats": []}, warnings=removed))
    try:
        youtube.fetch_info("aaaaaaaaaaa")
    except youtube.YouTubeError as exc:
        assert str(exc) == "this video isn't available (it may be private, removed, or blocked in your country)"
    else:
        raise AssertionError("expected an error")
    monkeypatch.setattr(yt_dlp, "YoutubeDL", _fake_ydl(info={"formats": []}, warnings=SOLVER_FAILED + removed[1:]))
    try:
        youtube.fetch_info("Q5AWnEJLGg4")
    except youtube.YouTubeError as exc:
        assert str(exc) == youtube.OUTDATED
    else:
        raise AssertionError("expected an error")


def test_the_transcription_you_ask_for_goes_ahead_of_background_episodes(client) -> None:
    from app.jobs.runner import Runner, enqueue

    engine = client.app.state.engine
    client.put("/api/whisper", json={"model": "base"})
    _downloaded(client)
    with engine.begin() as conn:
        background = [enqueue(conn, "transcribe", {"item_id": 900 + i}, lane="gpu", dedupe=False) for i in range(2)]
    asked = client.post(f"/api/content/{_video(client)}/transcribe").json()["job_id"]
    runner = Runner(engine, client.app.state.cfg, lane="gpu")
    assert runner._claim()[0] == asked
    assert runner._claim()[0] == background[0]


def test_asking_for_a_queued_background_transcription_moves_it_up(client) -> None:
    from app.jobs.runner import Runner, enqueue

    engine = client.app.state.engine
    client.put("/api/whisper", json={"model": "base"})
    _downloaded(client)
    item = _video(client)
    with engine.begin() as conn:
        other = enqueue(conn, "transcribe", {"item_id": 901}, lane="gpu", dedupe=False)
        mine = enqueue(conn, "transcribe", {"item_id": item}, lane="gpu", dedupe=False)
    assert client.post(f"/api/content/{item}/transcribe").json()["job_id"] == mine
    assert Runner(engine, client.app.state.cfg, lane="gpu")._claim()[0] == mine
    assert other


def test_no_transcription_until_the_model_is_downloaded_in_settings(client) -> None:
    item = _video(client)
    client.put("/api/whisper", json={"model": "base"})
    answer = client.post(f"/api/content/{item}/transcribe")
    assert answer.status_code == 409 and "isn't downloaded" in answer.json()["detail"]
    # a job queued anyway (a podcast episode, say) says so too, instead of downloading in passing
    ctx = JobContext(client.app.state.engine, client.app.state.cfg, None, {"item_id": item})
    try:
        transcribe(ctx)
        raise AssertionError("transcribed without a model")
    except whisper.WhisperError as exc:
        assert str(exc) == whisper.NOT_DOWNLOADED


def test_downloading_the_model_from_settings(client, monkeypatch) -> None:
    from app.jobs.runner import Runner
    from app.jobs.transcribe import download_model

    engine, cfg = client.app.state.engine, client.app.state.cfg
    body = client.post("/api/whisper/download", json={"model": "small"}).json()
    assert body["model"] == "small"  # downloading a model chooses it
    assert body["download"]["model"] == "small" and body["download"]["status"] == "queued"
    again = client.post("/api/whisper/download", json={"model": "small"}).json()
    assert again["download"]["job_id"] == body["download"]["job_id"]  # not twice
    job_id, kind, payload = Runner(engine, cfg, lane="net")._claim()
    assert (job_id, kind) == (body["download"]["job_id"], "download_model")

    def fake_download(cfg_, size):
        _downloaded(client, size)
        return whisper.model_dir(cfg_, size)

    monkeypatch.setattr(whisper, "ensure_model", fake_download)
    assert download_model(JobContext(engine, cfg, job_id, payload)) == {"model": "small"}
    assert {m["id"]: m["downloaded"] for m in client.get("/api/whisper").json()["models"]} == {"base": False, "small": True}
