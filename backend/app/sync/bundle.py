"""Sync files (docs/SYNC.md, phase 6): change-log entries packed into one file you can move any way you like (a USB
stick, email, a chat app, Quick Share), and the segments of a shared sync folder.

A file is the gzip-compressed JSON

    {"format": "lingo-changes", "version": 1, "device": <who wrote it>, "made_at": <ISO time>,
     "versions": <the writer's whole log: its latest entry from each device>, "entries": [<entry>, ...],
     "packs": {<language>: {<name>: {"version", "body"}}}}

where `packs`, only in what a computer writes, are the phone's offline packs (phone_packs.py), so a phone that
never reaches the computer over Wi-Fi still gets its word ranks, Level Lab pool and suggestions; a computer ignores them

or, protected with a passphrase, the JSON

    {"format": "lingo-changes-encrypted", "version": 1,
     "kdf": {"name": "pbkdf2-sha256", "iterations": N, "salt": <b64>}, "nonce": <b64>, "data": <b64>}

where `data` is that gzip file sealed with AES-256-GCM under the key PBKDF2 makes from the passphrase and salt
(additional data `lingo-changes`). The phone writes and reads the same files (frontend/src/local/bundle.ts).
"""

from __future__ import annotations

import gzip
import hashlib
import json
import os
from datetime import UTC, datetime
from typing import Any

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from sqlalchemy import Connection

from app.sync import changelog
from app.sync.crypto import b64d, b64e

FORMAT = "lingo-changes"
ENCRYPTED = "lingo-changes-encrypted"
VERSION = 1
ITERATIONS = 210_000
AAD = b"lingo-changes"
SUFFIX = ".lingosync"  # backups are .lingo (services/backup.py): the two never get mixed up


class BundleError(Exception):
    """Not a sync file, a newer one, or the wrong passphrase."""


def passphrase_key(passphrase: str, salt: bytes, iterations: int = ITERATIONS) -> bytes:
    return hashlib.pbkdf2_hmac("sha256", passphrase.encode("utf-8"), salt, iterations, 32)


def pack(
    device: str, versions: dict[str, str], entries: list[dict[str, Any]], passphrase: str | None = None,
    packs: dict[str, dict[str, Any]] | None = None,
) -> bytes:
    body: dict[str, Any] = {
        "format": FORMAT, "version": VERSION, "device": device,
        "made_at": datetime.now(UTC).isoformat(timespec="seconds").replace("+00:00", "Z"),
        "versions": versions, "entries": [{k: v for k, v in e.items() if k != "seq"} for e in entries],
    }
    if packs:
        body["packs"] = packs
    raw = gzip.compress(json.dumps(body, ensure_ascii=False, separators=(",", ":")).encode("utf-8"), mtime=0)
    if not passphrase:
        return raw
    salt, nonce = os.urandom(16), os.urandom(12)
    sealed = AESGCM(passphrase_key(passphrase, salt)).encrypt(nonce, raw, AAD)
    wrapper = {
        "format": ENCRYPTED, "version": VERSION,
        "kdf": {"name": "pbkdf2-sha256", "iterations": ITERATIONS, "salt": b64e(salt)},
        "nonce": b64e(nonce), "data": b64e(sealed),
    }
    return json.dumps(wrapper).encode("utf-8")


def is_encrypted(data: bytes) -> bool:
    return data[:1] == b"{"


def unpack(data: bytes, passphrase: str | None = None) -> dict[str, Any]:
    if is_encrypted(data):
        try:
            wrapper = json.loads(data)
        except ValueError as exc:
            raise BundleError("this isn't a Lingo OS sync file") from exc
        if wrapper.get("format") != ENCRYPTED:
            raise BundleError("this isn't a Lingo OS sync file")
        if int(wrapper.get("version") or 0) > VERSION:
            raise BundleError("this sync file comes from a newer Lingo OS: update this one first")
        if not passphrase:
            raise BundleError("this sync file is protected with a passphrase")
        kdf = wrapper.get("kdf") or {}
        if kdf.get("name") != "pbkdf2-sha256":
            raise BundleError("this sync file is protected in a way this Lingo OS doesn't know")
        key = passphrase_key(passphrase, b64d(kdf["salt"]), int(kdf["iterations"]))
        try:
            data = AESGCM(key).decrypt(b64d(wrapper["nonce"]), b64d(wrapper["data"]), AAD)
        except InvalidTag as exc:
            raise BundleError("wrong passphrase") from exc
    try:
        body = json.loads(gzip.decompress(data))
    except (OSError, EOFError, ValueError) as exc:
        raise BundleError("this isn't a Lingo OS sync file, or it's incomplete") from exc
    if not isinstance(body, dict) or body.get("format") != FORMAT:
        raise BundleError("this isn't a Lingo OS sync file")
    if int(body.get("version") or 0) > VERSION:
        raise BundleError("this sync file comes from a newer Lingo OS: update this one first")
    if not isinstance(body.get("entries"), list):
        raise BundleError("this sync file has no changes in it")
    return body


def own_device(conn: Connection) -> str:
    return str(changelog.summary(conn)["device"])


def export(
    conn: Connection, have: dict[str, str] | None = None, passphrase: str | None = None, packs: dict[str, Any] | None = None,
) -> tuple[bytes, int]:
    """A sync file with every entry a device that has `have` lacks (all of them when it's None), and `packs` if given."""
    entries: list[dict[str, Any]] = []
    while True:
        batch, more = changelog.missing(conn, _merged(have or {}, entries), limit=20_000)
        entries.extend(batch)
        if not more:
            break
    return pack(own_device(conn), changelog.versions(conn), entries, passphrase, packs), len(entries)


def _merged(have: dict[str, str], sent: list[dict[str, Any]]) -> dict[str, str]:
    out = dict(have)
    for e in sent:
        if e["hlc"] > out.get(e["device"], ""):
            out[e["device"]] = e["hlc"]
    return out


def import_entries(conn: Connection, body: dict[str, Any]) -> dict[str, Any]:
    """Merge a sync file's entries in (those already here are skipped), oldest first."""
    entries = sorted((e for e in body["entries"] if isinstance(e, dict) and e.get("hlc")), key=lambda e: str(e["hlc"]))
    result = changelog.receive(conn, entries)
    result["errors"] = result["errors"][:20]
    return {**result, "from": body.get("device"), "made_at": body.get("made_at"), "entries": len(entries)}
