"""Transcribe a video or audio file with Whisper, then analyse it like any captioned video."""

from __future__ import annotations

import shutil
import threading
from typing import Any

from app.db import settings_store
from app.ingest import whisper
from app.jobs.runner import JobContext, register
from app.services import content


@register("transcribe")
def transcribe(ctx: JobContext) -> dict[str, Any]:
    item_id = int(ctx.payload["item_id"])
    with ctx.engine.connect() as conn:
        item = content.get_item(conn, item_id)
        size = settings_store.get(conn, whisper.SETTING) or "base"
    if size not in whisper.MODELS:
        raise whisper.WhisperError("Transcription is off: choose a model in Settings → Transcription.")
    if not whisper.model_ready(ctx.cfg, size):  # downloaded from Settings (download_model below), never in passing
        raise whisper.WhisperError(whisper.NOT_DOWNLOADED)
    model = whisper.model_dir(ctx.cfg, size)

    def listening(fraction: float) -> None:
        if ctx.cancelled():  # taken back on the device that asked (services/work_requests.py)
            raise whisper.WhisperError("This transcription was cancelled.")
        ctx.progress(0.15 + 0.8 * fraction, "listening")

    work = ctx.cfg.data_dir / "cache" / "audio" / str(item_id)
    try:
        if item["source"] == "youtube" and item["external_id"]:
            ctx.progress(0.05, "fetching the audio")
            audio = whisper.youtube_audio(item["external_id"], work)
        elif item["type"] == "podcast_episode":
            from app.services import podcasts

            ctx.progress(0.05, "fetching the episode")
            with ctx.engine.connect() as conn:
                audio = podcasts.ensure_local_audio(conn, ctx.cfg, item_id)  # kept: offline downloads use it too
        elif item["source"] == "local" and item["local_path"]:
            audio = content.media_path(ctx.cfg, item)  # only a file in the media folder
        else:
            raise whisper.WhisperError("There's no audio to transcribe for this item.")
        ctx.progress(0.15, "listening")
        result = whisper.transcribe(
            model, audio, item["language"], on_progress=listening,
            duration=item["duration_sec"],
        )
    finally:
        shutil.rmtree(work, ignore_errors=True)  # the downloaded audio isn't kept
    if not result.cues:
        raise whisper.WhisperError("No speech was found in this recording.")
    content.prepare_analysis(item["language"], [cue.text for cue in result.cues])  # before the write lock
    with ctx.engine.begin() as conn:
        content.save_transcript(conn, item_id, item["language"], "whisper", "whisper", result.cues)
        content.set_metadata(conn, item_id, captions="whisper", whisper_model=size)
        content.analyze_item(conn, item_id)
        if item["type"] == "podcast_episode" and item.get("collection_id"):
            from app.services import podcasts

            podcasts.estimate_show(conn, item["language"], item["collection_id"])  # the others are estimated from it
    return {"item_id": item_id, "lines": len(result.cues), "model": size}


@register("download_model")
def download_model(ctx: JobContext) -> dict[str, Any]:
    """Settings → Transcription → Download: the speech model, once, with progress from what's on disk so far."""
    size = ctx.payload["model"]
    if size not in whisper.MODELS:
        raise whisper.WhisperError(f"unknown Whisper model '{size}'")
    expected = whisper.MODELS[size]["size_mb"] * 1024 * 1024
    finished = threading.Event()

    def watch() -> None:  # snapshot_download reports nothing we can use, so measure the folder
        while not finished.wait(1.0):
            ctx.progress(min(0.99, whisper.downloaded_bytes(ctx.cfg, size) / expected), "downloading")

    watcher = threading.Thread(target=watch, name="whisper-download-progress", daemon=True)
    ctx.progress(0.0, "downloading")
    watcher.start()
    try:
        whisper.ensure_model(ctx.cfg, size)
    finally:
        finished.set()
        watcher.join()
    return {"model": size}
