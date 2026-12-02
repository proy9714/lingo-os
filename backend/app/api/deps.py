from __future__ import annotations

import logging
from collections.abc import Callable, Iterator
from typing import Any

from fastapi import BackgroundTasks, HTTPException, Request
from sqlalchemy import Connection, text
from sqlalchemy.exc import OperationalError

from app.config import AppConfig


def get_cfg(request: Request) -> AppConfig:
    return request.app.state.cfg


def get_conn(request: Request) -> Iterator[Connection]:
    """One transaction per request: committed on success, rolled back on error."""
    with request.app.state.engine.begin() as conn:
        yield conn


def get_dict_conn(request: Request) -> Iterator[Connection]:
    """Connection to dictionaries.db (separate file, read-mostly)."""
    with request.app.state.dict_engine.begin() as conn:
        yield conn


def write_after(background: BackgroundTasks, request: Request, fn: Callable[..., Any], *args: Any) -> None:
    """A write that only remembers something (when you opened an item, the page you're on), done once the answer has
    gone out: reading never waits behind a background job's write. A busy database just skips the note."""
    engine = request.app.state.engine

    def run() -> None:
        try:
            with engine.begin() as conn:
                fn(conn, *args)
        except OperationalError:
            logging.getLogger(__name__).info("skipped noting %s for %s: the database was busy", fn.__name__, args)

    background.add_task(run)


def require_language(conn: Connection, code: str) -> str:
    if not conn.execute(text("SELECT 1 FROM languages WHERE code = :c AND enabled = 1"), {"c": code}).first():
        raise HTTPException(status_code=404, detail=f"unknown language '{code}'")
    return code
