"""YouTube playlists: open one, save the whole of it to Watch later or Favourites, take it off (services/playlists.py)."""

from __future__ import annotations

from typing import Any, Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from pydantic import BaseModel, Field
from sqlalchemy import Connection

from app.api.deps import get_conn, require_language
from app.ingest import youtube
from app.ingest.youtube import YouTubeError
from app.jobs import playlists as _measure_job  # noqa: F401 - registers fetch_subtitles
from app.services import playlists

router = APIRouter(prefix="/api/playlists", tags=["playlists"])


ListName = Literal["later", "favourites"]  # Watch later, Favourites (services/playlists.LISTS)


@router.get("")
def saved(
    lang: str = Query(min_length=2, max_length=8),
    list_name: ListName | None = Query(None, alias="list"),
    conn: Connection = Depends(get_conn),
) -> dict[str, Any]:
    """Your saved playlists (those on one list with `list`), most recently saved first, with how far you've got through
    each."""
    require_language(conn, lang)
    return {"playlists": playlists.saved_list(conn, lang, list_name)}


@router.get("/{playlist_id}")
def playlist(
    playlist_id: str,
    lang: str = Query(min_length=2, max_length=8),
    offset: int = Query(0, ge=0, le=5000),
    limit: int = Query(playlists.PAGE, ge=1, le=100),
    after: int | None = Query(None, ge=0, le=5000),
    conn: Connection = Depends(get_conn),
) -> dict[str, Any]:
    """A playlist's videos in order, a page at a time, each with its level and whether you've watched it; `after` (a
    place in the playlist) gives the videos after that one."""
    require_language(conn, lang)
    try:
        return playlists.page(conn, lang, playlist_id, offset, limit, after)
    except playlists.PlaylistError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    except YouTubeError as exc:
        raise HTTPException(status_code=502, detail=f"YouTube: {exc}") from exc


class OpenRequest(BaseModel):
    lang: str = Field(min_length=2, max_length=8)
    link: str = Field(min_length=1, max_length=500)


@router.post("/open")
def open_link(body: OpenRequest, conn: Connection = Depends(get_conn)) -> dict[str, Any]:
    """A pasted link to a playlist or a channel: the playlist to open for it (a channel's videos, newest first)."""
    require_language(conn, body.lang)
    try:
        return {"playlist_id": youtube.parse_playlist_id(body.link) or youtube.channel_playlist(body.link)}
    except YouTubeError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc


class SaveRequest(BaseModel):
    lang: str = Field(min_length=2, max_length=8)
    saved: bool = True
    list: ListName = "later"


@router.post("/{playlist_id}/save")
def save(playlist_id: str, body: SaveRequest, request: Request) -> dict[str, Any]:
    """Save the whole playlist to Watch later, or to Favourites with `list: "favourites"` (`saved: false` takes it off
    that list). YouTube is read before the database is written, so a long playlist doesn't hold up anything else
    meanwhile."""
    engine = request.app.state.engine
    with engine.connect() as conn:
        require_language(conn, body.lang)
    try:
        if not body.saved:
            with engine.begin() as conn:
                return playlists.unsave(conn, body.lang, playlist_id, body.list)
        found = playlists.fetch_all(body.lang, playlist_id)
        with engine.begin() as conn:
            return playlists.save(conn, body.lang, playlist_id, found, body.list)
    except playlists.PlaylistError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    except YouTubeError as exc:
        raise HTTPException(status_code=502, detail=f"YouTube: {exc}") from exc
