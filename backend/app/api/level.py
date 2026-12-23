"""The app's best guess of your level in a language (app/engine/profile.py). Read-only: it follows what you do."""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends
from sqlalchemy import Connection

from app.api.deps import get_cfg, get_conn, require_language
from app.config import AppConfig
from app.engine.profile import get_profile, level_guess, starting_estimate

router = APIRouter(prefix="/api/level", tags=["level"])


@router.get("/{lang}/overview")
def overview(lang: str, conn: Connection = Depends(get_conn), cfg: AppConfig = Depends(get_cfg)) -> dict[str, Any]:
    require_language(conn, lang)
    return {
        "language": lang,
        "profile": get_profile(conn, lang),
        "guess": level_guess(conn, cfg, lang),
        "hours_estimate": starting_estimate(conn, cfg, lang),
    }
