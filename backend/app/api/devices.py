"""Phone sync, managed from the laptop: turn the Wi-Fi listener on, pair a phone, list or remove phones, offline packs."""

from __future__ import annotations

import os
import tempfile
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Depends, Header, HTTPException, Request, Response
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel, Field
from sqlalchemy import Connection

from app.api.deps import get_cfg, get_conn, get_dict_conn
from app.config import AppConfig
from app.db import settings_store
from app.services import content, hosting
from app.sync import hub, packs

router = APIRouter(prefix="/api", tags=["devices"])

CLOUD_PHONES = "This laptop uses your cloud server: pair the phone from the server (open it, Settings → Phone)."


class EnableRequest(BaseModel):
    enabled: bool
    port: int | None = Field(default=None, ge=1024, le=65535)


class PairRequest(BaseModel):
    name: str = Field(default="Phone", max_length=60)


def phone_sync_allowed() -> bool:
    """LINGO_PHONE_SYNC=off for a test or demo server: it must never take the phone's port or pair a real phone."""
    return os.environ.get("LINGO_PHONE_SYNC", "").lower() not in {"off", "0", "false", "no"}


def _temporary(path: Path) -> bool:
    try:
        return path.resolve().is_relative_to(Path(tempfile.gettempdir()).resolve())
    except OSError:
        return False


def start_listener(app: Any, cfg: AppConfig, port: int) -> None:
    from app.sync.server import create_sync_app

    if cfg.sync_on_main:
        return  # a server: phones sync through the main port (/sync/...), nothing listens on the Wi-Fi port
    if not getattr(app.state, "sync_app", None):
        app.state.sync_app = create_sync_app(app, app.state.engine, cfg)
    app.state.sync_listener.start(app.state.sync_app, port)


def _status(request: Request, conn: Connection) -> dict[str, Any]:
    listener = request.app.state.sync_listener
    port = int(settings_store.get(conn, "sync.port", hub.SYNC_PORT))
    data_dir = request.app.state.cfg.data_dir if hasattr(request.app.state, "cfg") else None
    return {
        # which data a phone pairs with: two copies of Lingo OS on one laptop look the same from the phone
        "data_dir": str(data_dir) if data_dir else None,
        "temporary": bool(data_dir and _temporary(Path(data_dir))),
        "allowed": phone_sync_allowed(),
        # a server: phones sync through its public address, not a Wi-Fi listener (the panel words it that way)
        "server": bool(request.app.state.cfg.sync_on_main) if hasattr(request.app.state, "cfg") else False,
        "public_url": hub.public_url(),
        "enabled": bool(settings_store.get(conn, "sync.enabled", False)),
        "running": listener.running,
        "error": listener.error,
        "port": port,
        "addresses": [f"http://{a}:{port}" for a in hub.lan_addresses()],
        "tailscale": hub.tailscale_addresses(),
        "extra_addresses": hub.extra_addresses(conn),
        "devices": hub.list_devices(conn),
    }


@router.get("/sync/status")
def status(request: Request, conn: Connection = Depends(get_conn)) -> dict[str, Any]:
    return _status(request, conn)


@router.post("/sync/enable")
def enable(body: EnableRequest, request: Request, conn: Connection = Depends(get_conn), cfg: AppConfig = Depends(get_cfg)) -> dict[str, Any]:
    if body.port:
        settings_store.put(conn, "sync.port", body.port)
    if body.enabled and not phone_sync_allowed():
        raise HTTPException(status_code=409, detail="Phone sync is turned off for this server (LINGO_PHONE_SYNC=off).")
    if body.enabled and hosting.uses_cloud(conn, cfg):
        raise HTTPException(status_code=409, detail=CLOUD_PHONES)
    settings_store.put(conn, "sync.enabled", body.enabled)
    listener = request.app.state.sync_listener
    if body.enabled:
        start_listener(request.app, cfg, int(settings_store.get(conn, "sync.port", hub.SYNC_PORT)))
    else:
        listener.stop()
    return _status(request, conn)


class AddressesRequest(BaseModel):
    addresses: list[str] = Field(default_factory=list, max_length=5)


@router.put("/sync/addresses")
def set_addresses(body: AddressesRequest, request: Request, conn: Connection = Depends(get_conn)) -> dict[str, Any]:
    """Addresses for syncing away from home (a Tailscale name, say); phones learn them on their next sync."""
    try:
        hub.set_extra_addresses(conn, body.addresses)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    return _status(request, conn)


@router.post("/sync/pair")
def pair(body: PairRequest, request: Request, conn: Connection = Depends(get_conn), cfg: AppConfig = Depends(get_cfg)) -> dict[str, Any]:
    if hosting.uses_cloud(conn, cfg):
        raise HTTPException(status_code=409, detail=CLOUD_PHONES)
    if not settings_store.get(conn, "sync.enabled", False):
        raise HTTPException(status_code=409, detail="Turn on phone sync first.")
    return hub.start_pairing(conn, cfg, body.name)


# ------------------------------------------------------------------ sync files and a shared folder (docs/SYNC.md, phase 6)


class FolderRequest(BaseModel):
    path: str | None = Field(default=None, max_length=1000)
    passphrase: str | None = Field(default=None, max_length=200)


class ExportRequest(BaseModel):
    to: str | None = Field(default=None, max_length=80)
    passphrase: str | None = Field(default=None, max_length=200)


MAX_SYNC_FILE = 512 * 1024 * 1024


def _passphrase_header(value: str | None) -> str | None:
    """The passphrase travels base64url-encoded (headers can't carry every character)."""
    if not value:
        return None
    from app.sync.crypto import b64d

    try:
        return b64d(value).decode("utf-8")
    except (ValueError, UnicodeDecodeError) as exc:
        raise HTTPException(status_code=422, detail="bad passphrase header") from exc


@router.get("/sync/folder")
def folder_status(conn: Connection = Depends(get_conn)) -> dict[str, Any]:
    from app.sync import files

    return files.folder_status(conn)


@router.put("/sync/folder")
def set_folder(body: FolderRequest, conn: Connection = Depends(get_conn)) -> dict[str, Any]:
    """Sync with this shared folder every few minutes (none: stop). The passphrase stays on this computer."""
    from app.sync import files

    try:
        files.set_folder(conn, Path(body.path) if body.path else None, body.passphrase)
    except files.SyncFileError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    return files.folder_status(conn)


@router.post("/sync/folder/run")
def run_folder(request: Request, cfg: AppConfig = Depends(get_cfg)) -> dict[str, Any]:
    from app.sync import files

    try:
        result = files.sync_configured(cfg, request.app.state.engine)
    except files.SyncFileError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    if result is None:
        raise HTTPException(status_code=409, detail="Choose a sync folder first.")
    return result


@router.post("/sync/file/export")
def export_sync_file(body: ExportRequest, conn: Connection = Depends(get_conn)) -> Response:
    """A sync file with your changes (all of them, or what one device lacks), to move to another device."""
    from datetime import date

    from app.sync import files

    try:
        data, count = files.export_bytes(conn, to=body.to, passphrase=body.passphrase)
    except files.SyncFileError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    name = f"lingo-{date.today().isoformat()}.lingo"
    return Response(data, media_type="application/octet-stream",
                    headers={"Content-Disposition": f'attachment; filename="{name}"', "X-Lingo-Entries": str(count)})


@router.post("/sync/file/import")
async def import_sync_file(
    request: Request, cfg: AppConfig = Depends(get_cfg), passphrase: str | None = Header(default=None, alias="X-Lingo-Passphrase"),
) -> dict[str, Any]:
    """Merge a sync file another device wrote (the file is the request body)."""
    from app.sync import files

    data = await request.body()
    if not data or len(data) > MAX_SYNC_FILE:
        raise HTTPException(status_code=422, detail="send the sync file as the request body (up to 512 MB)")
    try:
        return await run_in_threadpool(files.import_bytes, cfg, request.app.state.engine, data, passphrase=_passphrase_header(passphrase))
    except files.SyncFileError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc


# ------------------------------------------------------------------ an optional sync account (docs/SYNC.md, phase 7)


class RelayRequest(BaseModel):
    url: str = Field(max_length=300)
    name: str = Field(min_length=1, max_length=120)
    passphrase: str = Field(min_length=8, max_length=200)
    invite: str | None = Field(default=None, max_length=200)


@router.get("/sync/relay")
def relay_status(conn: Connection = Depends(get_conn)) -> dict[str, Any]:
    from app.sync import relay

    return relay.status(conn)


@router.put("/sync/relay")
def relay_sign_in(body: RelayRequest, conn: Connection = Depends(get_conn)) -> dict[str, Any]:
    """Sign this computer in to a sync account (made on the relay the first time). Only its keys are kept here."""
    from app.sync import relay

    try:
        return relay.sign_in(conn, body.url, body.name, body.passphrase, invite=body.invite)
    except relay.RelayError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc


@router.delete("/sync/relay")
def relay_sign_out(delete: bool = False, conn: Connection = Depends(get_conn)) -> dict[str, Any]:
    from app.sync import relay

    if delete and (found := relay.configured(conn)) is not None:
        try:
            found.delete()
        except relay.RelayError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
    relay.sign_out(conn)
    return relay.status(conn)


@router.post("/sync/relay/run")
def relay_run(request: Request, cfg: AppConfig = Depends(get_cfg)) -> dict[str, Any]:
    from app.sync import relay

    try:
        result = relay.sync_configured(cfg, request.app.state.engine)
    except relay.RelayError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    if result is None:
        raise HTTPException(status_code=409, detail="Sign in to a sync account first.")
    return result


@router.delete("/devices/{device_id}")
def remove(device_id: str, conn: Connection = Depends(get_conn)) -> dict[str, bool]:
    hub.revoke(conn, device_id)
    from app.sync.server import forget_device

    forget_device(device_id)
    return {"removed": True}


@router.get("/packs")
def pack_list(conn: Connection = Depends(get_conn), device: str | None = Header(default=None, alias="X-Lingo-Device")) -> list[dict[str, Any]]:
    """What a paired phone has saved (a browser keeps its own list, so it gets an empty one)."""
    return packs.device_packs(conn, device) if device else []


@router.get("/packs/{item_id}")
def pack(
    item_id: int,
    conn: Connection = Depends(get_conn),
    dict_conn: Connection = Depends(get_dict_conn),
    cfg: AppConfig = Depends(get_cfg),
    device: str | None = Header(default=None, alias="X-Lingo-Device"),
) -> dict[str, Any]:
    from app.api.offline_media import media_info

    try:
        item = content.get_item(conn, item_id)
        data = packs.build_pack(conn, dict_conn, item_id, media=media_info(cfg, conn, item))
    except (packs.PackError, content.ContentError) as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    if device:
        packs.register(conn, device, item_id, packs.pack_size(data))
    return data
