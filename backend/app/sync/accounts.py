"""Sync accounts (docs/SYNC.md, phase 7): an account name and a passphrase, from which every device works out the same
keys. The relay that stores your changes learns neither: it sees a hash of the name and a token made from the
passphrase, and stores blobs it can't read.

    master  = PBKDF2-HMAC-SHA256(passphrase, "lingo-relay|" + name, 210,000 rounds)
    auth    = HKDF-SHA256(master, info "lingo-relay auth")   -> the relay checks a hash of it
    enc     = HKDF-SHA256(master, info "lingo-relay enc")    -> seals the blobs; never leaves the device
    account = SHA-256("lingo-relay-account|" + name)          -> the relay's name for the account

The name is trimmed, lower-cased and NFC-normalised first. The phone works out the same keys
(frontend/src/local/relay.ts); a test checks they match.
"""

from __future__ import annotations

import gzip
import hashlib
import json
import os
import unicodedata
from dataclasses import dataclass
from typing import Any

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

from app.sync.crypto import b64d, b64e

ROUNDS = 210_000
ZERO_SALT = bytes(32)


class AccountError(Exception):
    pass


def normalise(name: str) -> str:
    return unicodedata.normalize("NFC", name.strip().lower())


def _hkdf(master: bytes, info: str) -> bytes:
    return HKDF(algorithm=hashes.SHA256(), length=32, salt=ZERO_SALT, info=info.encode()).derive(master)


@dataclass(frozen=True)
class Keys:
    account: str  # hex: the relay's name for it
    auth: bytes
    enc: bytes

    @property
    def token(self) -> str:
        return f"{self.account}.{b64e(self.auth)}"

    def stored(self) -> dict[str, str]:
        """What a device keeps (in its local settings): never the passphrase itself."""
        return {"account": self.account, "auth": b64e(self.auth), "enc": b64e(self.enc)}

    @classmethod
    def from_stored(cls, value: dict[str, str]) -> Keys:
        return cls(value["account"], b64d(value["auth"]), b64d(value["enc"]))

    @property
    def aad(self) -> bytes:
        return b"lingo-relay|" + self.account.encode()

    def seal(self, body: dict[str, Any]) -> bytes:
        raw = gzip.compress(json.dumps(body, ensure_ascii=False, separators=(",", ":")).encode("utf-8"), mtime=0)
        nonce = os.urandom(12)
        return nonce + AESGCM(self.enc).encrypt(nonce, raw, self.aad)

    def open(self, blob: bytes) -> dict[str, Any]:
        try:
            raw = AESGCM(self.enc).decrypt(blob[:12], blob[12:], self.aad)
        except InvalidTag as exc:
            raise AccountError("a stored change can't be opened with this passphrase") from exc
        return json.loads(gzip.decompress(raw))


def derive(name: str, passphrase: str) -> Keys:
    name = normalise(name)
    if not name or not passphrase:
        raise AccountError("an account name and a passphrase are needed")
    if len(passphrase) < 8:
        raise AccountError("use a passphrase of at least 8 characters")
    master = hashlib.pbkdf2_hmac("sha256", passphrase.encode("utf-8"), ("lingo-relay|" + name).encode("utf-8"), ROUNDS, 32)
    account = hashlib.sha256(("lingo-relay-account|" + name).encode("utf-8")).hexdigest()
    return Keys(account, _hkdf(master, "lingo-relay auth"), _hkdf(master, "lingo-relay enc"))


def auth_hash(auth: bytes) -> str:
    return hashlib.sha256(auth).hexdigest()
