from __future__ import annotations

from app.ingest.subtitles import Cue
from app.services import content
from app.services.shadowing import word_diff


def _video_with_line(client) -> tuple[int, int]:
    with client.app.state.engine.begin() as conn:
        item_id = content.upsert_youtube(conn, "de", "abcdefghijk", title="Test", channel="Kanal", duration=60)
        content.save_transcript(
            conn, item_id, "de", "manual", "vtt",
            [Cue(1000, 3500, "Ich rufe dich morgen an."), Cue(4000, 6000, "Bis dann!")],
        )
        cue_id = content.cues_of(conn, item_id)[0]["id"]
    return item_id, cue_id


def test_word_diff_marks_missed_words() -> None:
    diff = word_diff("de", "Ich rufe dich morgen an.", "ich rufe morgen an")
    assert [(d["text"], d["ok"]) for d in diff] == [("Ich", True), ("rufe", True), ("dich", False), ("morgen", True), ("an.", True)]
    ja = word_diff("ja", "公園に行く。", "公園行く")
    assert [d["ok"] for d in ja] == [True, True, False, True, True, True]  # the full stop is never "missed"


def test_clip_from_a_transcript_line_then_attempts(client) -> None:
    item_id, cue_id = _video_with_line(client)
    clip = client.post("/api/shadow/clips", json={"lang": "de", "text": "Ich rufe dich morgen an.", "content_item_id": item_id, "cue_id": cue_id}).json()
    assert (clip["start_ms"], clip["end_ms"], clip["reference_kind"], clip["external_id"]) == (1000, 3500, "media", "abcdefghijk")
    again = client.post("/api/shadow/clips", json={"lang": "de", "text": "x", "content_item_id": item_id, "cue_id": cue_id}).json()
    assert again["id"] == clip["id"]  # one clip per line

    attempt = client.post(
        f"/api/shadow/clips/{clip['id']}/attempts",
        data={"duration_ms": "2400", "heard": "ich rufe morgen an"},
        files={"audio": ("a.webm", b"\x1a\x45\xdf\xa3fake", "audio/webm;codecs=opus")},
    ).json()
    assert attempt["similarity"] == 0.8 and [d["ok"] for d in attempt["diff"]].count(False) == 1
    audio = client.get(f"/api/shadow/attempts/{attempt['id']}/audio")
    assert audio.status_code == 200 and audio.content.startswith(b"\x1a\x45")

    listed = client.get("/api/shadow/clips", params={"lang": "de"}).json()
    assert listed[0]["practice_count"] == 1 and listed[0]["best"] == 0.8
    assert client.patch(f"/api/shadow/clips/{clip['id']}", json={"favorite": True}).json()["favorite"] is True
    assert client.delete(f"/api/shadow/clips/{clip['id']}").json() == {"deleted": True}
    assert client.get(f"/api/shadow/attempts/{attempt['id']}/audio").status_code == 404


def test_tts_clip_and_bad_audio(client) -> None:
    clip = client.post("/api/shadow/clips", json={"lang": "es", "text": "  Me llamo   Ana.  "}).json()
    assert clip["reference_kind"] == "tts" and clip["text"] == "Me llamo Ana."
    bad = client.post(f"/api/shadow/clips/{clip['id']}/attempts", files={"audio": ("a.txt", b"x", "text/plain")})
    assert bad.status_code == 422


def test_videos_with_a_transcript_can_be_picked_and_shadowed_line_by_line(client) -> None:
    item_id, cue_id = _video_with_line(client)
    with client.app.state.engine.begin() as conn:
        bare = content.upsert_youtube(conn, "de", "zyxwvutsrqp", title="Ohne Text", channel="Kanal", duration=60)
    found = client.get("/api/shadow/sources", params={"lang": "de"}).json()
    ids = [s["id"] for s in found]
    assert item_id in ids and bare not in ids  # nothing to shadow without a transcript
    mine = next(s for s in found if s["id"] == item_id)
    assert mine["lines"] == 2 and mine["shadowed"] == 0
    assert client.get("/api/shadow/sources", params={"lang": "de", "q": "nothing like it"}).json() == []

    clip = client.post("/api/shadow/clips", json={"lang": "de", "text": "Ich rufe dich morgen an.", "content_item_id": item_id, "cue_id": cue_id}).json()
    client.post(
        f"/api/shadow/clips/{clip['id']}/attempts",
        data={"duration_ms": "2400", "heard": "ich rufe dich morgen an"},
        files={"audio": ("a.webm", b"\x1a\x45\xdf\xa3fake", "audio/webm")},
    )
    progress = client.get(f"/api/shadow/items/{item_id}").json()
    assert progress == [{"cue_id": cue_id, "clip_id": clip["id"], "attempts": 1, "best": 1.0, "start_ms": clip["start_ms"]}]
    # a phone's copy numbers the lines its own way, so it names one by its time: the same line, not a second clip
    timed = {"lang": "de", "text": "Ich rufe dich morgen an.", "content_item_id": item_id, "start_ms": clip["start_ms"], "end_ms": clip["end_ms"]}
    assert client.post("/api/shadow/clips", json=timed).json()["id"] == clip["id"]
    first = client.get("/api/shadow/sources", params={"lang": "de"}).json()[0]
    assert first["id"] == item_id and first["shadowed"] == 1  # what you've been shadowing comes first
