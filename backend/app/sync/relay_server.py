"""The relay (docs/SYNC.md, phase 7): a small server that keeps each sync account's changes as encrypted blobs, in
order, so devices that are never on at the same time, or never on the same network, can sync through it. It can't
read them (app/sync/accounts.py): it stores a hash of the account's name, a hash of its token, and the blobs.

    lingo relay serve --port 8790 [--invite CODE]

Endpoints (under /relay/v1; every one but the first takes `Authorization: Bearer <account>.<token>`):

    GET    /                    {"app": "lingo-relay", "relay": 1}
    POST   /accounts            make the account (with the invite code, if the relay has one), or check the token
    GET    /blobs?after=N       the blobs stored after number N, oldest first: {"blobs": [{"seq", "data"}], "more"}
    POST   /blobs               store one (the request body): {"seq": n}
    DELETE /accounts            delete the account and everything stored for it
"""

from __future__ import annotations

import hmac
import sqlite3
import threading
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any

from fastapi import FastAPI, Header, HTTPException, Request

from app.sync.accounts import auth_hash
from app.sync.crypto import b64d, b64e

MAX_BLOB = 64 * 1024 * 1024
QUOTA = 2 * 1024 * 1024 * 1024
PAGE_BYTES = 16 * 1024 * 1024

SCHEMA = """
CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY, auth_hash TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);
CREATE TABLE IF NOT EXISTS blobs (
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL, data BLOB NOT NULL, size INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  PRIMARY KEY (account_id, seq)
);
"""


def create_relay_app(data_dir: Path, invite: str | None = None) -> FastAPI:
    data_dir.mkdir(parents=True, exist_ok=True)
    path = data_dir / "relay.db"
    write = threading.Lock()

    @contextmanager
    def db() -> Iterator[sqlite3.Connection]:
        conn = sqlite3.connect(path, timeout=30)
        try:
            conn.execute("PRAGMA foreign_keys = ON")
            yield conn
            conn.commit()
        finally:
            conn.close()

    with db() as conn:
        conn.execute("PRAGMA journal_mode = WAL")
        conn.executescript(SCHEMA)

    app = FastAPI(title="Lingo OS relay", docs_url=None, redoc_url=None, openapi_url=None)

    def caller(authorization: str | None) -> tuple[str, str]:
        if not authorization or not authorization.startswith("Bearer ") or "." not in authorization:
            raise HTTPException(status_code=401, detail="sign in first")
        account, _, token = authorization[7:].partition(".")
        try:
            secret = b64d(token)
        except ValueError as exc:
            raise HTTPException(status_code=401, detail="bad token") from exc
        if len(account) != 64 or len(secret) != 32:
            raise HTTPException(status_code=401, detail="bad token")
        return account, auth_hash(secret)

    def check(conn: sqlite3.Connection, authorization: str | None) -> str:
        account, hashed = caller(authorization)
        row = conn.execute("SELECT auth_hash FROM accounts WHERE id = ?", (account,)).fetchone()
        if not row or not hmac.compare_digest(row[0], hashed):
            raise HTTPException(status_code=401, detail="unknown account or wrong passphrase")
        return account

    @app.get("/relay/v1")
    def hello() -> dict[str, Any]:
        return {"app": "lingo-relay", "relay": 1, "invite": bool(invite)}

    @app.post("/relay/v1/accounts")
    def sign_in(
        authorization: str | None = Header(default=None), code: str | None = Header(default=None, alias="X-Relay-Invite")
    ) -> dict[str, Any]:
        account, hashed = caller(authorization)
        with write, db() as conn:
            row = conn.execute("SELECT auth_hash FROM accounts WHERE id = ?", (account,)).fetchone()
            if row:
                if not hmac.compare_digest(row[0], hashed):
                    raise HTTPException(status_code=401, detail="this account exists, with another passphrase")
                return {"created": False, "stored": _count(conn, account)}
            if invite and not hmac.compare_digest((code or "").encode(), invite.encode()):
                raise HTTPException(status_code=403, detail="this relay needs an invite code to make an account")
            conn.execute("INSERT INTO accounts (id, auth_hash) VALUES (?, ?)", (account, hashed))
        return {"created": True, "stored": 0}

    def _count(conn: sqlite3.Connection, account: str) -> int:
        return int(conn.execute("SELECT COUNT(*) FROM blobs WHERE account_id = ?", (account,)).fetchone()[0])

    @app.get("/relay/v1/blobs")
    def pull(after: int = 0, limit: int = 50, authorization: str | None = Header(default=None)) -> dict[str, Any]:
        with db() as conn:
            account = check(conn, authorization)
            rows = conn.execute(
                "SELECT seq, data FROM blobs WHERE account_id = ? AND seq > ? ORDER BY seq LIMIT ?",
                (account, after, max(1, min(limit, 200)) + 1),
            ).fetchall()
        out, size = [], 0
        for seq, data in rows[: max(1, min(limit, 200))]:
            if out and size + len(data) > PAGE_BYTES:
                break
            out.append({"seq": seq, "data": b64e(bytes(data))})
            size += len(data)
        return {"blobs": out, "more": len(out) < len(rows)}

    @app.post("/relay/v1/blobs")
    async def push(request: Request, authorization: str | None = Header(default=None)) -> dict[str, Any]:
        data = await request.body()
        if not data or len(data) > MAX_BLOB:
            raise HTTPException(status_code=413, detail="a blob of 1 byte to 64 MB")
        with write, db() as conn:
            account = check(conn, authorization)
            used = conn.execute("SELECT COALESCE(SUM(size), 0) FROM blobs WHERE account_id = ?", (account,)).fetchone()[0]
            if used + len(data) > QUOTA:
                raise HTTPException(status_code=507, detail="this account is full on the relay")
            seq = conn.execute("SELECT COALESCE(MAX(seq), 0) + 1 FROM blobs WHERE account_id = ?", (account,)).fetchone()[0]
            conn.execute("INSERT INTO blobs (account_id, seq, data, size) VALUES (?, ?, ?, ?)", (account, seq, data, len(data)))
        return {"seq": seq}

    @app.delete("/relay/v1/accounts")
    def delete(authorization: str | None = Header(default=None)) -> dict[str, bool]:
        with write, db() as conn:
            account = check(conn, authorization)
            conn.execute("DELETE FROM blobs WHERE account_id = ?", (account,))
            conn.execute("DELETE FROM accounts WHERE id = ?", (account,))
        return {"deleted": True}

    return app
