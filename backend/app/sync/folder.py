"""Sync through a shared folder (docs/SYNC.md, phase 6): any folder every device sees a copy of (Syncthing, Dropbox,
OneDrive, Google Drive, a network drive). No server, and the devices never need to be on at the same time.

Inside it, `lingo-sync/<device>/` holds the sync files (bundle.py) that device wrote. A device only ever writes into
its own folder, so two devices never change the same file and a folder service has no conflicts to resolve. A sync:

1. reads every other file it hasn't read yet (all of them sorted by their entries' clocks, so a row always comes
   before what points at it), merges the entries in, and notes which files it has read;
2. works out what the folder holds (each file says which entries its writer had) and writes one new file with the
   entries it holds that the folder doesn't.

A computer also keeps `lingo-sync/<device>/packs.lingosync` there, a sync file with no entries and the phone's
offline packs (bundle.py), overwritten when they change, so a phone that only ever syncs through the folder still has
its word ranks, Level Lab pool and suggestions. Readers skip it when they look for changes.

What a device has read and written is kept in its local settings (`sync.folder.*`, never synced). A file that can't
be read yet (still being copied in) is tried again next time. With a passphrase every file is encrypted, so a
cloud folder never sees your data.
"""

from __future__ import annotations

import os
import re
from pathlib import Path
from typing import Any

from sqlalchemy import Connection

from app.db import settings_store
from app.sync import bundle, changelog

FOLDER = "lingo-sync"
STATE = "sync.folder.state"  # {"read": {relative path: versions it carries}}
PATH = "sync.folder.path"
PASSPHRASE = "sync.folder.passphrase"
PACKS = "packs" + bundle.SUFFIX
PACKS_STATE = "sync.folder.packs"  # {"folder": ..., "versions": {lang: {name: version}}}: what was put there last
_SAFE = re.compile(r"[^A-Za-z0-9_]")


def _versions_of(state: dict[str, Any]) -> dict[str, str]:
    """What the folder holds: for each device, the latest of its entries any file there carries."""
    out: dict[str, str] = {}
    for versions in state.get("read", {}).values():
        for device, hlc in versions.items():
            if hlc > out.get(device, ""):
                out[device] = hlc
    return out


def _carried(entries: list[dict[str, Any]], base: dict[str, str] | None = None) -> dict[str, str]:
    out = dict(base or {})
    for e in entries:
        if e["hlc"] > out.get(e["device"], ""):
            out[e["device"]] = e["hlc"]
    return out


def sync(conn: Connection, folder: Path, passphrase: str | None = None) -> dict[str, Any]:
    """One sync with the folder: read what's new there, then write what it lacks. Runs in one transaction."""
    folder = Path(folder)
    if not folder.is_dir():
        raise FileNotFoundError(f"no such folder: {folder}")
    root = folder / FOLDER
    me = bundle.own_device(conn)
    mine = root / _SAFE.sub("_", me)
    mine.mkdir(parents=True, exist_ok=True)
    state = settings_store.get(conn, STATE, None) or {}
    if state.get("folder") != str(folder.resolve()):
        state = {"folder": str(folder.resolve()), "read": {}}  # another folder: start over (merging is idempotent)
    read: dict[str, dict[str, str]] = state["read"]

    # 1. read the files written since the last sync
    bodies: list[tuple[str, dict[str, Any]]] = []
    waiting: list[str] = []
    for path in sorted(root.glob(f"*/*{bundle.SUFFIX}")):
        name = path.relative_to(root).as_posix()
        if name in read or path.name.startswith(".") or path.name == PACKS:
            continue
        try:
            body = bundle.unpack(path.read_bytes(), passphrase)
        except bundle.BundleError as exc:
            if "passphrase" in str(exc):
                raise
            waiting.append(name)  # still being copied in, most likely
            continue
        except OSError:
            waiting.append(name)
            continue
        bodies.append((name, body))
    entries = sorted(
        (e for _, body in bodies for e in body["entries"] if isinstance(e, dict) and e.get("hlc")), key=lambda e: str(e["hlc"])
    )
    received = changelog.receive(conn, entries) if entries else {"applied": 0, "duplicates": 0, "skipped": 0, "errors": []}
    for name, body in bodies:
        read[name] = _carried(body["entries"])

    # 2. write what the folder lacks
    have = _versions_of(state)
    out: list[dict[str, Any]] = []
    while True:
        batch, more = changelog.missing(conn, _carried(out, have), limit=20_000)
        out.extend(batch)
        if not more:
            break
    written = None
    if out:
        stamp = max(e["hlc"] for e in out).split("-")[0]
        target = mine / f"{stamp}-{len(read):06d}{bundle.SUFFIX}"
        data = bundle.pack(me, changelog.versions(conn), out, passphrase)
        temporary = mine / f".{target.name}.tmp"
        temporary.write_bytes(data)
        os.replace(temporary, target)  # whole or not at all: a folder service never copies half a file
        written = target.relative_to(root).as_posix()
        read[written] = _carried(out)
    settings_store.put(conn, STATE, state)
    return {
        "folder": str(folder), "read_files": len(bodies), "waiting": waiting, "received": len(entries),
        "applied": received["applied"], "duplicates": received["duplicates"], "errors": received["errors"][:20],
        "written": written, "sent": len(out),
    }


def configured(conn: Connection) -> tuple[Path | None, str | None]:
    path = settings_store.get(conn, PATH, None)
    return (Path(path) if path else None), (settings_store.get(conn, PASSPHRASE, None) or None)



def write_packs(conn: Connection, folder: Path, packs: dict[str, Any], passphrase: str | None = None) -> bool:
    """Put the phone's packs in this device's folder there, if they changed since last time. True if written."""
    from app.sync.phone_packs import pack_versions

    folder = Path(folder)
    mine = folder / FOLDER / _SAFE.sub("_", bundle.own_device(conn))
    target = mine / PACKS
    versions = pack_versions(packs)
    last = settings_store.get(conn, PACKS_STATE, None) or {}
    if last.get("folder") == str(folder.resolve()) and last.get("versions") == versions and target.exists():
        return False
    mine.mkdir(parents=True, exist_ok=True)
    data = bundle.pack(bundle.own_device(conn), changelog.versions(conn), [], passphrase, packs)
    temporary = mine / f".{PACKS}.tmp"
    temporary.write_bytes(data)
    os.replace(temporary, target)
    settings_store.put(conn, PACKS_STATE, {"folder": str(folder.resolve()), "versions": versions})
    return True
