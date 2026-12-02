"""Analyses kept on disk, so opening a video or a page never waits for a language model that's still loading.

Splitting a text into words needs the language model (spaCy and the like): a second or two to load after every start
of the app, then a fraction of a second per text. Discovery analyses every video and article it finds anyway, and a
transcript is analysed again as the same text when you open it, so each analysis is kept here (data/cache/nlp) and
read back in a few milliseconds.

A kept analysis is used only by the same version of the word splitters: the folder is named after a fingerprint of
their code, of the libraries and models they use, and of whether dictionary lemmas are in use. Anything that changes
the analysis changes the fingerprint, and the old folder is removed.
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import shutil
import threading
import zlib
from functools import lru_cache
from pathlib import Path

from app.languages.base import Sentence, Token

MIN_CHARS = 600  # shorter texts (a lookup, a sentence) are analysed in no time once the model is there
MAX_FILES = 20_000  # per language; the oldest go first
CACHE_DIR: list[Path] = []  # <data>/cache/nlp, set at startup (main._wire_languages)
DISTRIBUTIONS = ("spacy", "fugashi", "unidic-lite", "de-core-news-sm", "es-core-news-sm", "pymorphy3", "spacy-pkuseg", "pypinyin")
_written = 0
_lock = threading.Lock()


@lru_cache(maxsize=None)
def _code_fingerprint() -> str:
    """The word splitters' own code, and the dictionary lookup that repairs lemmas."""
    from importlib import metadata

    here = Path(__file__).parent
    digest = hashlib.sha256()
    for path in sorted(here.glob("*.py")) + [here.parent / "dictionary" / "lookup.py"]:
        digest.update(path.name.encode())
        digest.update(path.read_bytes())
    for name in DISTRIBUTIONS:
        try:
            digest.update(f"{name}={metadata.version(name)}".encode())
        except metadata.PackageNotFoundError:
            digest.update(f"{name}=-".encode())
    return digest.hexdigest()


def fingerprint(code: str, repairs_lemmas: bool) -> str:
    from app.languages import registry

    spec = registry.get(code)
    model = spec.model.name if spec and spec.model else ""
    model_url = spec.model.url if spec and spec.model else ""
    return hashlib.sha256(f"{_code_fingerprint()}|{code}|{model}|{model_url}|{repairs_lemmas}".encode()).hexdigest()[:16]


def _folder(code: str, print_: str) -> Path | None:
    if not CACHE_DIR:
        return None
    return CACHE_DIR[0] / f"{code}-{print_}"


def _file(code: str, print_: str, text: str) -> Path | None:
    folder = _folder(code, print_)
    if folder is None:
        return None
    return folder / (hashlib.sha256(text.encode("utf-8")).hexdigest()[:40] + ".json.z")


def load(code: str, print_: str, text: str) -> tuple[tuple[Token, ...], tuple[Sentence, ...]] | None:
    if len(text) < MIN_CHARS:
        return None
    path = _file(code, print_, text)
    if path is None or not path.is_file():
        return None
    try:
        data = json.loads(zlib.decompress(path.read_bytes()))
        tokens = tuple(
            Token(t[0], t[1], t[2], bool(t[3]), t[4], t[5], t[6], bool(t[7]), tuple(t[8]), t[9], tuple(tuple(r) for r in t[10]))
            for t in data["t"]
        )
        return tokens, tuple(Sentence(s[0], s[1]) for s in data["s"])
    except (OSError, ValueError, KeyError, IndexError, TypeError, zlib.error):
        return None  # damaged or from an older layout: analysed again


def save(code: str, print_: str, text: str, tokens: tuple[Token, ...], sentences: tuple[Sentence, ...]) -> None:
    global _written
    if len(text) < MIN_CHARS:
        return
    path = _file(code, print_, text)
    if path is None:
        return
    data = {
        "t": [
            [t.text, t.start, t.end, int(t.is_word), t.lemma, t.reading, t.pos, int(t.learnable), list(t.lookup_forms), t.base,
             [list(r) for r in t.ruby]]
            for t in tokens
        ],
        "s": [[s.start, s.end] for s in sentences],
    }
    try:
        fresh = not path.parent.exists()
        path.parent.mkdir(parents=True, exist_ok=True)
        part = path.with_name(f"{path.name}.{threading.get_ident()}.part")
        part.write_bytes(zlib.compress(json.dumps(data, ensure_ascii=False, separators=(",", ":")).encode("utf-8"), 1))
        os.replace(part, path)
    except OSError as exc:
        logging.getLogger(__name__).info("couldn't keep an analysis: %s", exc)
        return
    with _lock:
        _written += 1
        tidy = fresh or _written % 500 == 0
    if tidy:
        threading.Thread(target=_tidy, args=(code, path.parent), name="lingo-nlp-tidy", daemon=True).start()


def _tidy(code: str, current: Path) -> None:
    """Remove the folders of older word splitters, and the oldest analyses past MAX_FILES."""
    try:
        for folder in current.parent.glob(f"{code}-*"):
            if folder != current and folder.is_dir():
                shutil.rmtree(folder, ignore_errors=True)
        files = sorted(current.glob("*.json.z"), key=lambda p: p.stat().st_mtime)
        for path in files[: max(0, len(files) - MAX_FILES)]:
            path.unlink(missing_ok=True)
    except OSError:
        pass


def forget(code: str | None = None) -> None:
    """Drop kept analyses (a language's model or dictionary changed)."""
    if not CACHE_DIR or not CACHE_DIR[0].is_dir():
        return
    for folder in CACHE_DIR[0].glob(f"{code}-*" if code else "*"):
        shutil.rmtree(folder, ignore_errors=True)
