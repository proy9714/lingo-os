"""Work one device asks another to do (docs/PEERS.md, phase F).

A phone can't run Whisper or mokuro. It asks: a row of `work_requests` (the item, what's wanted, who asked) that
travels with the next sync, however that goes. A computer that can do it writes a claim (`work_claims`), does it with
the tools it already has, through the ordinary jobs, and lists the result (app/sync/blobs.py): the text comes back
like any other change.

* Only the kinds below are ever taken, and only for what the item itself names: the YouTube video, the episode's
  audio, the volume's pages. A request carries no address, path or command.
* Claims are written by the one device they name, so they never conflict. When two computers take the same request
  before hearing of each other, the earlier claim wins and the other lets go of its own.
* One at a time, a number a day. A computer without the tool says so and waits: nothing is installed or downloaded.
"""

from __future__ import annotations

import ipaddress
import json
import logging
import platform
import re
import socket
import threading
import time
from typing import Any
from urllib.parse import urlparse

from sqlalchemy import Connection, Engine, text

from app.config import AppConfig
from app.db import settings_store
from app.db.seed import hub_device_id
from app.timeutil import to_iso, utc_now

log = logging.getLogger("lingo.work")

TRANSCRIBE, MANGA_OCR = "transcribe", "manga-ocr"
JOBS = {TRANSCRIBE: "transcribe", MANGA_OCR: "ocr_manga"}
RESULT_ROLES = {TRANSCRIBE: ("transcript",), MANGA_OCR: ("book", "mokuro")}
TYPES = {TRANSCRIBE: ("youtube", "video", "audio", "podcast_episode"), MANGA_OCR: ("manga_volume",)}
MAX_SECONDS = 3 * 3600
A_DAY = 20
_ticking = threading.Lock()


class WorkRequestError(ValueError):
    pass


# ------------------------------------------------------------------ asking


def ask(conn: Connection, item_id: int, what: str) -> dict[str, Any]:
    """Ask for it (again, if it failed or was cancelled)."""
    if what not in JOBS:
        raise WorkRequestError("no device can be asked for that")
    kind = conn.execute(text("SELECT type FROM content_items WHERE id = :i"), {"i": item_id}).scalar()
    if kind is None:
        raise LookupError("no such item")
    if kind not in TYPES[what]:
        raise WorkRequestError("this item has nothing to transcribe" if what == TRANSCRIBE else "only manga pages can be read this way")
    current = next((r for r in listed(conn, item_id) if r["what"] == what), None)
    if current and current["status"] in ("waiting", "working"):
        return current
    conn.execute(
        text(
            "INSERT INTO work_requests (content_item_id, what, attempt, asked_by, asked_at) "
            "VALUES (:i, :w, 1, (SELECT device FROM sync_clock WHERE id = 1), :t) ON CONFLICT(content_item_id, what) DO UPDATE SET "
            "attempt = work_requests.attempt + 1, asked_by = excluded.asked_by, asked_at = excluded.asked_at, cancelled_at = NULL"
        ),
        {"i": item_id, "w": what, "t": to_iso(utc_now())},
    )
    return next(r for r in listed(conn, item_id) if r["what"] == what)


def _request(conn: Connection, request_id: int) -> dict[str, Any]:
    found = next((r for r in listed(conn) if r["id"] == request_id), None)
    if not found:
        raise LookupError("no such request")
    return found


def cancel(conn: Connection, request_id: int) -> dict[str, Any]:
    if _request(conn, request_id)["status"] in ("waiting", "working"):
        conn.execute(text("UPDATE work_requests SET cancelled_at = :t WHERE id = :i"), {"t": to_iso(utc_now()), "i": request_id})
    return _request(conn, request_id)


def retry(conn: Connection, request_id: int) -> dict[str, Any]:
    row = _request(conn, request_id)
    return ask(conn, row["item_id"], row["what"])


def status_of(cancelled: bool, claims: list[dict[str, Any]]) -> tuple[str, str | None, str | None]:
    """(status, a sentence about it, the device it's about) from a request's claims. local/work-requests.ts has the
    same rule."""
    by = lambda state: sorted((c for c in claims if c["state"] == state), key=lambda c: c["claimed"])  # noqa: E731
    if by("done"):
        return "done", None, by("done")[0]["device"]
    if cancelled:
        return "cancelled", None, None
    if by("taken"):
        return "working", None, by("taken")[0]["device"]
    if by("failed"):
        return "failed", by("failed")[-1]["error"], by("failed")[-1]["device"]
    if by("blocked"):
        return "waiting", by("blocked")[0]["error"], by("blocked")[0]["device"]
    return "waiting", None, None


def _claims(conn: Connection) -> dict[tuple[int, str, int], list[dict[str, Any]]]:
    out: dict[tuple[int, str, int], list[dict[str, Any]]] = {}
    for row in conn.execute(
        text("SELECT id, content_item_id, what, attempt, device, claimed, state, error, job_id FROM work_claims")
    ):
        claim = dict(zip(("id", "item_id", "what", "attempt", "device", "claimed", "state", "error", "job_id"), row))
        out.setdefault((claim["item_id"], claim["what"], claim["attempt"]), []).append(claim)
    return out


def listed(conn: Connection, item_id: int | None = None) -> list[dict[str, Any]]:
    """The requests, newest first, each with how it stands."""
    names = {d: n for d, n in conn.execute(text("SELECT device, name FROM device_abilities"))}
    claims = _claims(conn)
    out = []
    for row in conn.execute(
        text(
            "SELECT r.id, r.content_item_id, r.what, r.attempt, r.asked_at, r.cancelled_at, ci.title, ci.type, ci.language_code "
            "FROM work_requests r JOIN content_items ci ON ci.id = r.content_item_id WHERE :i IS NULL OR r.content_item_id = :i "
            "ORDER BY r.asked_at DESC, r.id DESC"
        ),
        {"i": item_id},
    ):
        status, note, device = status_of(row[5] is not None, claims.get((row[1], row[2], row[3]), []))
        out.append({
            "id": row[0], "item_id": row[1], "what": row[2], "asked_at": row[4], "title": row[6], "type": row[7], "language": row[8],
            "status": status, "note": note, "device": names.get(device) if device else None,
        })
    return out


def abilities(conn: Connection) -> dict[str, dict[str, Any]]:
    """For each kind of work: how many computers there are, whether one can do it, and why not."""
    known = [json.loads(a) for (a,) in conn.execute(text("SELECT abilities_json FROM device_abilities ORDER BY device"))]
    out = {}
    for what in JOBS:
        each = [a[what] for a in known if isinstance(a.get(what), dict)]
        ready = any(a.get("ready") for a in each)
        out[what] = {"computers": len(known), "ready": ready, "why": None if ready else next((a.get("why") for a in each if a.get("why")), None)}
    return out


# ------------------------------------------------------------------ what this computer can do


def own_abilities(cfg: AppConfig, conn: Connection) -> dict[str, dict[str, Any]]:
    from app.ingest import whisper
    from app.services.manga import mokuro_available

    size = settings_store.get(conn, whisper.SETTING) or "base"
    why = None
    if size not in whisper.MODELS:
        why = "Transcription is turned off on the computer: choose a model in Settings there."
    elif not whisper.model_ready(cfg, size):
        why = "The computer hasn't downloaded its speech model yet: download it in Settings there."
    ocr = mokuro_available()
    return {
        TRANSCRIBE: {"ready": why is None, "why": why},
        MANGA_OCR: {"ready": ocr, "why": None if ocr else "The computer doesn't have mokuro, the tool that reads manga pages."},
    }


def register_abilities(cfg: AppConfig, conn: Connection, me: str) -> dict[str, dict[str, Any]]:
    """Say what this computer can do; written only when that changed, so a quiet computer has nothing to sync."""
    mine = own_abilities(cfg, conn)
    machine = hub_device_id(cfg.data_dir)
    row = {"d": me, "m": machine, "n": platform.node() or "Computer", "a": json.dumps(mine, sort_keys=True)}
    known = conn.execute(text("SELECT machine, name, abilities_json FROM device_abilities WHERE device = :d"), {"d": me}).first()
    if known is None or tuple(known) != (row["m"], row["n"], row["a"]):
        conn.execute(
            text(
                "INSERT INTO device_abilities (device, machine, name, abilities_json, updated_at) VALUES (:d, :m, :n, :a, :t) "
                "ON CONFLICT(device) DO UPDATE SET machine = excluded.machine, name = excluded.name, "
                "abilities_json = excluded.abilities_json, updated_at = excluded.updated_at"
            ),
            {**row, "t": to_iso(utc_now())},
        )
    # a restored backup gave this computer a new name in the log: it isn't two computers
    if conn.execute(text("SELECT 1 FROM device_abilities WHERE machine = :m AND device <> :d"), row).first():
        conn.execute(text("DELETE FROM device_abilities WHERE machine = :m AND device <> :d"), row)
    return mine


# ------------------------------------------------------------------ doing it


def _stamp(conn: Connection) -> str:
    millis, counter, device = conn.execute(text("SELECT millis, counter, device FROM sync_clock WHERE id = 1")).one()
    now = int(time.time() * 1000)
    return f"{now:016d}-0000-{device}" if now > millis else f"{millis:016d}-{counter:04d}-{device}"


def _claim(conn: Connection, request: dict[str, Any], me: str, state: str, error: str | None = None, job: int | None = None) -> None:
    """This computer's own word on a request. Nothing is written when it said the same already."""
    conn.execute(
        text(
            "INSERT INTO work_claims (content_item_id, what, attempt, device, claimed, state, error, updated_at, job_id) "
            "VALUES (:i, :w, :a, :d, :c, :s, :e, :t, :j) ON CONFLICT(content_item_id, what, attempt, device) DO UPDATE SET "
            "claimed = CASE WHEN work_claims.state = 'taken' THEN work_claims.claimed ELSE excluded.claimed END, state = excluded.state, "
            "error = excluded.error, updated_at = excluded.updated_at, job_id = COALESCE(excluded.job_id, work_claims.job_id) "
            "WHERE work_claims.state <> excluded.state OR work_claims.error IS NOT excluded.error OR excluded.job_id IS NOT NULL"
        ),
        {
            "i": request["item_id"], "w": request["what"], "a": request["attempt"], "d": me, "c": _stamp(conn), "s": state,
            "e": error[:300] if error else None, "t": to_iso(utc_now()), "j": job,
        },
    )


def _open_requests(conn: Connection) -> list[dict[str, Any]]:
    rows = conn.execute(
        text(
            "SELECT r.content_item_id, r.what, r.attempt, r.asked_by, r.cancelled_at, ci.type, ci.source, ci.external_id, ci.local_path, "
            "ci.duration_sec, ci.metadata_json FROM work_requests r JOIN content_items ci ON ci.id = r.content_item_id ORDER BY r.asked_at, r.id"
        )
    ).all()
    names = ("item_id", "what", "attempt", "asked_by", "cancelled_at", "type", "source", "external_id", "local_path", "duration", "metadata")
    return [{**dict(zip(names, r)), "metadata": json.loads(r[-1] or "{}")} for r in rows]


def _removed_phone(conn: Connection, asked_by: str) -> bool:
    """Asked by a phone whose pairing was ended here (and that didn't pair again)."""
    row = conn.execute(
        text("SELECT COUNT(*), SUM(revoked_at IS NULL) FROM devices WHERE kind = 'android' AND copy_id = :c"), {"c": asked_by}
    ).one()
    return bool(row[0]) and not row[1]


def public_address(url: Any) -> bool:
    """A web address on the internet: a request must not make this computer read from itself or the home network."""
    parsed = urlparse(str(url or ""))
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        return False
    try:
        found = {ipaddress.ip_address(parsed.hostname)}
    except ValueError:
        if parsed.hostname == "localhost" or parsed.hostname.endswith((".localhost", ".local")):
            return False
        try:
            found = {ipaddress.ip_address(info[4][0].split("%")[0]) for info in socket.getaddrinfo(parsed.hostname, None)}
        except (OSError, ValueError):
            return True  # not found just now: fetching it says so
    return all(address.is_global for address in found)


def _has_result(conn: Connection, request: dict[str, Any]) -> bool:
    sql = (
        "SELECT 1 FROM transcripts t JOIN transcript_cues c ON c.transcript_id = t.id WHERE t.content_item_id = :i LIMIT 1"
        if request["what"] == TRANSCRIBE
        else "SELECT 1 FROM manga_pages p JOIN manga_text_blocks b ON b.page_id = p.id WHERE p.content_item_id = :i LIMIT 1"
    )
    return conn.execute(text(sql), {"i": request["item_id"]}).first() is not None


def _judge(cfg: AppConfig, conn: Connection, request: dict[str, Any], mine: dict[str, dict[str, Any]]) -> tuple[str, str | None]:
    """What to do about a request: take, done (it's here already), failed (never possible) or blocked (not now)."""
    if request["type"] not in TYPES[request["what"]]:
        return "failed", "That can't be done for this kind of item."
    if _has_result(conn, request):
        return "done", None
    if request["what"] == TRANSCRIBE:
        if (request["duration"] or 0) > MAX_SECONDS:
            return "failed", "It's longer than 3 hours: too long to transcribe on request."
        if request["type"] == "podcast_episode":
            if not public_address(request["metadata"].get("enclosure_url")):
                return "failed", "The episode names no audio that can be fetched."
        elif request["source"] == "youtube":
            if not re.fullmatch(r"[\w-]{11}", str(request["external_id"] or "")):
                return "failed", "The item doesn't name a YouTube video."
        elif not request["local_path"]:
            return "blocked", "The recording is on another device, not on this computer."
    else:
        from app.sync.blobs import volume_folder

        if volume_folder(cfg, request["local_path"]) is None:
            return "blocked", "Waiting for the volume's pages to reach the computer."
    if not mine[request["what"]]["ready"]:
        return "blocked", mine[request["what"]]["why"]
    today = conn.execute(
        text("SELECT COUNT(*) FROM work_claims WHERE device = (SELECT device FROM sync_clock WHERE id = 1) AND job_id IS NOT NULL AND updated_at > :t"),
        {"t": to_iso(utc_now())[:10]},
    ).scalar()
    if today >= A_DAY:
        return "blocked", f"The computer did {A_DAY} of these today: it goes on tomorrow."
    return "take", None


def tick(cfg: AppConfig, engine: Engine) -> None:
    """Look after the requests: note what finished, let go of what was cancelled or another computer has, take the
    next one. Called when requests arrive and every few seconds while the app runs."""
    with _ticking:
        finished = _settle_own(cfg, engine)
        for request in finished:  # listed first, so the result is there when the request says it's done
            _publish(cfg, engine, request)
            with engine.begin() as conn:
                _claim(conn, request, request["device"], "done")
        _take_next(cfg, engine)


def _publish(cfg: AppConfig, engine: Engine, request: dict[str, Any]) -> None:
    from app.sync import blobs

    try:
        blobs.publish(cfg, engine, request["item_id"], RESULT_ROLES[request["what"]])
    except OSError as exc:  # listed later by blobs.list_own
        log.warning("couldn't list the result for item %s: %s", request["item_id"], exc)


def _settle_own(cfg: AppConfig, engine: Engine) -> list[dict[str, Any]]:
    """Bring this computer's claims up to date with its jobs; returns the ones whose work is done."""
    from app.jobs.runner import ASKED, enqueue

    finished = []
    with engine.begin() as conn:
        me = str(conn.execute(text("SELECT device FROM sync_clock WHERE id = 1")).scalar())
        register_abilities(cfg, conn, me)
        current = {(r["item_id"], r["what"]): r for r in _open_requests(conn)}
        for (item_id, what, attempt), claims in _claims(conn).items():
            own = next((c for c in claims if c["device"] == me and c["state"] == "taken"), None)
            if own is None or what not in JOBS:
                continue
            request = current.get((item_id, what))
            job = conn.execute(text("SELECT status, error FROM jobs WHERE id = :j"), {"j": own["job_id"]}).first()
            if job and job[0] == "done":  # even if it was taken back meanwhile: it's here now
                finished.append(own)
                continue
            lost = any(c["state"] == "done" or (c["state"] == "taken" and c["claimed"] < own["claimed"]) for c in claims if c is not own)
            if request is None or request["cancelled_at"] or request["attempt"] != attempt or lost:
                conn.execute(
                    text("UPDATE jobs SET status = 'cancelled' WHERE id = :j AND status IN ('queued', 'running')"), {"j": own["job_id"]}
                )
                _claim(conn, own, me, "dropped")
            elif job is None:  # the jobs were cleared, or a backup was restored
                _claim(conn, own, me, "taken", job=enqueue(conn, JOBS[what], {"item_id": item_id}, dedupe=False, priority=ASKED))
            elif job[0] == "failed":
                _claim(conn, own, me, "failed", job[1] or "It didn't work on the computer.")
            elif job[0] == "cancelled":
                _claim(conn, own, me, "failed", "It was stopped on the computer.")
    return finished


def _take_next(cfg: AppConfig, engine: Engine) -> None:
    from app.jobs.runner import ASKED, enqueue

    here_already = []
    with engine.begin() as conn:
        me = str(conn.execute(text("SELECT device FROM sync_clock WHERE id = 1")).scalar())
        claims = _claims(conn)
        busy = any(c["device"] == me and c["state"] == "taken" for each in claims.values() for c in each)
        mine = own_abilities(cfg, conn)
        for request in _open_requests(conn):
            if request["cancelled_at"] or request["what"] not in JOBS or _removed_phone(conn, request["asked_by"]):
                continue
            made = claims.get((request["item_id"], request["what"], request["attempt"]), [])
            if any(c["state"] in ("taken", "done", "failed") for c in made):
                continue
            verdict, why = _judge(cfg, conn, request, mine)
            if verdict == "done":
                here_already.append({**request, "device": me})
            elif verdict != "take":
                _claim(conn, request, me, verdict, why)
            elif not busy:
                busy = True  # one at a time
                job = enqueue(conn, JOBS[request["what"]], {"item_id": request["item_id"]}, dedupe=False, priority=ASKED)
                _claim(conn, request, me, "taken", job=job)
    for request in here_already:
        _publish(cfg, engine, request)
        with engine.begin() as conn:
            _claim(conn, request, request["device"], "done")


EVERY_SECONDS = 15


def watch(cfg: AppConfig, engine: Engine, stop: threading.Event, every: int = EVERY_SECONDS) -> None:
    """In the running app: keep the requests going, and list the files this computer has for its other devices."""
    from app.sync import blobs

    skip: set[tuple[int, str]] = set()
    rounds = 0
    while not stop.is_set():
        try:
            tick(cfg, engine)
            if rounds % 4 == 0:
                blobs.list_own(cfg, engine, 10, skip)
            if rounds % 1000 == 0:
                blobs.tidy(cfg)
        except Exception as exc:  # noqa: BLE001 - a busy database or an unreadable file: tried again next time
            log.warning("requests from other devices: %s", exc)
        rounds += 1
        stop.wait(every)
