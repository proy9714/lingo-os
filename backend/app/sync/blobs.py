"""Whole files between your devices (docs/PEERS.md, phase F): books, PDFs, manga volumes, and long texts made on one
device (a Whisper transcript, the text mokuro read in a volume).

The change log lists each file by what's in it, never by where it is: a row of `content_files` says item, role, SHA-256
and size. A device that has the file gives it, a chunk at a time, to one that asks for that hash:

  book        the .epub or .pdf as it was added; for manga a .cbz of the pages with their .mokuro file
  transcript  a transcript made here (Whisper) or from your own subtitle file, as JSON
  mokuro      the text of a manga volume, for a device that has its pages but no text

Over Wi-Fi the phone does the asking both ways (app/sync/listener.py): it takes what it wants and brings what this
computer lacks. Through a shared folder each device writes down what it wants, and one that has it puts it there until
it's been taken (`sync_folder`).

Rules: only a hash the log names is ever given or taken, and never a path; every size is checked against the log's; a
file is used only when its bytes make the hash; what's half here (`data/blobs/<hash>.part`) goes on where it stopped.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import logging
import os
import re
import shutil
import struct
import threading
import time
import zlib
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import Any

from sqlalchemy import Connection, Engine, text

from app.config import AppConfig
from app.db import settings_store
from app.timeutil import to_iso, utc_now

log = logging.getLogger("lingo.sync")

SHA = re.compile(r"^[0-9a-f]{64}$")
CHUNK = 1024 * 1024
KEEP_FREE = 1024 * 1024 * 1024  # this much of the disk is always left free
LIMITS = {"book": 1024 * 1024 * 1024, "transcript": 20 * 1024 * 1024, "mokuro": 100 * 1024 * 1024}
MAX_UNPACKED = 2 * 1024 * 1024 * 1024
BOOK_TYPES = ("epub", "pdf")
REFUSED = "sync.files.refused"  # {hash: why}: arrived whole but unusable, so not asked for again (this device only)
KEEP_MADE_DAYS, KEEP_PART_DAYS = 3, 30

_lock = threading.RLock()  # one chunk is stored, and one file put together, at a time
_hashes: dict[str, tuple[int, int, str]] = {}  # path -> (modified, size, hash): a book isn't read again for each chunk


class BlobError(ValueError):
    """Why a file can't be given or taken, in a sentence."""


def root(cfg: AppConfig) -> Path:
    folder = cfg.data_dir / "blobs"
    folder.mkdir(parents=True, exist_ok=True)
    return folder


# ------------------------------------------------------------------ what the log says


def rows_for(conn: Connection, sha: str) -> list[dict[str, Any]]:
    rows = conn.execute(
        text(
            "SELECT f.content_item_id, f.role, f.sha256, f.bytes, f.name, ci.type, ci.language_code, ci.local_path "
            "FROM content_files f JOIN content_items ci ON ci.id = f.content_item_id WHERE f.sha256 = :s"
        ),
        {"s": sha},
    ).all()
    return [dict(zip(("item_id", "role", "sha256", "bytes", "name", "type", "lang", "local_path"), r)) for r in rows]


def note_file(conn: Connection, item_id: int, role: str, sha: str, size: int, name: str) -> None:
    """List a file this device has. Nothing is recorded when it's listed so already."""
    conn.execute(
        text(
            "INSERT INTO content_files (content_item_id, role, sha256, bytes, name, listed_at) VALUES (:i, :r, :s, :b, :n, :t) "
            "ON CONFLICT(content_item_id, role) DO UPDATE SET sha256 = excluded.sha256, bytes = excluded.bytes, name = excluded.name, "
            "listed_at = excluded.listed_at WHERE content_files.sha256 <> excluded.sha256"
        ),
        {"i": item_id, "r": role, "s": sha, "b": size, "n": name[:200], "t": to_iso(utc_now())},
    )


# ------------------------------------------------------------------ files this device has


def _hash_file(path: Path) -> str:
    info = path.stat()
    known = _hashes.get(str(path))
    if known and known[:2] == (info.st_mtime_ns, info.st_size):
        return known[2]
    digest = hashlib.sha256()
    with path.open("rb") as fh:
        while chunk := fh.read(CHUNK):
            digest.update(chunk)
    _hashes[str(path)] = (info.st_mtime_ns, info.st_size, digest.hexdigest())
    return digest.hexdigest()


def _inside(cfg: AppConfig, rel: str | None, where: Path) -> Path | None:
    """A library file's place, only if it's in the library: a row's path may have come from an older version's sync."""
    if not rel:
        return None
    try:
        path = (cfg.data_dir / rel).resolve()
    except (OSError, ValueError):
        return None
    return path if path.is_relative_to(where.resolve()) else None


def book_path(cfg: AppConfig, local_path: str | None) -> Path | None:
    from app.services.reading import books_root

    path = _inside(cfg, local_path, books_root(cfg))
    return path if path and path.is_file() else None


def volume_folder(cfg: AppConfig, local_path: str | None) -> Path | None:
    from app.services.manga import library_root

    path = _inside(cfg, local_path, library_root(cfg))
    return path if path and (path / "volume.mokuro").is_file() and (path / "volume").is_dir() else None


def transcript_bytes(conn: Connection, item_id: int) -> bytes | None:
    """The item's transcript as a file: the same lines give the same bytes."""
    row = conn.execute(
        text("SELECT id, language_code, kind FROM transcripts WHERE content_item_id = :i AND is_primary = 1"), {"i": item_id}
    ).first()
    if not row:
        return None
    cues = conn.execute(text("SELECT start_ms, end_ms, text FROM transcript_cues WHERE transcript_id = :t ORDER BY seq"), {"t": row[0]}).all()
    if not cues:
        return None
    data = {"format": "lingo-transcript", "version": 1, "language": row[1], "kind": row[2], "cues": [list(c) for c in cues]}
    return json.dumps(data, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


def _zip_parts(folder: Path) -> Iterator[bytes]:
    """The volume as a .cbz, not compressed (page images already are), the same bytes every time."""
    from app.ingest.mokuro import images_in

    files = [("volume.mokuro", folder / "volume.mokuro")] + [(f"volume/{p.name}", p) for p in images_in(folder / "volume")]
    central, offset = [], 0
    for name, path in files:
        data, raw = path.read_bytes(), name.encode("utf-8")
        # version 20, names in UTF-8, stored, 1 January 1980
        common = struct.pack("<HHHHHIIIHH", 20, 0x0800, 0, 0, 0x21, zlib.crc32(data), len(data), len(data), len(raw), 0)
        header = b"PK\x03\x04" + common + raw
        central.append(b"PK\x01\x02" + struct.pack("<H", 20) + common + struct.pack("<HHHII", 0, 0, 0, 0, offset) + raw)
        offset += len(header) + len(data)
        yield header
        yield data
    directory = b"".join(central)
    yield directory + b"PK\x05\x06" + struct.pack("<HHHHIIH", 0, 0, len(files), len(files), len(directory), offset, 0)


def _hash_volume(folder: Path) -> tuple[str, int]:
    digest, size = hashlib.sha256(), 0
    for part in _zip_parts(folder):
        digest.update(part)
        size += len(part)
    return digest.hexdigest(), size


def own_file(cfg: AppConfig, conn: Connection, item: dict[str, Any], role: str) -> tuple[str, int, str] | None:
    """The hash, size and name of what this device has for an item and role; None when it has nothing."""
    if role == "book" and item["type"] in BOOK_TYPES:
        path = book_path(cfg, item["local_path"])
        # stored as <10 of its hash>_<name> (reading.store_upload): the name alone is what's shown
        return (_hash_file(path), path.stat().st_size, re.sub(r"^[0-9a-f]{10}_", "", path.name)) if path else None
    if role in ("book", "mokuro") and item["type"] == "manga_volume":
        folder = volume_folder(cfg, item["local_path"])
        if not folder:
            return None
        if role == "book":
            return *_hash_volume(folder), "volume.cbz"
        path = folder / "volume.mokuro"
        return _hash_file(path), path.stat().st_size, "volume.mokuro"
    if role == "transcript":
        data = transcript_bytes(conn, item["item_id"])
        return (hashlib.sha256(data).hexdigest(), len(data), "transcript.json") if data else None
    return None


def publish(cfg: AppConfig, engine: Engine, item_id: int, roles: tuple[str, ...]) -> list[str]:
    """List (again) what this device has for an item: after it was added here, or its text was read."""
    done = []
    with engine.connect() as conn:
        row = conn.execute(text("SELECT id, type, local_path FROM content_items WHERE id = :i"), {"i": item_id}).first()
        if not row:
            return []
        item = dict(zip(("item_id", "type", "local_path"), row))
        found = [(role, own_file(cfg, conn, item, role)) for role in roles]
    with engine.begin() as conn:
        for role, own in found:
            if own and own[1] <= LIMITS[role]:
                note_file(conn, item_id, role, *own)
                done.append(role)
    return done


UNLISTED = (
    "SELECT ci.id, 'book' FROM content_items ci WHERE ci.type IN ('epub', 'pdf') AND ci.local_path IS NOT NULL "
    "AND NOT EXISTS (SELECT 1 FROM content_files f WHERE f.content_item_id = ci.id AND f.role = 'book') "
    "UNION ALL SELECT ci.id, 'book' FROM content_items ci WHERE ci.type = 'manga_volume' AND ci.local_path IS NOT NULL "
    "AND NOT EXISTS (SELECT 1 FROM content_files f WHERE f.content_item_id = ci.id AND f.role = 'book') "
    "UNION ALL SELECT ci.id, 'mokuro' FROM content_items ci WHERE ci.type = 'manga_volume' AND ci.local_path IS NOT NULL "
    "AND EXISTS (SELECT 1 FROM manga_pages p JOIN manga_text_blocks b ON b.page_id = p.id WHERE p.content_item_id = ci.id) "
    "AND NOT EXISTS (SELECT 1 FROM content_files f WHERE f.content_item_id = ci.id AND f.role = 'mokuro') "
    "UNION ALL SELECT t.content_item_id, 'transcript' FROM transcripts t WHERE t.is_primary = 1 AND t.kind IN ('whisper', 'user_file') "
    "AND NOT EXISTS (SELECT 1 FROM content_files f WHERE f.content_item_id = t.content_item_id AND f.role = 'transcript')"
)


def list_own(cfg: AppConfig, engine: Engine, limit: int = 50, skip: set[tuple[int, str]] | None = None) -> int:
    """List files this device has and the log doesn't name yet, a few at a time (each is read once to be hashed, with
    no lock held). `skip` remembers, between calls, the ones that aren't there. Returns how many were listed."""
    skip = skip if skip is not None else set()
    with engine.connect() as conn:
        waiting = [(i, role) for i, role in conn.execute(text(UNLISTED)) if (i, role) not in skip][:limit]
    listed = 0
    for item_id, role in waiting:
        try:
            if publish(cfg, engine, item_id, (role,)):
                listed += 1
                continue
        except OSError as exc:
            log.warning("couldn't read the file of item %s: %s", item_id, exc)
        skip.add((item_id, role))
    return listed


def locate(cfg: AppConfig, engine: Engine, sha: str) -> Path | None:
    """The file with this hash, if the log names it and this device has it (put together first when it's a volume or a
    transcript). A file that has changed since it was listed is listed anew, and not given under its old name."""
    if not SHA.match(sha):
        raise BlobError("that isn't a file's name")
    with engine.connect() as conn:
        named = rows_for(conn, sha)
        if not named:
            raise BlobError("no file by that name is listed")
        made = root(cfg) / sha
        if made.is_file():
            os.utime(made)
            return made
        for row in named:
            if row["role"] == "book" and row["type"] in BOOK_TYPES:
                path = book_path(cfg, row["local_path"])
                if path and _hash_file(path) == sha:
                    return path
    for row in named:
        with _lock:
            path = _put_together(cfg, engine, row)
        if path:
            return path
    return None


def _put_together(cfg: AppConfig, engine: Engine, row: dict[str, Any]) -> Path | None:
    made = root(cfg) / row["sha256"]
    if made.is_file():
        return made
    parts: Iterator[bytes] | None = None
    if row["type"] == "manga_volume":
        folder = volume_folder(cfg, row["local_path"])
        if folder:
            parts = _zip_parts(folder) if row["role"] == "book" else iter([(folder / "volume.mokuro").read_bytes()])
    elif row["role"] == "transcript":
        with engine.connect() as conn:
            data = transcript_bytes(conn, row["item_id"])
        parts = iter([data]) if data else None
    if parts is None or not _room(cfg, row["bytes"]):
        return None
    digest, temporary = hashlib.sha256(), made.with_suffix(".tmp")
    with temporary.open("wb") as out:
        for part in parts:
            digest.update(part)
            out.write(part)
    if digest.hexdigest() != row["sha256"]:
        temporary.unlink()
        publish(cfg, engine, row["item_id"], (row["role"],))
        return None
    os.replace(temporary, made)
    return made


def read_chunk(cfg: AppConfig, engine: Engine, sha: str, offset: int, length: int = CHUNK) -> tuple[bytes, int]:
    """Bytes of a file from `offset`, and its whole size."""
    path = locate(cfg, engine, sha)
    if path is None:
        raise BlobError("this device doesn't have that file")
    size = path.stat().st_size
    if not 0 <= offset <= size:
        raise BlobError("there's nothing at that place in the file")
    with path.open("rb") as fh:
        fh.seek(offset)
        return fh.read(max(1, min(length, CHUNK))), size


# ------------------------------------------------------------------ files this device lacks

# where the item has nothing here yet for that role
LACKING = (
    "SELECT f.sha256, f.bytes, f.role, f.name, f.content_item_id FROM content_files f JOIN content_items ci ON ci.id = f.content_item_id "
    "WHERE (f.role = 'book' AND ci.status <> 'archived' AND ci.type IN ('epub', 'pdf') AND NOT EXISTS (SELECT 1 FROM content_chunks c WHERE c.content_item_id = ci.id)) "
    "OR (f.role = 'book' AND ci.status <> 'archived' AND ci.type = 'manga_volume' AND NOT EXISTS (SELECT 1 FROM manga_pages p WHERE p.content_item_id = ci.id)) "
    "OR (f.role = 'transcript' AND NOT EXISTS (SELECT 1 FROM transcripts t WHERE t.content_item_id = ci.id)) "
    "OR (f.role = 'mokuro' AND EXISTS (SELECT 1 FROM manga_pages p WHERE p.content_item_id = ci.id) AND NOT EXISTS "
    " (SELECT 1 FROM manga_pages p JOIN manga_text_blocks b ON b.page_id = p.id WHERE p.content_item_id = ci.id)) "
    "ORDER BY f.bytes"
)


def _part(cfg: AppConfig, sha: str) -> Path:
    return root(cfg) / f"{sha}.part"


def _room(cfg: AppConfig, more: int) -> bool:
    return shutil.disk_usage(root(cfg)).free - more > KEEP_FREE


def wanted(cfg: AppConfig, engine: Engine) -> list[dict[str, Any]]:
    """The files the log names that this computer lacks, smallest first, and how much of each is here already. A
    computer takes every book and result; one too large, or with no room for it, is left."""
    with engine.connect() as conn:
        refused = settings_store.get(conn, REFUSED, None) or {}
        rows = conn.execute(text(LACKING)).all()
    out: dict[str, dict[str, Any]] = {}
    for sha, size, role, _name, _item in rows:
        if sha in out or sha in refused or not SHA.match(str(sha)) or not isinstance(size, int):
            continue
        if not 0 < size <= LIMITS.get(role, 0) or not _room(cfg, size):
            continue
        part = _part(cfg, sha)
        out[sha] = {"sha256": sha, "bytes": size, "have": part.stat().st_size if part.is_file() else 0}
    return list(out.values())


def take_chunk(cfg: AppConfig, engine: Engine, sha: str, offset: int, data: bytes) -> dict[str, Any]:
    """Keep the next bytes of a file this device wants. Says how much is here now (the sender goes on from there,
    whatever it thought), and `done` once the whole file arrived, made its hash and joined the library."""
    if not SHA.match(sha):
        raise BlobError("that isn't a file's name")
    with _lock:
        want = next((w for w in wanted(cfg, engine) if w["sha256"] == sha), None)
        if want is None:
            with engine.connect() as conn:
                named = bool(rows_for(conn, sha))
                refused = (settings_store.get(conn, REFUSED, None) or {}).get(sha)
            if not named:
                raise BlobError("no file by that name is listed")
            if refused:
                raise BlobError(refused)
            return {"received": 0, "done": True}  # it's here already, or there's no room for it
        part = _part(cfg, sha)
        if offset != want["have"]:
            return {"received": want["have"], "done": False}
        if not data or len(data) > CHUNK or want["have"] + len(data) > want["bytes"]:
            part.unlink(missing_ok=True)
            raise BlobError("the file isn't the size it's listed with")
        with part.open("ab") as out:
            out.write(data)
        received = want["have"] + len(data)
        if received < want["bytes"]:
            return {"received": received, "done": False}
        digest = hashlib.sha256()
        with part.open("rb") as fh:
            while chunk := fh.read(CHUNK):
                digest.update(chunk)
        if digest.hexdigest() != sha:
            part.unlink()
            raise BlobError("the file arrived damaged: it starts again next time")
        whole = root(cfg) / sha
        os.replace(part, whole)
        install(cfg, engine, sha)
        return {"received": received, "done": True}


def install(cfg: AppConfig, engine: Engine, sha: str) -> None:
    """Put a file that arrived whole into the library, for every item that lacks it. One that can't be used is noted
    and not asked for again."""
    path = root(cfg) / sha
    with engine.connect() as conn:
        lacking = [(role, name, item) for s, _b, role, name, item in conn.execute(text(LACKING)) if s == sha]
    try:
        for role, name, item_id in lacking:
            INSTALLERS[role](cfg, engine, item_id, name, path)
    except Exception as exc:  # noqa: BLE001 - whatever is wrong with the file, it's the file that is refused
        log.warning("a file from another device couldn't be used: %s", exc)
        with engine.begin() as conn:
            refused = settings_store.get(conn, REFUSED, None) or {}
            settings_store.put(conn, REFUSED, {**dict(list(refused.items())[-200:]), sha: f"The file couldn't be read: {str(exc)[:200]}"})
    finally:
        path.unlink(missing_ok=True)


def _item(engine: Engine, item_id: int) -> dict[str, Any]:
    from app.services.content import get_item

    with engine.connect() as conn:
        return get_item(conn, item_id)


def _install_book(cfg: AppConfig, engine: Engine, item_id: int, name: str, path: Path) -> None:
    from app.ingest import documents
    from app.services import manga, reading

    item = _item(engine, item_id)
    if item["type"] == "manga_volume":
        archive = path.with_suffix(".cbz")
        os.replace(path, archive)
        try:
            with engine.begin() as conn:
                manga.install_archive(conn, cfg, item_id, archive, MAX_UNPACKED)
        finally:
            archive.unlink(missing_ok=True)
        # the pages are kept unpacked: from here on this device gives the volume as it packs it
        publish(cfg, engine, item_id, ("book",))
        return
    stem = re.sub(r"^[0-9a-f]{10}_", "", Path(name).stem) or "book"
    target = reading.store_upload(cfg, item["language"], f"{stem}.{item['type']}", path.read_bytes())
    try:
        doc = documents.parse_epub(target) if item["type"] == "epub" else documents.parse_pdf(target)
        with engine.begin() as conn:
            conn.execute(
                text("UPDATE content_items SET local_path = :p, page_count = :n WHERE id = :i"),
                {"p": target.relative_to(cfg.data_dir).as_posix(), "n": len(doc.sections), "i": item_id},
            )
            reading.fill_document(conn, item_id, doc)
    except Exception:
        target.unlink(missing_ok=True)
        raise


def _install_transcript(_cfg: AppConfig, engine: Engine, item_id: int, _name: str, path: Path) -> None:
    from app.ingest.subtitles import Cue
    from app.services import content

    data = json.loads(path.read_text(encoding="utf-8"))
    if data.get("format") != "lingo-transcript" or int(data.get("version") or 0) != 1:
        raise BlobError("not a transcript this version can read")
    item = _item(engine, item_id)
    cues = [Cue(int(start), int(end), str(line)) for start, end, line in data["cues"]]
    kind = data["kind"] if data.get("kind") in ("manual", "auto_caption", "whisper", "user_file") else "user_file"
    content.prepare_analysis(item["language"], [c.text for c in cues])
    with engine.begin() as conn:
        content.save_transcript(conn, item_id, item["language"], kind, "whisper" if kind == "whisper" else "json", cues)
        content.analyze_item(conn, item_id)


def _install_mokuro(cfg: AppConfig, engine: Engine, item_id: int, _name: str, path: Path) -> None:
    from app.services import manga

    item = _item(engine, item_id)
    folder = volume_folder(cfg, item["local_path"])
    if not folder:
        raise BlobError("the volume's pages aren't here")
    read = {str(p.get("img_path")): p for p in json.loads(path.read_text(encoding="utf-8"))["pages"]}
    here = json.loads((folder / "volume.mokuro").read_text(encoding="utf-8"))
    for page in here["pages"]:
        found = read.get(page["img_path"])
        if found:
            page["blocks"], page["ocr"] = found.get("blocks") or [], True
    temporary = folder / "volume.mokuro.tmp"
    temporary.write_text(json.dumps(here, ensure_ascii=False), encoding="utf-8")
    os.replace(temporary, folder / "volume.mokuro")
    with engine.begin() as conn:
        manga.fill_volume(conn, cfg, item_id, item["language"], folder)


INSTALLERS: dict[str, Callable[[AppConfig, Engine, int, str, Path], None]] = {
    "book": _install_book, "transcript": _install_transcript, "mokuro": _install_mokuro,
}


def tidy(cfg: AppConfig, now: float | None = None) -> None:
    """Files put together to be given are made again when asked for; a transfer nobody went on with is let go."""
    now = now or time.time()
    for path in root(cfg).iterdir():
        days = (now - path.stat().st_mtime) / 86400
        if days > (KEEP_PART_DAYS if path.suffix == ".part" else KEEP_MADE_DAYS):
            path.unlink(missing_ok=True)


# ------------------------------------------------------------------ through a shared folder
#
# lingo-sync/<device>/files/ (only that device writes there):
#   salt               random bytes; with a passphrase, the keys for what this device puts there come from both
#   wants              the hashes this device wants
#   <name>.<00000>     a file another device wants, in parts of 4 MB, there until nobody wants it any more
# With a passphrase the parts and the list are sealed (AES-256-GCM) and a file's name there doesn't give away its hash.

PART = 4 * 1024 * 1024
FOLDER_LIMIT = 300 * 1024 * 1024  # a larger file waits for the Wi-Fi
FOLDER_PER_SYNC = 64 * 1024 * 1024  # put there at most, each time
PART_NAME = re.compile(r"^([0-9a-f]{64})\.(\d{5})$")


class _Shelf:
    """One device's files/ folder: how things in it are named and sealed."""

    def __init__(self, folder: Path, passphrase: str | None) -> None:
        self.folder, self.keys = folder, None
        if passphrase:
            from app.sync.bundle import ITERATIONS

            keys = hashlib.pbkdf2_hmac("sha256", passphrase.encode("utf-8"), (folder / "salt").read_bytes(), ITERATIONS, 64)
            self.keys = keys[:32], keys[32:]

    def name(self, sha: str) -> str:
        return hmac.new(self.keys[1], sha.encode(), hashlib.sha256).hexdigest() if self.keys else sha

    def write(self, name: str, data: bytes) -> None:
        if self.keys:
            from cryptography.hazmat.primitives.ciphers.aead import AESGCM

            nonce = os.urandom(12)
            data = nonce + AESGCM(self.keys[0]).encrypt(nonce, data, name.encode())
        temporary = self.folder / f".{name}.tmp"
        temporary.write_bytes(data)
        os.replace(temporary, self.folder / name)

    def read(self, name: str) -> bytes | None:
        """None when it isn't there, or not whole yet."""
        try:
            data = (self.folder / name).read_bytes()
            if self.keys:
                from cryptography.hazmat.primitives.ciphers.aead import AESGCM

                data = AESGCM(self.keys[0]).decrypt(data[:12], data[12:], name.encode())
            return data
        except Exception:  # noqa: BLE001 - missing, still being copied in, or another passphrase
            return None

    def wants(self) -> set[str]:
        try:
            listed = json.loads(self.read("wants") or b"[]")
        except ValueError:
            return set()
        return {s for s in listed if isinstance(s, str) and SHA.match(s)} if isinstance(listed, list) else set()


def sync_folder(cfg: AppConfig, engine: Engine, folder: Path, me: str, passphrase: str | None = None) -> dict[str, int]:
    """Take from the folder what this device wants, say what it still wants, and put there what others want."""
    from app.sync.folder import FOLDER

    base = Path(folder) / FOLDER
    mine_at = base / me / "files"
    mine_at.mkdir(parents=True, exist_ok=True)
    if not (mine_at / "salt").exists():
        (mine_at / "salt").write_bytes(os.urandom(16))
    mine = _Shelf(mine_at, passphrase)
    others: list[_Shelf] = []
    for path in sorted(base.glob("*/files")):
        if path != mine_at and (path / "salt").is_file():
            try:
                others.append(_Shelf(path, passphrase))
            except OSError:
                continue
    taken = 0
    for want in wanted(cfg, engine):
        for shelf in others:
            have, name = want["have"], shelf.name(want["sha256"])
            while have < want["bytes"]:
                data = shelf.read(f"{name}.{have // PART:05d}")
                if data is None or len(data) != min(PART, want["bytes"] - have // PART * PART):
                    break
                data = data[have % PART :]  # some of this part came another way
                try:
                    for at in range(0, len(data), CHUNK):
                        have = take_chunk(cfg, engine, want["sha256"], have, data[at : at + CHUNK])["received"]
                except BlobError as exc:
                    log.warning("a file in the sync folder: %s", exc)
                    break
            if have >= want["bytes"]:
                taken += 1
                break
    still = sorted(w["sha256"] for w in wanted(cfg, engine) if w["bytes"] <= FOLDER_LIMIT)
    if mine.wants() != set(still) or not (mine_at / "wants").exists():
        mine.write("wants", json.dumps(still).encode())

    given, room = 0, FOLDER_PER_SYNC
    asked = {mine.name(sha): sha for shelf in others for sha in shelf.wants()}
    for name, sha in asked.items():
        if any((shelf.folder / f"{shelf.name(sha)}.00000").exists() for shelf in others):
            continue  # another device is giving it
        try:
            path = locate(cfg, engine, sha)
        except BlobError:
            continue
        if path is None or path.stat().st_size > FOLDER_LIMIT:
            continue
        with path.open("rb") as fh:
            for index in range((path.stat().st_size + PART - 1) // PART):
                if (mine_at / f"{name}.{index:05d}").exists():
                    continue
                if room <= 0:
                    break
                fh.seek(index * PART)
                data = fh.read(PART)
                mine.write(f"{name}.{index:05d}", data)
                room -= len(data)
                given += 1
    for path in mine_at.iterdir():
        match = PART_NAME.match(path.name)
        if match and match.group(1) not in asked:
            path.unlink(missing_ok=True)  # everyone who wanted it has it
    return {"files": taken, "parts_put": given}
