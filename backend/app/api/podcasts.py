"""Podcasts: search the directory, follow shows, list their episodes, check for new ones."""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from pydantic import BaseModel, Field
from sqlalchemy import Connection

from app.api.deps import get_conn, require_language
from app.ingest.feeds import FeedError
from app.services import podcast_suggestions, podcasts, recommend

router = APIRouter(prefix="/api/podcasts", tags=["podcasts"])


class Subscribe(BaseModel):
    lang: str = Field(min_length=2, max_length=8)
    feed_url: str = Field(min_length=8, max_length=1000)


class Refresh(BaseModel):
    lang: str = Field(min_length=2, max_length=8)
    force: bool = False


class Suggest(BaseModel):
    lang: str = Field(min_length=2, max_length=8)
    force: bool = False


class Dismiss(BaseModel):
    lang: str = Field(min_length=2, max_length=8)
    feed_url: str = Field(min_length=8, max_length=1000)
    dismissed: bool = True


class TryEpisode(BaseModel):
    lang: str = Field(min_length=2, max_length=8)
    feed_url: str = Field(min_length=8, max_length=1000)
    guid: str = Field(min_length=1, max_length=500)


@router.get("/suggestions")
def suggestions(lang: str = Query(..., min_length=2, max_length=8), conn: Connection = Depends(get_conn)) -> dict[str, Any]:
    """Shows to try, as found last. `due` says it's time to look again (POST): reading them never uses the network."""
    require_language(conn, lang)
    return podcast_suggestions.current(conn, lang)


@router.post("/suggestions")
def find_suggestions(body: Suggest, request: Request, conn: Connection = Depends(get_conn)) -> dict[str, Any]:
    """Look for shows to try, if it's time to (`force`: now, for other ones)."""
    from app.services import taste

    require_language(conn, body.lang)
    formats = taste.profile(conn, body.lang).formats
    try:
        return podcast_suggestions.find(request.app.state.engine, body.lang, force=body.force, formats=formats)
    except podcasts.PodcastError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc


@router.post("/dismiss")
def dismiss(body: Dismiss, conn: Connection = Depends(get_conn)) -> dict[str, Any]:
    require_language(conn, body.lang)
    return podcast_suggestions.dismiss(conn, body.lang, body.feed_url, body.dismissed)


@router.post("/try")
def try_episode(body: TryEpisode, request: Request, conn: Connection = Depends(get_conn)) -> dict[str, Any]:
    """The episode of a suggested show, as an item to play; the show isn't followed for it."""
    require_language(conn, body.lang)
    try:
        return podcast_suggestions.try_episode(request.app.state.engine, body.lang, body.feed_url, body.guid)
    except podcasts.PodcastError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc


@router.post("/episode")
def add_episode(body: TryEpisode, request: Request, conn: Connection = Depends(get_conn)) -> dict[str, Any]:
    """An episode found by searching, as an item to play; the show isn't followed for it."""
    from app.services import podcast_finder, search as everywhere

    require_language(conn, body.lang)
    try:
        return podcast_finder.add_episode(
            request.app.state.engine, body.lang, body.feed_url, body.guid, everywhere.known_episode(body.feed_url, body.guid))
    except podcasts.PodcastError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc


@router.get("/search")
def search(lang: str = Query(..., min_length=2, max_length=8), q: str = Query("", max_length=200), conn: Connection = Depends(get_conn)) -> dict[str, Any]:
    """Shows in the Apple Podcasts directory (with no search: podcasts for learners in your language and, in turn
    with them, ones for native speakers on topics that lean toward what you finish)."""
    from app.services import taste

    require_language(conn, lang)
    followed = {s["feed_url"] for s in podcasts.shows(conn, lang)}
    formats = None if q.strip() else taste.profile(conn, lang).formats
    return {"results": [{**r, "following": r["feed_url"] in followed} for r in podcasts.search(lang, q, formats=formats)]}


@router.get("")
def shows(lang: str = Query(..., min_length=2, max_length=8), conn: Connection = Depends(get_conn)) -> dict[str, Any]:
    require_language(conn, lang)
    return {"shows": podcasts.shows(conn, lang)}


@router.post("/subscribe")
def subscribe(body: Subscribe, conn: Connection = Depends(get_conn)) -> dict[str, Any]:
    require_language(conn, body.lang)
    try:
        result = podcasts.subscribe(conn, body.lang, body.feed_url)
    except (podcasts.PodcastError, FeedError) as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    recommend.invalidate()
    return result


@router.delete("/{collection_id}")
def unsubscribe(collection_id: int, conn: Connection = Depends(get_conn)) -> dict[str, bool]:
    if not podcasts.unsubscribe(conn, collection_id):
        raise HTTPException(status_code=404, detail="no such show")
    recommend.invalidate()
    return {"unsubscribed": True}


@router.get("/{collection_id}/episodes")
def episodes(collection_id: int, offset: int = Query(0, ge=0), limit: int = Query(30, ge=1, le=100), conn: Connection = Depends(get_conn)) -> dict[str, Any]:
    try:
        return podcasts.episodes(conn, collection_id, offset, limit)
    except podcasts.PodcastError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc


@router.post("/refresh")
def refresh(body: Refresh, request: Request, conn: Connection = Depends(get_conn)) -> dict[str, Any]:
    """Check the shows you follow for new episodes (each at most every 12 hours unless forced)."""
    require_language(conn, body.lang)
    result = podcasts.refresh(request.app.state.engine, body.lang, force=body.force)
    if result["added"]:
        recommend.invalidate()
    return result
