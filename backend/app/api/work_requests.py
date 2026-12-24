"""Work asked of another device, and the files that travel between devices (docs/PEERS.md, phase F)."""

from __future__ import annotations

from collections.abc import Callable
from typing import Any

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy import Connection

from app.api.deps import get_conn
from app.services import work_requests

router = APIRouter(prefix="/api/work-requests", tags=["work requests"])


class Ask(BaseModel):
    item_id: int
    what: str


def _or_error(fn: Callable[..., dict[str, Any]], *args: Any) -> dict[str, Any]:
    try:
        return fn(*args)
    except LookupError as exc:
        raise HTTPException(404, str(exc)) from exc
    except work_requests.WorkRequestError as exc:
        raise HTTPException(400, str(exc)) from exc


@router.get("")
def requests(item_id: int | None = None, conn: Connection = Depends(get_conn)) -> dict[str, Any]:
    return {"requests": work_requests.listed(conn, item_id), "abilities": work_requests.abilities(conn)}


@router.post("")
def ask(body: Ask, conn: Connection = Depends(get_conn)) -> dict[str, Any]:
    return _or_error(work_requests.ask, conn, body.item_id, body.what)


@router.post("/{request_id}/cancel")
def cancel(request_id: int, conn: Connection = Depends(get_conn)) -> dict[str, Any]:
    return _or_error(work_requests.cancel, conn, request_id)


@router.post("/{request_id}/retry")
def retry(request_id: int, conn: Connection = Depends(get_conn)) -> dict[str, Any]:
    return _or_error(work_requests.retry, conn, request_id)
