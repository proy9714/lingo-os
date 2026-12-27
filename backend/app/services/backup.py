"""Back everything up to one file, on a schedule or when asked, and restore it on this or another computer.

A backup (`.lingo`, a zip) holds what can't be got back otherwise: the database (a consistent snapshot: words,
progress, history, settings, paired phones), your library (books, manga, your own media), recordings, reports,
imported CSVs, and this computer's identity (data/device.json), so paired phones keep working after a restore.

Left out, because the app gets them again on its own: dictionaries and language models (downloaded again for every
added language after a restore), caches. API keys (.env) stay out too: they're secrets, paste them again in Settings.

Automatic backups (docs/SYNC.md, phase 7): every `every_hours` (a day unless you change it in Settings → Backups)
the running app writes one to the folder you chose (data/backups unless you choose another) and keeps the newest
`keep` of this computer's, deleting older ones of its own only. The schedule and the folder are this computer's own
settings (`backup.*`, never synced): every device has its own.

Restoring first saves the current data as a backup in data/backups, then copies the backup's database into the live
one with SQLite's backup API (no restart needed), brings it up to this version's schema, and replaces the files: the
app is then exactly as it was when the backup was made. From then on this computer's changes carry a new name in the
change log, so another device that kept changes made after the backup sends them back at the next sync (nothing done
elsewhere is lost); restore the backup on every device to take them all back.
"""

from __future__ import annotations

import json
import re
import shutil
import sqlite3
import tempfile
import time
import zipfile
from pathlib import Path
from datetime import datetime, timedelta
from typing import Any

from sqlalchemy import Connection, Engine, text

from app import __version__
from app.config import AppConfig
from app.db import settings_store
from app.timeutil import from_iso, to_iso, utc_now

FORMAT = 1
SUFFIX = ".lingo"
FOLDERS = ("library", "recordings", "reports", "imports", "inbox")  # under the data folder
FILES = ("device.json",)
MAX_BYTES = 8 * 1024**3  # refuse anything larger uncompressed (a zip bomb, or the wrong file)
KIND = "computer"  # a phone's backups say "phone" (frontend/src/local/backup.ts): each restores only on its own kind

SCHEDULE = "backup.auto"  # {"every_hours", "folder", "keep"}: this device's own (never synced)
LAST = "backup.last"  # how the last automatic backup went
DEFAULTS: dict[str, Any] = {"every_hours": 24, "folder": None, "keep": 10}
EVERY_CHOICES = (0, 1, 6, 12, 24, 72, 168)  # hours; 0 = off
CHECK_SECONDS = 600  # how often the running app looks whether one is due
PART = ".part"  # a backup still being written; it gets its real name when it's whole
PART_LEFT_SECONDS = 3600  # one not written to for this long was interrupted (the app was closed, say)


class BackupError(ValueError):
    pass


def _snapshot(cfg: AppConfig, target: Path) -> None:
    """A consistent copy of the live database, even while the app writes to it."""
    source = sqlite3.connect(cfg.db_path)
    try:
        dest = sqlite3.connect(target)
        try:
            source.backup(dest)
        finally:
            dest.close()
    finally:
        source.close()


def _summary(db: Path) -> dict[str, Any]:
    con = sqlite3.connect(f"file:{db.as_posix()}?mode=ro", uri=True)
    try:
        def count(sql: str) -> int:
            try:
                return int(con.execute(sql).fetchone()[0])
            except sqlite3.Error:
                return 0

        try:
            languages = [r[0] for r in con.execute("SELECT code FROM languages WHERE enabled = 1 ORDER BY position")]
        except sqlite3.Error:
            languages = []
        return {
            "languages": languages,
            "words": count("SELECT COUNT(*) FROM user_words"),
            "sessions": count("SELECT COUNT(*) FROM activity_sessions"),
            "items": count("SELECT COUNT(*) FROM content_items"),
        }
    finally:
        con.close()


def _device(cfg: AppConfig) -> str:
    from app.db.seed import hub_device_id

    return hub_device_id(cfg.data_dir)


def file_name(cfg: AppConfig, note: str = "") -> str:
    """lingo-os-2026-12-05-0930-computer-7KQ2MZ.lingo: when (this computer's time), what and whose, so backups sort by
    date and devices sharing one folder only ever tidy up their own."""
    stamp = datetime.now().astimezone().strftime("%Y-%m-%d-%H%M%S")
    return f"lingo-os-{stamp}{('-' + note) if note else ''}-{KIND}-{_device(cfg)[-6:]}{SUFFIX}"


def export(cfg: AppConfig, target: Path | None = None) -> Path:
    """Write a backup file and return its path (in data/backups unless `target` is given)."""
    target = target or cfg.data_dir / "backups" / file_name(cfg)
    target.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory() as tmp:
        db = Path(tmp) / "lingo.db"
        _snapshot(cfg, db)
        manifest = {"format": FORMAT, "app": "Lingo OS", "app_version": __version__, "created_at": to_iso(utc_now()),
                    "kind": KIND, "device": _device(cfg), **_summary(db)}
        partial = target.with_name(target.name + PART)
        try:
            _write(cfg, partial, db, manifest)
            partial.replace(target)
        except BaseException:
            partial.unlink(missing_ok=True)  # half a backup is of no use
            raise
    return target


def _write(cfg: AppConfig, target: Path, db: Path, manifest: dict[str, Any]) -> None:
    with zipfile.ZipFile(target, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=6) as zf:
        zf.writestr("manifest.json", json.dumps(manifest, indent=2, ensure_ascii=False))
        zf.write(db, "lingo.db")
        for name in FILES:
            if (cfg.data_dir / name).is_file():
                zf.write(cfg.data_dir / name, f"files/{name}")
        for folder in FOLDERS:
            root = cfg.data_dir / folder
            if not root.is_dir():
                continue
            for path in sorted(root.rglob("*")):
                if path.is_file():
                    zf.write(path, f"files/{folder}/{path.relative_to(root).as_posix()}")


def inspect(path: Path) -> dict[str, Any]:
    """What a backup holds, or BackupError saying why it can't be used."""
    try:
        with zipfile.ZipFile(path) as zf:
            names = set(zf.namelist())
            if "manifest.json" not in names or "lingo.db" not in names:
                raise BackupError("That isn't a Lingo OS backup (it has no manifest or database).")
            if sum(i.file_size for i in zf.infolist()) > MAX_BYTES:
                raise BackupError("That backup is too large to restore.")
            for name in names:
                if name.startswith(("/", "\\")) or ".." in Path(name).parts:
                    raise BackupError("That backup contains unsafe file paths.")
            manifest = json.loads(zf.read("manifest.json"))
    except zipfile.BadZipFile as exc:
        raise BackupError("That file isn't a Lingo OS backup (not a zip file).") from exc
    if manifest.get("app") != "Lingo OS" or not isinstance(manifest.get("format"), int):
        raise BackupError("That isn't a Lingo OS backup.")
    if manifest["format"] > FORMAT:
        raise BackupError("That backup comes from a newer Lingo OS: update this one first.")
    return manifest


def check_kind(manifest: dict[str, Any]) -> None:
    if manifest.get("kind", KIND) != KIND:
        raise BackupError("That's a backup of a phone: restore it in the phone app (its sync screen → Backups).")


def restore(cfg: AppConfig, engine: Engine, path: Path) -> dict[str, Any]:
    """Replace this computer's data with a backup's. The current data is saved as a backup first."""
    from app.config import forget_added_languages
    from app.db import migrate
    from app.db.seed import seed
    from app.engine.profile import sync_baselines

    manifest = inspect(path)
    check_kind(manifest)
    with engine.connect() as conn:
        running = conn.execute(text("SELECT COUNT(*) FROM jobs WHERE status = 'running'")).scalar()
    if running:
        raise BackupError("Something is running in the background (a download or a search): try again in a minute.")
    safety = export(cfg, cfg.data_dir / "backups" / file_name(cfg, "before-restore"))  # in case this wasn't it
    with tempfile.TemporaryDirectory() as tmp:
        tmp_dir = Path(tmp)
        with zipfile.ZipFile(path) as zf:
            zf.extractall(tmp_dir)
        incoming = tmp_dir / "lingo.db"
        check = sqlite3.connect(incoming)
        try:
            if check.execute("PRAGMA integrity_check").fetchone()[0] != "ok":
                raise BackupError("The backup's database is damaged.")
        finally:
            check.close()
        migrate.apply_migrations(incoming, "main")  # a backup from an older version: bring it up to date first
        engine.dispose()  # no pooled connection keeps the old pages
        source, dest = sqlite3.connect(incoming), sqlite3.connect(cfg.db_path)
        try:
            source.backup(dest)
        finally:
            source.close()
            dest.close()
        engine.dispose()
        files = tmp_dir / "files"
        for folder in FOLDERS:
            current = cfg.data_dir / folder
            if current.exists():
                shutil.rmtree(current)
            if (files / folder).is_dir():
                shutil.copytree(files / folder, current)
        for name in FILES:
            if (files / name).is_file():
                shutil.copy2(files / name, cfg.data_dir / name)
    from app.db.seed import new_log_device

    new_log_device(cfg.data_dir)  # see the module's docstring
    with engine.begin() as conn:
        seed(conn, cfg)
    with engine.begin() as conn:
        sync_baselines(conn, cfg, only_missing=True)  # what the backup had stays as it was
    forget_added_languages()
    _forget_in_memory()
    downloads = _download_missing(cfg, engine)
    return {"restored": True, "manifest": manifest, "previous_data": str(safety), "downloading": downloads}


def _forget_in_memory() -> None:
    """Orders, tastes and trusted phones the running app worked out from the data it had before."""
    from app.services import recommend, taste
    from app.sync.listener import forget_device

    recommend.invalidate()
    taste.invalidate()
    taste._VECTORS.clear()  # noqa: SLF001 - keyed by item ids, which the restored data gives out afresh
    forget_device(None)


def _download_missing(cfg: AppConfig, engine: Engine) -> list[str]:
    """Dictionaries and models aren't in a backup: get them for every language that needs them."""
    from app.db.engine import make_engine
    from app.jobs.runner import enqueue
    from app.services.languages import added_codes, dictionaries_of, install_job, model_ready

    started = []
    dict_engine = make_engine(cfg.dict_db_path)
    try:
        with engine.begin() as conn, dict_engine.connect() as dict_conn:
            for code in added_codes(conn):
                if model_ready(cfg, code) and dictionaries_of(dict_conn, code):
                    continue
                job = install_job(conn, code)
                if not (job and job["status"] in ("queued", "running")):
                    enqueue(conn, "install_language", {"code": code, "variant": None}, dedupe=False)
                started.append(code)
    finally:
        dict_engine.dispose()
    return started


# ------------------------------------------------------------------ automatic backups (docs/SYNC.md, phase 7)


def schedule(conn: Connection, cfg: AppConfig) -> dict[str, Any]:
    saved = settings_store.get(conn, SCHEDULE) or {}
    out = {**DEFAULTS, **{k: v for k, v in saved.items() if k in DEFAULTS}}
    out["default_folder"] = str(cfg.data_dir / "backups")
    out["folder_used"] = str(folder(conn, cfg))
    out["last"] = settings_store.get(conn, LAST)
    out["next_at"] = _next_at(out)
    return out


def set_schedule(conn: Connection, cfg: AppConfig, *, every_hours: int | None = None, folder_path: str | None = None,
                 keep: int | None = None, reset_folder: bool = False) -> dict[str, Any]:
    saved = {**DEFAULTS, **(settings_store.get(conn, SCHEDULE) or {})}
    if every_hours is not None:
        if every_hours not in EVERY_CHOICES:
            raise BackupError(f"every_hours is one of {', '.join(map(str, EVERY_CHOICES))} (0 turns it off)")
        saved["every_hours"] = every_hours
    if keep is not None:
        if not 1 <= keep <= 365:
            raise BackupError("keep between 1 and 365 backups")
        saved["keep"] = keep
    if reset_folder:
        saved["folder"] = None
    elif folder_path is not None:
        saved["folder"] = str(_usable_folder(folder_path))
    settings_store.put(conn, SCHEDULE, {k: saved[k] for k in DEFAULTS})
    return schedule(conn, cfg)


def _usable_folder(raw: str) -> Path:
    path = Path(raw.strip().strip('"')).expanduser()
    if not path.is_absolute():
        raise BackupError("give the folder's full path, such as D:\\Backups\\Lingo OS")
    try:
        path.mkdir(parents=True, exist_ok=True)
        probe = path / ".lingo-write-test"
        probe.write_bytes(b"ok")
        probe.unlink()
    except OSError as exc:
        raise BackupError(f"can't write to {path}: {exc.strerror or exc}") from exc
    return path


def folder(conn: Connection, cfg: AppConfig) -> Path:
    chosen = (settings_store.get(conn, SCHEDULE) or {}).get("folder")
    return Path(chosen) if chosen else cfg.data_dir / "backups"


def _next_at(plan: dict[str, Any]) -> str | None:
    if not plan["every_hours"]:
        return None
    last = plan.get("last") or {}
    if not last.get("ok_at"):
        return to_iso(utc_now())
    return to_iso(from_iso(last["ok_at"]) + timedelta(hours=plan["every_hours"]))


def due(conn: Connection, cfg: AppConfig) -> bool:
    plan = schedule(conn, cfg)
    return bool(plan["next_at"]) and from_iso(plan["next_at"]) <= utc_now()


def own_backups(target: Path, cfg: AppConfig) -> list[Path]:
    """This computer's backups in a folder (not a phone's, not another computer's), oldest first."""
    mine = re.compile(rf"^lingo-os-\d{{4}}-\d{{2}}-\d{{2}}-\d{{6}}-{KIND}-{re.escape(_device(cfg)[-6:])}{re.escape(SUFFIX)}$")
    return sorted(p for p in target.glob(f"lingo-os-*{SUFFIX}") if mine.match(p.name))


def clear_interrupted(target: Path, cfg: AppConfig) -> int:
    """Delete what this computer's interrupted backups left in a folder; one being written now is left alone."""
    mine = re.compile(rf"^lingo-os-.+-{KIND}-{re.escape(_device(cfg)[-6:])}{re.escape(SUFFIX + PART)}$")
    cleared = 0
    for path in target.glob(f"lingo-os-*{SUFFIX}{PART}"):
        try:
            if mine.match(path.name) and time.time() - path.stat().st_mtime > PART_LEFT_SECONDS:
                path.unlink()
                cleared += 1
        except OSError:  # still open somewhere, or gone already
            continue
    return cleared


def run(cfg: AppConfig, engine: Engine, *, force: bool = False) -> dict[str, Any] | None:
    """Back up now if one is due (or `force`), into the chosen folder, and tidy up this computer's older ones there.
    Returns how it went, or None when none was due."""
    with engine.connect() as conn:
        plan = schedule(conn, cfg)
        wanted = force or due(conn, cfg)
    for where in {Path(plan["folder_used"]), cfg.data_dir / "backups"}:
        clear_interrupted(where, cfg)
    if not wanted:
        return None
    last = dict(plan.get("last") or {})
    at = to_iso(utc_now())
    try:
        target = folder_path = Path(plan["folder_used"])
        folder_path.mkdir(parents=True, exist_ok=True)
        target = export(cfg, folder_path / file_name(cfg))
        removed = [p.name for p in own_backups(folder_path, cfg)[: -int(plan["keep"])]]
        for name in removed:
            (folder_path / name).unlink(missing_ok=True)
        last.update({"at": at, "ok": True, "ok_at": at, "path": str(target), "bytes": target.stat().st_size,
                     "removed": len(removed), "error": None})
    except (OSError, sqlite3.Error, BackupError) as exc:
        last.update({"at": at, "ok": False, "error": f"couldn't back up to {plan['folder_used']}: {exc}"})
    with engine.begin() as conn:
        settings_store.put(conn, LAST, last)
    return last


def watch(cfg: AppConfig, engine: Engine, stop: Any, every: int = CHECK_SECONDS) -> None:
    """In the running app: back up whenever one is due, until `stop` (an Event) is set."""
    import logging

    log = logging.getLogger("lingo.backup")
    stop.wait(60)  # let the app start first
    while not stop.is_set():
        try:
            result = run(cfg, engine)
            if result and not result["ok"]:
                log.warning("%s", result["error"])
        except Exception as exc:  # noqa: BLE001 - tried again at the next check
            log.warning("automatic backup: %s", exc)
        stop.wait(every)


def listing(conn: Connection, cfg: AppConfig) -> list[dict[str, Any]]:
    """The backups in the chosen folder and in data/backups, newest first, with what each holds."""
    seen: dict[Path, dict[str, Any]] = {}
    for where in dict.fromkeys([folder(conn, cfg), cfg.data_dir / "backups"]):
        if not where.is_dir():
            continue
        for path in where.glob(f"*{SUFFIX}"):
            try:
                manifest = inspect(path)
                info = {"kind": manifest.get("kind", KIND), "created_at": manifest.get("created_at"),
                        "app_version": manifest.get("app_version"), "languages": manifest.get("languages") or [],
                        "words": manifest.get("words"), "sessions": manifest.get("sessions"), "error": None}
            except (BackupError, OSError, ValueError) as exc:
                info = {"kind": None, "created_at": None, "error": str(exc)}
            seen[path.resolve()] = {"name": path.name, "path": str(path), "folder": str(where), "bytes": path.stat().st_size,
                                    "mine": path in own_backups(where, cfg), **info}
    return sorted(seen.values(), key=lambda b: b.get("created_at") or "", reverse=True)


def find(conn: Connection, cfg: AppConfig, path: str) -> Path:
    """A backup `listing` shows (restoring takes no other path from the app)."""
    for found in listing(conn, cfg):
        if found["path"] == path:
            return Path(found["path"])
    raise BackupError("That backup isn't in your backup folder any more.")
