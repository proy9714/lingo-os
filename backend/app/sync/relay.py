"""Syncing through a relay with a sync account (docs/SYNC.md, phase 7). Optional: everything else works without it.

The same steps as a shared folder (folder.py), with the relay as the folder: read the blobs stored since the last
sync (all of them in clock order), then store one with what the relay lacks. A device keeps, in its local settings
(`sync.relay*`, never synced): the relay's address, the account's keys (never the passphrase), the number of the last
blob it read, and what the relay holds.
"""

from __future__ import annotations

import json
import urllib.error
import urllib.request
from collections.abc import Callable
from datetime import UTC, datetime
from typing import Any

from sqlalchemy import Connection, Engine

from app.db import settings_store
from app.sync import bundle, changelog
from app.sync.accounts import AccountError, Keys, derive
from app.sync.crypto import b64d

ACCOUNT = "sync.relay"  # {"url", "name", "account", "auth", "enc"}
STATE = "sync.relay.state"  # {"account", "after", "versions"}
LAST = "sync.relay.last"
PER_BLOB = 20_000

# (method, url, headers, body) -> (status, body): urllib by default; tests may pass their own
Send = Callable[[str, str, dict[str, str], bytes | None], tuple[int, bytes]]


class RelayError(Exception):
    pass


def _urllib(method: str, url: str, headers: dict[str, str], body: bytes | None) -> tuple[int, bytes]:
    request = urllib.request.Request(url, data=body, method=method, headers={"User-Agent": "lingo-os", **headers})
    try:
        with urllib.request.urlopen(request, timeout=120) as response:  # noqa: S310 (an address you chose)
            return response.status, response.read()
    except urllib.error.HTTPError as exc:
        return exc.code, exc.read()
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        raise RelayError(f"can't reach the relay: {getattr(exc, 'reason', exc)}") from exc


class Relay:
    def __init__(self, url: str, keys: Keys, send: Send | None = None) -> None:
        self.base = url.rstrip("/") + "/relay/v1"
        self.keys = keys
        self.send = send or _urllib

    def call(self, method: str, path: str, body: bytes | None = None, headers: dict[str, str] | None = None) -> Any:
        status, data = self.send(method, self.base + path, {"Authorization": f"Bearer {self.keys.token}", **(headers or {})}, body)
        if status >= 400:
            try:
                detail = json.loads(data).get("detail")
            except ValueError:
                detail = None
            raise RelayError(str(detail or f"the relay answered {status}"))
        return json.loads(data) if data else None

    def sign_in(self, invite: str | None = None) -> dict[str, Any]:
        return self.call("POST", "/accounts", headers={"X-Relay-Invite": invite} if invite else None)

    def blobs(self, after: int) -> tuple[list[tuple[int, bytes]], bool]:
        page = self.call("GET", f"/blobs?after={int(after)}&limit=50")
        return [(int(b["seq"]), b64d(b["data"])) for b in page["blobs"]], bool(page["more"])

    def store(self, blob: bytes) -> int:
        return int(self.call("POST", "/blobs", blob, {"Content-Type": "application/octet-stream"})["seq"])

    def delete(self) -> None:
        self.call("DELETE", "/accounts")


def _carried(entries: list[dict[str, Any]], base: dict[str, str]) -> dict[str, str]:
    out = dict(base)
    for e in entries:
        if e["hlc"] > out.get(e["device"], ""):
            out[e["device"]] = e["hlc"]
    return out


def sync(engine: Engine, relay: Relay) -> dict[str, Any]:
    """One sync with the relay: read what's new there, then store what it lacks. The database is written only between
    the relay's answers, never while waiting for one."""
    with engine.connect() as conn:
        state = settings_store.get(conn, STATE, None) or {}
    if state.get("account") != relay.keys.account or state.get("url") != relay.base:
        state = {"account": relay.keys.account, "url": relay.base, "after": 0, "versions": {}}
    entries: list[dict[str, Any]] = []
    blobs = 0
    while True:
        page, more = relay.blobs(state["after"])
        for seq, blob in page:
            body = relay.keys.open(blob)
            got = [e for e in body.get("entries", []) if isinstance(e, dict) and e.get("hlc")]
            entries.extend(got)
            state["versions"] = _carried(got, state["versions"])
            state["after"] = seq
            blobs += 1
        if not more or not page:
            break
    entries.sort(key=lambda e: str(e["hlc"]))
    with engine.begin() as conn:
        received = changelog.receive(conn, entries) if entries else {"applied": 0, "duplicates": 0, "errors": []}
        settings_store.put(conn, STATE, state)

    sent = 0
    while True:
        with engine.connect() as conn:
            out, more = changelog.missing(conn, state["versions"], limit=PER_BLOB)
            if not out:
                break
            body = {
                "format": bundle.FORMAT, "version": bundle.VERSION, "device": bundle.own_device(conn),
                "made_at": datetime.now(UTC).isoformat(timespec="seconds").replace("+00:00", "Z"),
                "versions": changelog.versions(conn), "entries": out,
            }
        seq = relay.store(relay.keys.seal(body))
        if seq == state["after"] + 1:  # nobody stored one meanwhile: no need to read our own back
            state["after"] = seq
        state["versions"] = _carried(out, state["versions"])
        sent += len(out)
        with engine.begin() as conn:
            settings_store.put(conn, STATE, state)
        if not more:
            break
    return {"read_blobs": blobs, "received": len(entries), "applied": received["applied"],
            "duplicates": received["duplicates"], "errors": received["errors"][:20], "sent": sent}


# ------------------------------------------------------------------ as the app and the command line use it


def sign_in(conn: Connection, url: str, name: str, passphrase: str, *, invite: str | None = None, send: Send | None = None) -> dict[str, Any]:
    """Make the account on the relay (or check the passphrase against it) and keep its keys on this device."""
    if not url.startswith(("https://", "http://")):
        raise RelayError("the relay's address starts with https://")
    try:
        keys = derive(name, passphrase)
    except AccountError as exc:
        raise RelayError(str(exc)) from exc
    answer = Relay(url, keys, send).sign_in(invite)
    settings_store.put(conn, ACCOUNT, {"url": url.rstrip("/"), "name": name.strip(), **keys.stored()})
    return {**status(conn), "created": bool(answer.get("created"))}


def sign_out(conn: Connection) -> None:
    for key in (ACCOUNT, STATE, LAST):
        settings_store.put(conn, key, None)


def status(conn: Connection) -> dict[str, Any]:
    account = settings_store.get(conn, ACCOUNT, None)
    return {
        "signed_in": bool(account), "url": account["url"] if account else None, "name": account["name"] if account else None,
        "last": settings_store.get(conn, LAST, None),
    }


def configured(conn: Connection, send: Send | None = None) -> Relay | None:
    account = settings_store.get(conn, ACCOUNT, None)
    return Relay(account["url"], Keys.from_stored(account), send) if account else None


def sync_configured(cfg: Any, engine: Engine, send: Send | None = None) -> dict[str, Any] | None:
    """Sync with the account this device is signed in to, if any; note how it went; then the work arrivals need."""
    from app.sync.arrivals import after_receive

    with engine.connect() as conn:
        relay = configured(conn, send)
    if relay is None:
        return None
    at = datetime.now(UTC).isoformat(timespec="seconds").replace("+00:00", "Z")
    with engine.connect() as conn:
        before = changelog.versions(conn)
    try:
        result = sync(engine, relay)
        last = {"at": at, "ok": True, "applied": result["applied"], "sent": result["sent"]}
    except (RelayError, AccountError) as exc:
        result, last = None, {"at": at, "ok": False, "error": str(exc)}
    with engine.begin() as conn:
        settings_store.put(conn, LAST, last)
    if result is None:
        raise RelayError(last["error"])
    if result["applied"]:
        with engine.connect() as conn:
            arrived, _ = changelog.missing(conn, before, limit=50_000)
        after_receive(cfg, engine, arrived)
    return result
