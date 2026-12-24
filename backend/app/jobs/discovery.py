"""Background jobs for Phase 8: content discovery and the weekly review."""

from __future__ import annotations

import logging
from typing import Any

from app.jobs.runner import JobContext, register
from app.services.discover import update_content
from app.timeutil import utc_now

log = logging.getLogger(__name__)


@register("update_content")
def update_content_job(ctx: JobContext) -> dict[str, Any]:
    ctx.progress(0.02, "looking for new content")
    result = update_content(
        ctx.engine, ctx.cfg, ctx.payload.get("lang"), per_run=ctx.payload.get("per_run"),
        progress=lambda fraction, message: ctx.progress(fraction, message),
        videos=bool(ctx.payload.get("videos", True)), articles=bool(ctx.payload.get("articles", True)),
    )
    if ctx.payload.get("podcasts", True):
        result["podcasts"] = _podcasts(ctx)
    return result


def _podcasts(ctx: JobContext) -> dict[str, Any]:
    """New episodes of the shows you follow; and Whisper transcribes a few a day that have no transcript yet (when
    transcription is on in Settings), so their level gets measured: the ones highest on your own Listen list first."""
    from app.db import settings_store
    from app.ingest import whisper
    from app.jobs.runner import enqueue
    from app.services import podcasts, recommend

    langs = [ctx.payload["lang"]] if ctx.payload.get("lang") else ctx.cfg.language_codes
    out: dict[str, Any] = {"added": 0, "transcribing": 0}
    for lang in langs:
        ctx.progress(0.95, "checking your podcasts")
        added = podcasts.refresh(ctx.engine, lang)["added"]
        added += _new_shows(ctx, lang)
        with ctx.engine.connect() as conn:
            size = settings_store.get(conn, whisper.SETTING) or ""
            limit = int(settings_store.get(conn, "podcasts.auto_transcribe", 2) or 0)
        out["added"] += added
        if added:
            recommend.mark_stale()
        if size not in whisper.MODELS or not whisper.model_ready(ctx.cfg, size) or limit <= 0:
            continue  # never a download in the background
        try:  # your Listen list, worked out outside the write so the app stays responsive meanwhile
            with ctx.engine.connect() as conn:
                order = [item["id"] for item in recommend.ranked(conn, lang, "listen")]
        except Exception:  # noqa: BLE001 - the fit order is a fine fallback
            order = None
        with ctx.engine.begin() as conn:
            for item_id in podcasts.to_transcribe(conn, lang, limit=limit, order=order):
                enqueue(conn, "transcribe", {"item_id": item_id}, lane="gpu", dedupe=False)
                out["transcribing"] += 1
    return out


def _new_shows(ctx: JobContext, lang: str) -> int:
    """Recent episodes of shows you don't follow, once a day. Not reaching a directory never fails the rest."""
    from app.services import podcast_finder, taste
    from app.services.discover import load_sources

    spec = load_sources(ctx.cfg)["languages"].get(lang) or {}
    topics = spec.get("native_topics") or []
    try:
        with ctx.engine.connect() as conn:
            if not podcast_finder.due(conn, lang):
                return 0
            formats = taste.profile(conn, lang).formats
        day = utc_now().toordinal()
        picks = [topics[(day * 3 + n * 5) % len(topics)] for n in range(min(3, len(topics)))]
        ctx.progress(0.97, "looking for new podcasts")
        return podcast_finder.explore(ctx.engine, lang, picks, formats=formats)["added"]
    except Exception:  # noqa: BLE001 - an extra: your own shows were checked already
        log.warning("looking for new podcasts didn't work", exc_info=True)
        return 0


@register("verify_candidates")
def verify_candidates_job(ctx: JobContext) -> dict[str, Any]:
    from app.services import catalog, recommend
    from app.services.discover import Fetchers, load_sources

    lang = ctx.payload["lang"]
    keep = load_sources(ctx.cfg)["defaults"]["keep_bands"]
    ctx.progress(0.02, "checking the best estimated videos")
    result = catalog.verify(
        ctx.engine, lang, Fetchers(), keep, limit=int(ctx.payload.get("limit", 12)),
        say=lambda fraction, message: ctx.progress(fraction, message),
    )
    recommend.mark_stale()
    return result


@register("evolve_profile")
def evolve_profile_job(ctx: JobContext) -> dict[str, Any]:
    from app.ai.config import load_ai_config
    from app.ai.gateway import Gateway
    from app.services.evolve import evolve

    ctx.progress(0.05, "measuring the week")
    gateway = Gateway(load_ai_config(ctx.cfg.root), ctx.engine)
    return evolve(ctx.engine, ctx.cfg, gateway, days=int(ctx.payload.get("days", 7)), use_llm=not ctx.payload.get("no_llm"))
