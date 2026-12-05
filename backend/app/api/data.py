"""Back up all your data to one file, by hand or on a schedule, and restore it (Settings → Your data, or the
first-run screen)."""

from __future__ import annotations

import shutil
import tempfile
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Depends, File, HTTPException, Request, UploadFile
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field
from sqlalchemy import Connection

from app.api.deps import get_cfg, get_conn
from app.config import AppConfig
from app.services import backup

router = APIRouter(prefix="/api/data", tags=["data"])


@router.get("/export")
def export(cfg: AppConfig = Depends(get_cfg)) -> FileResponse:
    """The backup file, to save anywhere (it's also kept in data/backups until you delete it)."""
    path = backup.export(cfg)
    return FileResponse(path, media_type="application/zip", filename=path.name)


@router.post("/import")
def restore(request: Request, file: UploadFile = File(...), cfg: AppConfig = Depends(get_cfg)) -> dict[str, Any]:
    """Replace this computer's data with a backup's; the current data is saved in data/backups first."""
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / "upload.lingo"
        with path.open("wb") as out:
            shutil.copyfileobj(file.file, out, length=1024 * 1024)
        try:
            return backup.restore(cfg, request.app.state.engine, path)
        except backup.BackupError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc


# ------------------------------------------------------------------ automatic backups (docs/SYNC.md, phase 7)


class ScheduleRequest(BaseModel):
    every_hours: int | None = None
    folder: str | None = Field(default=None, max_length=1000)
    reset_folder: bool = False
    keep: int | None = None


class RestoreRequest(BaseModel):
    path: str = Field(max_length=2000)


@router.get("/backups")
def backups(conn: Connection = Depends(get_conn), cfg: AppConfig = Depends(get_cfg)) -> dict[str, Any]:
    """When this computer backs itself up, where to, and the backups there."""
    return {"schedule": backup.schedule(conn, cfg), "backups": backup.listing(conn, cfg)}


@router.put("/backups/schedule")
def set_schedule(body: ScheduleRequest, conn: Connection = Depends(get_conn), cfg: AppConfig = Depends(get_cfg)) -> dict[str, Any]:
    try:
        backup.set_schedule(conn, cfg, every_hours=body.every_hours, folder_path=body.folder, keep=body.keep, reset_folder=body.reset_folder)
    except backup.BackupError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    return {"schedule": backup.schedule(conn, cfg), "backups": backup.listing(conn, cfg)}


@router.post("/backups/run")
async def back_up_now(request: Request, cfg: AppConfig = Depends(get_cfg)) -> dict[str, Any]:
    result = await run_in_threadpool(backup.run, cfg, request.app.state.engine, force=True)
    if result and not result["ok"]:
        raise HTTPException(status_code=422, detail=result["error"])
    return result or {}


@router.post("/backups/restore")
def restore_listed(body: RestoreRequest, request: Request, cfg: AppConfig = Depends(get_cfg)) -> dict[str, Any]:
    """Restore one of the backups `GET /backups` lists."""
    engine = request.app.state.engine
    try:
        with engine.connect() as conn:
            path = backup.find(conn, cfg, body.path)
        return backup.restore(cfg, engine, path)
    except backup.BackupError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
