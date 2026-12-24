"""Sync files and the shared folder, as the command line and the app use them (docs/SYNC.md, phase 6).

The file format is in bundle.py, the folder's layout in folder.py. Here: what a device remembers of the others it
heard from through files (`sync.peers`: each one's log as of the last file it sent, so a reply carries only what it
lacks), and the work the computer does when changes arrive (app/sync/arrivals.py).
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

from sqlalchemy import Connection, Engine

from app.db import settings_store
from app.sync import bundle, changelog, folder

PEERS = "sync.peers"


class SyncFileError(Exception):
    pass


def peers(conn: Connection) -> dict[str, dict[str, str]]:
    return settings_store.get(conn, PEERS, None) or {}


def export_bytes(conn: Connection, *, to: str | None = None, passphrase: str | None = None, cfg: Any = None) -> tuple[bytes, int]:
    """A sync file; with `cfg`, it also carries the phone's offline packs (the computer's files, for a phone)."""
    have = None
    if to:
        known = peers(conn)
        if to not in known:
            raise SyncFileError(f"no sync file from {to} has been read here yet: export everything instead")
        have = known[to]
    made = None
    if cfg is not None:
        from app.sync import phone_packs

        made = phone_packs.all_packs(cfg, conn)
    return bundle.export(conn, have, passphrase or None, made)


def export_file(
    conn: Connection, file: Path, *, to: str | None = None, passphrase: str | None = None, cfg: Any = None,
) -> dict[str, Any]:
    data, count = export_bytes(conn, to=to, passphrase=passphrase, cfg=cfg)
    file = Path(file)
    if file.suffix != bundle.SUFFIX:
        file = file.with_name(file.name + bundle.SUFFIX)
    file.parent.mkdir(parents=True, exist_ok=True)
    file.write_bytes(data)
    return {"file": str(file), "entries": count, "bytes": len(data), "encrypted": bool(passphrase)}


def import_bytes(cfg: Any, engine: Engine, data: bytes, *, passphrase: str | None = None) -> dict[str, Any]:
    from app.sync.arrivals import after_receive

    try:
        body = bundle.unpack(data, passphrase or None)
    except bundle.BundleError as exc:
        raise SyncFileError(str(exc)) from exc
    with engine.begin() as conn:
        result = bundle.import_entries(conn, body)
        sender = str(body.get("device") or "")
        if sender and sender != bundle.own_device(conn) and isinstance(body.get("versions"), dict):
            known = peers(conn)
            known[sender] = {str(k): str(v) for k, v in body["versions"].items()}
            settings_store.put(conn, PEERS, known)
    if result["applied"]:
        after_receive(cfg, engine, body["entries"])
    return result


def import_file(cfg: Any, engine: Engine, file: Path, *, passphrase: str | None = None) -> dict[str, Any]:
    try:
        data = Path(file).read_bytes()
    except OSError as exc:
        raise SyncFileError(f"can't read {file}: {exc.strerror or exc}") from exc
    return {"file": str(file), **import_bytes(cfg, engine, data, passphrase=passphrase)}


def set_folder(conn: Connection, path: Path | None, passphrase: str | None) -> None:
    """Remember the shared folder (and its passphrase) on this device only: the app syncs with it every few minutes."""
    if path is not None and not Path(path).is_dir():
        raise SyncFileError(f"no such folder: {path}")
    settings_store.put(conn, folder.PATH, str(Path(path).resolve()) if path else None)
    settings_store.put(conn, folder.PASSPHRASE, passphrase or None)


def folder_status(conn: Connection) -> dict[str, Any]:
    path, passphrase = folder.configured(conn)
    state = settings_store.get(conn, folder.STATE, None) or {}
    return {
        "path": str(path) if path else None, "protected": bool(passphrase),
        "files_read": len(state.get("read", {})) if state.get("folder") == (str(path) if path else None) else 0,
        "last": settings_store.get(conn, "sync.folder.last", None),
    }


def sync_folder(cfg: Any, engine: Engine, path: Path, passphrase: str | None = None) -> dict[str, Any]:
    from app.sync.arrivals import after_receive

    try:
        with engine.begin() as conn:
            before = changelog.versions(conn)
            result = folder.sync(conn, Path(path), passphrase or None)
    except bundle.BundleError as exc:
        raise SyncFileError(str(exc)) from exc
    result["packs"] = _folder_packs(cfg, engine, Path(path), passphrase or None)
    if result["applied"]:
        with engine.connect() as conn:
            arrived, _ = changelog.missing(conn, before, limit=50_000)
        after_receive(cfg, engine, arrived)
    result["files"] = _folder_blobs(cfg, engine, Path(path), passphrase or None)
    return result


def _folder_blobs(cfg: Any, engine: Engine, path: Path, passphrase: str | None) -> dict[str, int] | None:
    """Books and transcripts through the folder (app/sync/blobs.py)."""
    import logging

    from app.sync import blobs

    try:
        with engine.connect() as conn:
            me = folder._SAFE.sub("_", bundle.own_device(conn))
        return blobs.sync_folder(cfg, engine, path, me, passphrase)
    except Exception:  # noqa: BLE001 - the changes themselves went through; the files are tried again next time
        logging.getLogger("lingo.sync").warning("couldn't pass files on through the sync folder", exc_info=True)
        return None


def _folder_packs(cfg: Any, engine: Engine, path: Path, passphrase: str | None) -> bool:
    """Put the phone's offline packs in the folder too (only when they changed), for a phone that syncs through it."""
    import logging

    from app.sync import phone_packs

    try:
        with engine.connect() as conn:
            made = phone_packs.all_packs(cfg, conn)
        if not made:
            return False
        with engine.begin() as conn:
            return folder.write_packs(conn, path, made, passphrase)
    except Exception:  # noqa: BLE001 - packs are a convenience: the folder sync itself went through
        logging.getLogger("lingo.sync").warning("couldn't put the phone's packs in the sync folder", exc_info=True)
        return False


def sync_configured(cfg: Any, engine: Engine) -> dict[str, Any] | None:
    """Sync with the folder saved on this device, if there is one, and note how it went (for Settings)."""
    from datetime import UTC, datetime

    with engine.connect() as conn:
        path, passphrase = folder.configured(conn)
    if path is None:
        return None
    at = datetime.now(UTC).isoformat(timespec="seconds").replace("+00:00", "Z")
    try:
        result = sync_folder(cfg, engine, path, passphrase)
        last = {"at": at, "ok": True, "applied": result["applied"], "sent": result["sent"], "waiting": len(result["waiting"])}
    except (SyncFileError, OSError) as exc:
        result = None
        last = {"at": at, "ok": False, "error": str(exc)}
    with engine.begin() as conn:
        settings_store.put(conn, "sync.folder.last", last)
    if result is None:
        raise SyncFileError(last["error"])
    return result


FOLDER_EVERY_SECONDS = 300


def watch_folder(cfg: Any, engine: Engine, stop: Any, every: int = FOLDER_EVERY_SECONDS) -> None:
    """In the running app: sync with the saved folder now and every few minutes, until `stop` (an Event) is set."""
    import logging

    log = logging.getLogger("lingo.sync")
    while not stop.is_set():
        try:
            sync_configured(cfg, engine)
        except Exception as exc:  # noqa: BLE001 (a folder that's gone or unplugged: noted, tried again later)
            log.warning("folder sync: %s", exc)
        stop.wait(every)
