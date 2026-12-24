"""The phone's tables of word forms (app/languages/word_forms.py) and the frequency list's spellings."""

from __future__ import annotations

import json
import zipfile

from sqlalchemy import text

from app.languages import word_forms
from app.languages.frequency import rank_of
from app.main import bootstrap
from app.services.content import fill_ranks


def _entry(term: str, tag: str, *examples: str) -> list:
    said = [{"tag": "div", "data": {"content": "example-sentence-a"}, "content": [e]} for e in examples]
    return [term, "", tag, "", 0, [{"type": "structured-content", "content": ["meaning", *said]}], 0, ""]


def _form(term: str, of: str) -> list:
    return [term, "", "non-lemma", "", 0, [[of, ["past"]]], 0, ""]


def test_a_table_says_which_word_each_form_is(tmp_path):
    entries = [
        _entry("gehen", "v strong", "Er ging nach Hause und wir gehen auch."),
        _entry("Haus", "n neut strong", "Das Haus ist sehr alt."),
        _entry("Gehen", "n neut"), _form("ging", "gehen"), _form("geht", "gehen"), _form("Häuser", "Haus"), _form("gieng", "ging"),
        _entry("und", "conj"),
    ]
    path = tmp_path / "wty-de-en.zip"
    with zipfile.ZipFile(path, "w") as z:
        z.writestr("term_bank_1.json", json.dumps(entries))
    source = word_forms.read_dictionary(path)
    assert source.forms["gieng"] == ["gehen"]  # a form of a form leads to the word
    assert source.examples == ["Er ging nach Hause und wir gehen auch.", "Das Haus ist sehr alt."]
    table = word_forms.table("de", source, word_forms.read_examples("de", source))
    lines = {line.split("\t")[1]: line.split("\t") for line in table.splitlines()}
    assert {"ging", "geht"} <= set(lines["gehen"][2:]) and lines["gehen"][0] == "V"
    assert lines["Haus"][0] == "N" and "Häuser" in lines["Haus"]
    assert lines["und"][0] == "F"


def test_russian_stress_marks_are_left_out():
    assert word_forms._unstressed("Москва\u0301") == "Москва"
    assert word_forms._unstressed("e\u0301") == "e\u0301"


def test_words_the_frequency_list_writes_another_way_have_a_rank():
    assert rank_of("de", "groß") == rank_of("de", "gross") and rank_of("de", "Straße") < 2000
    assert rank_of("ko", "먹다") == rank_of("ko", "먹") is not None


def test_words_stored_without_a_rank_get_it(cfg):
    with bootstrap(cfg).begin() as conn:
        conn.execute(text("INSERT INTO lexemes (language_code, lemma, reading) VALUES ('de', 'heißen', ''), ('de', 'xyzßq', '')"))
        assert fill_ranks(conn, "de") == 1
        assert conn.execute(text("SELECT freq_rank FROM lexemes WHERE lemma = 'heißen'")).scalar() == rank_of("de", "heissen")
        assert fill_ranks(conn, "de") == 0 and fill_ranks(conn, "es") == 0
