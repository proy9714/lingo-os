from __future__ import annotations

import dataclasses
import json
import os
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import text

from app.config import AppConfig, load_config
from app.main import create_app

FIXTURES = Path(__file__).parent / "fixtures"
BASE_URL = "http://127.0.0.1:8787"  # the app answers only to its own address (app/origin.py)


@pytest.fixture
def cfg(tmp_path: Path) -> AppConfig:
    base = load_config(data_dir=tmp_path / "data")
    return dataclasses.replace(base, tracker_path=FIXTURES / "tracker", starting_languages=("de", "es", "ja"), default_language="de")


@pytest.fixture(autouse=True)
def _change_log_replays(request: pytest.FixtureRequest, tmp_path_factory: pytest.TempPathFactory):
    """With LINGO_CHECK_CHANGELOG=1, after each test that made a data folder: replaying its change log onto an empty
    database must rebuild exactly the same data (app/sync/changelog.py). Off by default: it slows the suite."""
    checking = os.environ.get("LINGO_CHECK_CHANGELOG") == "1" and "cfg" in request.fixturenames
    cfg = request.getfixturevalue("cfg") if checking else None  # requested now: it is torn down after this one
    yield
    if cfg is None or not cfg.db_path.exists():
        return
    from app.db.engine import make_engine
    from app.sync import changelog

    engine = make_engine(cfg.db_path)
    try:
        with engine.begin() as conn:
            if not conn.execute(text("SELECT capture FROM sync_clock")).scalar():
                return
            result = changelog.verify(conn, tmp_path_factory.mktemp("replay"))
    finally:
        engine.dispose()
    assert result["identical"], json.dumps(result, ensure_ascii=False, indent=1)[:4000]


@pytest.fixture(autouse=True)
def _nothing_remembered():
    """Each test has its own database, whose item ids start again at 1: what was worked out for another one's is wrong."""
    from app.services import recommend, taste

    recommend._RANKED.clear()  # noqa: SLF001
    taste._CACHE.clear()  # noqa: SLF001
    taste._VECTORS.clear()  # noqa: SLF001
    taste._IDF.clear()  # noqa: SLF001


@pytest.fixture
def client(cfg: AppConfig):
    with TestClient(create_app(cfg, run_jobs=False), base_url=BASE_URL) as test_client:
        yield test_client
