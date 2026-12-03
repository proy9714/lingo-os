"""fetch_subtitles: check the level of the next videos of your saved playlists by fetching their captions in your
language and analysing them (services/playlists.py chooses which). One job at a time; a playlist saved while it runs
is picked up by it. It shares the network lane with finding new content: every BATCH videos, if another job is waiting
there, it lets that one go first and carries on after it (a new job at the back of the queue)."""

from __future__ import annotations

import time
from typing import Any

from sqlalchemy import text

from app.ingest.youtube import YouTubeError, fetch_captions
from app.jobs.runner import JobContext, enqueue, register
from app.services import content, playlists

PAUSE_SECONDS = 1.0  # be gentle with YouTube
STOP_AFTER_FAILURES = 5  # errors one after another usually mean YouTube is refusing us: stop and report
BATCH = 6  # videos checked before another waiting network job gets its turn


def _others_waiting(ctx: JobContext) -> bool:
    with ctx.engine.connect() as conn:
        return conn.execute(
            text("SELECT 1 FROM jobs WHERE status = 'queued' AND lane = 'net' AND kind != 'fetch_subtitles' LIMIT 1")
        ).first() is not None


@register("fetch_subtitles")
def fetch_subtitles(ctx: JobContext) -> dict[str, Any]:
    lang = ctx.payload.get("lang")
    tried: set[int] = set()
    measured = none = errors = consecutive = 0
    last_error = None
    handed_over = False
    while not ctx.cancelled():
        with ctx.engine.connect() as conn:
            todo = [v for v in playlists.to_measure(conn, lang) if v[0] not in tried]
        if not todo:
            break
        if tried and len(tried) % BATCH == 0 and _others_waiting(ctx):
            with ctx.engine.begin() as conn:  # the rest after the waiting job (this one is about to finish)
                enqueue(conn, "fetch_subtitles", ctx.payload, lane="net", dedupe=False)
            handed_over = True
            break
        item_id, video_id, item_lang, title = todo[0]
        tried.add(item_id)
        ctx.progress(len(tried) / (len(tried) + len(todo)), f"{len(tried)}/{len(tried) + len(todo) - 1} · {title}")
        try:
            captions = fetch_captions(video_id, item_lang)
            if captions is not None:
                # the words are analysed before the write starts, so the database isn't held meanwhile
                content.prepare_analysis(item_lang, [cue.text for cue in captions.cues])
            with ctx.engine.begin() as conn:
                if captions is None:
                    content.set_metadata(conn, item_id, captions="none")
                    none += 1
                else:
                    content.save_transcript(conn, item_id, item_lang, captions.kind, captions.fmt, captions.cues)
                    content.set_metadata(conn, item_id, captions=captions.kind, caption_track=captions.track_lang)
                    content.analyze_item(conn, item_id)
                    measured += 1
            consecutive = 0
        except YouTubeError as exc:
            errors += 1
            consecutive += 1
            last_error = str(exc)
            with ctx.engine.begin() as conn:
                content.set_metadata(conn, item_id, captions="error", caption_error=last_error[:300])
            if consecutive >= STOP_AFTER_FAILURES:
                break
        if PAUSE_SECONDS:
            time.sleep(PAUSE_SECONDS)
    ctx.progress(1.0, "done")
    return {
        "measured": measured, "no_captions": none, "errors": errors,
        "stopped_early": consecutive >= STOP_AFTER_FAILURES, "last_error": last_error, "continues_later": handed_over,
    }
