"""FastAPI app factory. Run with: uvicorn app.main:create_app --factory"""

from __future__ import annotations

import logging
import threading
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from starlette.middleware.gzip import GZipMiddleware
from sqlalchemy import Engine

from app import __version__
from app.ai.config import load_ai_config
from app.ai.gateway import Gateway
from app.api import activity, ai, automation, content, data, devices, imports, level, manga, nlp, settings, shadowing, stats, system, tts, tutor, vocab
from app.api import offline_media, podcasts as podcasts_api
from app.api import playlists as playlists_api
from app.api import languages as languages_api
from app.api import search as search_api
from app.api import work_requests as work_requests_api
from app.jobs import languages as _language_jobs  # noqa: F401 - registers install_language
from app.jobs.runner import start_runners
from app.config import AppConfig, load_config
from app.db import migrate
from app.db.engine import make_engine
from app.db import settings_store
from app.db.seed import seed
from app.etag import ETagMiddleware
from app.origin import OwnPagesOnly
from app.sync.hub import SYNC_PORT
from app.sync.listener import Listener
from app.engine.profile import sync_baselines
from app.services import pacing


def bootstrap(cfg: AppConfig, *, refresh_profiles: bool = True) -> Engine:
    """Create the data folder, apply migrations to both databases and seed defaults. `refresh_profiles=False` only
    creates missing level profiles and leaves refreshing the others to the caller (the app does it once it answers)."""
    cfg.data_dir.mkdir(parents=True, exist_ok=True)
    migrate.apply_migrations(cfg.db_path, "main")
    migrate.apply_migrations(cfg.dict_db_path, "dict")
    engine = make_engine(cfg.db_path)
    with engine.begin() as conn:
        seed(conn, cfg)
    with engine.begin() as conn:  # after the seed is committed: cfg.languages reads the languages it added
        sync_baselines(conn, cfg, only_missing=not refresh_profiles)
    _wire_languages(cfg)
    return engine


def _wire_languages(cfg: AppConfig) -> None:
    """Language packs find downloaded models in data/models, and check weak lemmas against the dictionaries."""
    from app.dictionary.lookup import lemma_resolver
    from app.languages import set_lemma_resolver
    from app.languages.saved import CACHE_DIR
    from app.languages.spacy_pack import MODELS_DIR

    MODELS_DIR[:] = [cfg.data_dir / "models"]
    CACHE_DIR[:] = [cfg.data_dir / "cache" / "nlp"]  # analyses kept on disk (app/languages/saved.py)
    set_lemma_resolver(lemma_resolver(make_engine(cfg.dict_db_path)))


def create_app(cfg: AppConfig | None = None, *, run_jobs: bool = True) -> FastAPI:
    cfg = cfg or load_config()
    # the running app answers first and refreshes your level profiles right after (_warm_up); tests and the command
    # line get them refreshed before anything else
    engine = bootstrap(cfg, refresh_profiles=not run_jobs)

    @asynccontextmanager
    async def lifespan(app_: FastAPI):
        pacing.STOPPING.clear()
        runners = start_runners(engine, cfg) if run_jobs else []
        with engine.connect() as conn:  # phone sync listens on the Wi-Fi only when turned on in Settings
            sync_on = run_jobs and devices.phone_sync_allowed() and bool(settings_store.get(conn, "sync.enabled", False))
            port = int(settings_store.get(conn, "sync.port", SYNC_PORT))
        if sync_on:
            devices.start_listener(app_, cfg, port)
        if runners:
            from app.services import recommend

            recommend.refresh_behind(engine)  # out-of-date suggestion orders are worked out again without making you wait
            # in a thread, so the app answers at once: the first page's answers are got ready meanwhile
            threading.Thread(target=_warm_up, args=(engine, cfg), name="lingo-warm-up", daemon=True).start()
            from app.sync.files import watch_folder  # a shared folder, if set up (docs/SYNC.md)

            threading.Thread(target=watch_folder, args=(cfg, engine, pacing.STOPPING), name="lingo-sync-folder", daemon=True).start()
            from app.services.backup import watch as watch_backups  # automatic backups (docs/SYNC.md, phase 7)

            threading.Thread(target=watch_backups, args=(cfg, engine, pacing.STOPPING), name="lingo-backups", daemon=True).start()
            from app.services.work_requests import watch as watch_requests  # work the phone asks for (docs/PEERS.md, F)

            threading.Thread(target=watch_requests, args=(cfg, engine, pacing.STOPPING), name="lingo-requests", daemon=True).start()
        yield
        if runners:  # background work in flight gives up what hasn't started (tests run without runners, so never set it)
            pacing.STOPPING.set()
        app_.state.sync_listener.stop()
        for runner in runners:
            runner.stop()
        if runners:
            from app.services import recommend

            recommend.refresh_behind(None)

    app = FastAPI(title="Lingo OS", version=__version__, lifespan=lifespan)
    app.state.cfg = cfg
    app.state.engine = engine
    app.state.dict_engine = make_engine(cfg.dict_db_path)
    app.state.ai = Gateway(load_ai_config(cfg.root), engine)
    app.state.sync_listener = Listener()

    for module in (system, settings, stats, activity, imports, nlp, vocab, level, content, ai, manga, tutor, shadowing, automation, devices, tts, languages_api, search_api, playlists_api, data, offline_media, podcasts_api, work_requests_api):
        app.include_router(module.router)

    @app.exception_handler(Exception)
    async def _unexpected(request: Request, exc: Exception) -> JSONResponse:
        # JSON, so the app shows what went wrong instead of reading a bare 500 as "Lingo OS isn't running"
        logging.getLogger("lingo").exception("%s %s failed", request.method, request.url.path, exc_info=exc)
        return JSONResponse(status_code=500, content={"detail": f"Something went wrong in Lingo OS ({type(exc).__name__})."})

    # an unchanged answer is "304 Not Modified" instead of the whole body (app/etag.py); added first, so it sees the
    # answer before it's compressed
    app.add_middleware(ETagMiddleware)
    # compress JSON, scripts and styles (often 70-90% smaller); audio and pictures are already compressed
    app.add_middleware(GZipMiddleware, minimum_size=1024, compresslevel=5)
    # added last, so it comes first: other websites open in the browser can't use the API (app/origin.py)
    app.add_middleware(OwnPagesOnly, host=cfg.host)
    if cfg.host not in LOOPBACK:
        logging.getLogger(__name__).warning(
            "Lingo OS is answering %s: anyone on that network can read and change your data. It is meant to run on "
            "this computer only (127.0.0.1); phones sync through their own encrypted channel.",
            cfg.host,
        )
    _serve_frontend(app, cfg.frontend_dist)
    return app


LOOPBACK = {"127.0.0.1", "localhost", "::1"}


def _warm_up(engine: Engine, cfg: AppConfig) -> None:
    """Right after the app starts answering: get ready what the first pages ask for, most wanted first. The page that
    opens meanwhile shares the work (one ranking per list, never two at once) instead of waiting behind it.

    1. Today's suggestions in your current language (the slowest part of the first page)
    2. your level profiles (bootstrap left existing ones for now) and the background search for new content
    3. the language model and word lists, so the first video or text opens without loading them
    4. the search's providers, so the first search shows results without a cold start"""
    from app.engine.evidence import content_evidence
    from app.languages import get_pack
    from app.languages.frequency import top_words
    from app.services import recommend, topup

    log = logging.getLogger(__name__)

    def step(name: str, fn, *args) -> None:  # noqa: ANN001, ANN002
        try:
            fn(*args)
        except Exception as exc:  # noqa: BLE001 - getting ready is never worth stopping the app over (a model still
            # downloading, say): the page that needs it reports the problem itself
            log.warning("getting ready (%s) didn't work: %s", name, exc)

    with engine.connect() as conn:
        lang = settings_store.get(conn, "active_language", cfg.default_language)
    if lang not in cfg.language_codes:
        return

    def suggestions() -> None:
        with engine.connect() as conn:
            recommend.up_next(conn, lang, 12)
            for shelf in ("watch", "read"):
                recommend.ranked(conn, lang, shelf)

    def profiles() -> None:
        from app.jobs.runner import enqueue
        from app.services.content import scores_are_old

        with engine.begin() as conn:
            sync_baselines(conn, cfg)
            for code in cfg.language_codes:  # a better way to guess came with an update, say
                if scores_are_old(conn, code):
                    enqueue(conn, "rescore", {"lang": code})

    def word_ranks() -> None:
        from app.services.content import fill_ranks

        for code in cfg.language_codes:
            with engine.begin() as conn:
                fill_ranks(conn, code)

    def search() -> None:
        with engine.begin() as conn:
            topup.maybe_top_up(conn, lang)  # starts the background search at once if suggestions are low and it's due

    def evidence() -> None:
        with engine.connect() as conn:
            content_evidence(conn, lang)

    # alongside the rest, not after it: a search is often the first thing done after opening the app
    threading.Thread(target=step, args=("search providers", _ready_to_search), name="lingo-search-ready", daemon=True).start()
    step("suggestions", suggestions)
    step("profiles", profiles)
    step("word ranks", word_ranks)
    step("search", search)
    step("evidence", evidence)
    step("word list", top_words, lang)
    step("language model", get_pack, lang)


def _ready_to_search() -> None:
    """Import what a search uses (yt-dlp alone takes a second or more), so the first search of the day answers at once
    instead of waiting while its provider threads import it."""
    import yt_dlp  # noqa: F401

    from app.services import search  # noqa: F401


def _serve_frontend(app: FastAPI, dist: Path) -> None:
    """Serve the built single-page app, falling back to index.html for client-side routes."""
    index = dist / "index.html"
    if not index.exists():
        return
    if (dist / "assets").is_dir():
        app.mount("/assets", ImmutableFiles(directory=dist / "assets"), name="assets")
    root = dist.resolve()

    @app.get("/{path:path}", include_in_schema=False)
    def spa(path: str) -> FileResponse:
        if path.startswith("api/") or path == "api":
            raise HTTPException(status_code=404)
        candidate = (dist / path).resolve()
        if path and candidate.is_file() and candidate.is_relative_to(root):
            return FileResponse(candidate, headers={"Cache-Control": "public, max-age=86400"})  # icons and the like
        # the page itself is always checked (a cheap 304), so a new version of the app shows on the next load
        return FileResponse(index, headers={"Cache-Control": "no-cache"})


class ImmutableFiles(StaticFiles):
    """Vite names every built file after its contents, so a file never changes: browsers may keep it for a year."""

    def file_response(self, *args, **kwargs):  # noqa: ANN002, ANN003, ANN201
        response = super().file_response(*args, **kwargs)
        response.headers["Cache-Control"] = "public, max-age=31536000, immutable"
        return response
