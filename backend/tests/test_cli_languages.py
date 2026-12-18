"""The command line refuses a language that isn't added, instead of writing settings for it (which then synced)."""

from __future__ import annotations

import json

import pytest
from sqlalchemy import text
from typer.testing import CliRunner

from app import cli
from app.db.engine import make_engine


@pytest.mark.parametrize(
    "args",
    [
        ["recommend", "--lang", "xx", "--json"],
        ["feed", "--lang", "fr", "--json"],
        ["words", "model", "--lang", "xx", "--json"],
        ["tutor-brief", "show", "--lang", "xx", "--json"],  # used to crash on the foreign key
        ["level", "show", "--lang", "xx", "--json"],
    ],
)
def test_a_language_that_isnt_added_is_refused_and_nothing_is_written(cfg, monkeypatch, args) -> None:
    monkeypatch.setattr(cli, "load_config", lambda: cfg)
    result = CliRunner().invoke(cli.app, args)
    assert result.exit_code == 2, result.output
    assert "Added: de, es, ja" in json.loads(result.stdout)["error"]
    engine = make_engine(cfg.db_path)
    try:
        with engine.connect() as conn:
            assert not conn.execute(text("SELECT key FROM app_settings WHERE key LIKE '%.xx' OR key LIKE '%.fr'")).all()
    finally:
        engine.dispose()


def test_a_catalogue_language_is_told_apart_from_a_typo(cfg, monkeypatch) -> None:
    monkeypatch.setattr(cli, "load_config", lambda: cfg)
    runner = CliRunner()
    assert "isn't added yet" in json.loads(runner.invoke(cli.app, ["status", "--lang", "fr", "--json"]).stdout)["error"]
    assert "Unknown language 'xx'" in json.loads(runner.invoke(cli.app, ["status", "--lang", "xx", "--json"]).stdout)["error"]
    ok = runner.invoke(cli.app, ["status", "--lang", "de", "--json"])
    assert ok.exit_code == 0 and [entry["language"] for entry in json.loads(ok.stdout)["languages"]] == ["de"]
