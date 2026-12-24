"""The app's best guess of your level: where you started, the hours since, and the content you're comfortable with."""

from __future__ import annotations

from sqlalchemy import text

from app.engine.evidence import blend_with_start, comfortable_vocabulary
from app.engine.profile import get_profile, level_guess, sync_language
from app.engine.vocab_model import expected_vocabulary, p_known, solve_r50


def test_p_known_falls_with_rank() -> None:
    assert p_known(10, 1000) > 0.99
    assert abs(p_known(1000, 1000) - 0.5) < 1e-9
    assert p_known(20_000, 1000) < 0.01
    assert p_known(None, 1000) < p_known(40_000, 1000)


def test_solve_r50_inverts_expected_vocabulary() -> None:
    for words in (500, 2_000, 8_000):
        r50 = solve_r50(words)
        assert abs(expected_vocabulary(r50) - words) / words < 0.01


def _watched(client, rank: int, *, n: int, seconds: int = 1200) -> list[int]:
    """`n` analysed German videos whose words all have about this frequency rank, each watched to the end."""
    ids = []
    with client.app.state.engine.begin() as conn:
        for i in range(n):
            item = conn.execute(
                text("INSERT INTO content_items (language_code, type, title, origin, source, external_id, duration_sec, word_count, analysis_status) "
                     "VALUES ('de', 'youtube', :t, 'user_added', 'youtube', :t, :s, 100, 'done') RETURNING id"),
                {"t": f"v{rank}-{i}", "s": seconds},
            ).scalar_one()
            conn.execute(text("INSERT INTO content_analysis (content_item_id, token_count, unique_lemmas, text_source, analyzer_version) VALUES (:i, 100, 1, 'captions', 'test')"), {"i": item})
            conn.execute(text("INSERT OR IGNORE INTO lexemes (language_code, lemma, reading, freq_rank) VALUES ('de', :w, '', :r)"),
                         {"w": f"wort{rank}", "r": rank})
            conn.execute(text("INSERT INTO content_lemmas (content_item_id, lexeme_id, count) SELECT :i, id, 100 FROM lexemes WHERE lemma = :w"),
                         {"i": item, "w": f"wort{rank}"})
            conn.execute(
                text("INSERT INTO content_scores (content_item_id, profile_version, coverage, expected_unknown, i1_score, band, estimated) "
                     "VALUES (:i, 1, 0.9, 5, 0.9, 'i_plus_1', 0)"), {"i": item})
            conn.execute(
                text("INSERT INTO activity_sessions (language_code, activity, modality, tracking, content_item_id, started_at, ended_at, active_seconds, "
                     "is_baseline, client_uuid) VALUES ('de', 'video', 'listening', 'auto', :i, '2020-01-02T10:00:00.000Z', '2020-01-02T10:20:00.000Z', :s, 0, :u)"),
                {"i": item, "s": seconds, "u": f"u{rank}-{i}"})
            ids.append(item)
    return ids


def _size(client) -> float:
    with client.app.state.engine.connect() as conn:
        return get_profile(conn, "de")["vocab_size"]


def test_the_level_is_a_range_with_a_confidence(client) -> None:
    client.put("/api/languages/de/level", json={"level": "B1"})
    body = client.get("/api/level/de/overview").json()
    guess = body["guess"]
    assert guess["words_low"] < guess["words"] < guess["words_high"] and 0 < guess["confidence"] < 0.6
    assert (guess["level_low"], guess["level"], guess["level_high"]) == ("A2", "B1", "B2")
    assert guess["start_kind"] == "level" and guess["start_label"] == "B1"
    assert "test" not in body and "history" not in body
    japanese = client.get("/api/level/ja/overview").json()["guess"]
    assert japanese["alt_low"] and japanese["start_kind"] == "hours"


def test_there_is_no_test_to_take(client) -> None:
    for path in ("/api/level/de/vocab/start", "/api/level/de/check", "/api/level/vocab/1/answer"):
        assert client.post(path, json={}).status_code in (404, 405)


def test_a_level_is_chosen_once(client) -> None:
    assert client.get("/api/languages/de/start").json()["can_choose_level"]
    first = client.put("/api/languages/de/level", json={"level": "A2"}).json()
    assert first["self_level"] == "A2" and not first["can_choose_level"]
    assert client.put("/api/languages/de/level", json={"level": "A2"}).status_code == 200  # the same request, sent again
    changed = client.put("/api/languages/de/level", json={"level": "C1"})
    assert changed.status_code == 409 and "once" in changed.json()["detail"]
    assert client.put("/api/languages/de/level", json={"level": None}).status_code == 422
    assert client.get("/api/languages/de/start").json()["self_level"] == "A2"


def test_after_an_hour_of_use_the_app_works_the_level_out_itself(client) -> None:
    _watched(client, 1000, n=4)
    assert not client.get("/api/languages/de/start").json()["can_choose_level"]
    assert client.put("/api/languages/de/level", json={"level": "C1"}).status_code == 409


def test_finding_things_easy_raises_the_guess_and_hard_lowers_it(client, cfg) -> None:
    client.put("/api/languages/de/level", json={"level": "A2"})
    items = _watched(client, 2000, n=6)
    with client.app.state.engine.begin() as conn:
        sync_language(conn, cfg, "de")
    unrated = _size(client)
    assert unrated > 1500  # videos that need 2,000 words, watched to the end, pull A2 (1,500) up a little
    for item in items:
        assert client.put(f"/api/content/{item}/difficulty", json={"value": 1}).status_code == 200
    easy = _size(client)
    assert easy > unrated
    for item in items:
        client.put(f"/api/content/{item}/difficulty", json={"value": 5})
    assert _size(client) < 1500 < easy
    guess = client.get("/api/level/de/overview").json()["guess"]
    assert guess["items_used"] == guess["items_rated"] == 6 and guess["confidence"] > 0.2


def test_time_since_you_chose_a_level_moves_it_on(client, cfg) -> None:
    client.put("/api/languages/de/level", json={"level": "A2"})
    before = _size(client)
    with client.app.state.engine.begin() as conn:
        conn.execute(text("UPDATE app_settings SET updated_at = '2025-01-01T00:00:00.000Z' WHERE key = 'self_level.de'"))
        conn.execute(text("INSERT INTO activity_sessions (language_code, activity, modality, tracking, started_at, ended_at, active_seconds, is_baseline, "
                          "client_uuid) VALUES ('de', 'video', 'listening', 'manual', '2025-02-01T00:00:00.000Z', '2025-02-01T00:00:00.000Z', 720000, 0, 'x')"))
        sync_language(conn, cfg, "de")
    assert _size(client) > before + 300


def test_a_test_of_an_older_version_no_longer_counts(client, cfg) -> None:
    """One claimed 29,520 German words for someone between A2 and B1, and held the level at C1."""
    client.put("/api/languages/de/level", json={"level": "A2"})
    with client.app.state.engine.begin() as conn:
        conn.execute(text("INSERT INTO assessments (language_code, skill, method, status, result_json, finished_at, client_uuid) VALUES "
                          "('de', 'vocabulary', 'vocab_adaptive', 'done', '{\"vocabulary\": 29520}', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'a1')"))
        sync_language(conn, cfg, "de")
        guess = level_guess(conn, cfg, "de")
    assert guess["start_kind"] == "level" and guess["level"] == "A2" and guess["words"] == 1500


def test_watching_a_lot_without_rating_it_doesnt_decide_the_level(client, cfg) -> None:
    client.put("/api/languages/de/level", json={"level": "A2"})
    _watched(client, 5500, n=60)  # native videos, all watched to the end, none rated
    with client.app.state.engine.begin() as conn:
        sync_language(conn, cfg, "de")
        assert level_guess(conn, cfg, "de")["level"] in ("A2", "B1")
    assert blend_with_start(1500, {"vocabulary_needed": 5500, "items_used": 1000, "items_rated": 0}) == blend_with_start(
        1500, {"vocabulary_needed": 5500, "items_used": 60, "items_rated": 0})


def test_suggestions_keep_fitting_when_the_level_is_corrected(client, cfg) -> None:
    """What's comfortable is an item, not a number: when the words you're thought to know fall, so does the coverage
    that's just right, or everything would turn "too hard"."""
    from app.services import calibration, content

    items = _watched(client, 2500, n=6)
    with client.app.state.engine.begin() as conn:
        conn.execute(text("DELETE FROM activity_sessions"))  # (heard this often, the one word they hold would count as known)

        def know(words: int) -> None:
            conn.execute(text("UPDATE proficiency_profiles SET vocab_r50 = :r, est_vocab_size = :w WHERE language_code = 'de'"), {"r": solve_r50(words), "w": words})

        know(9000)
        content.rescore_language(conn, "de")
    for item in items:
        client.put(f"/api/content/{item}/difficulty", json={"value": 3})
    with client.app.state.engine.begin() as conn:
        know(9000)
        content.rescore_language(conn, "de")
        before = calibration.ideal(conn, "de", "listening")
        know(2500)
        content.rescore_language(conn, "de")
        assert calibration.ideal(conn, "de", "listening") < before - 0.03


def test_what_the_content_says() -> None:
    def item(need: int, rating: int | None, at: str = "2026-12-01", seconds: float = 900) -> dict:
        return {"need": need, "rating": rating, "seconds": seconds, "at": at}

    assert comfortable_vocabulary([]) is None
    assert comfortable_vocabulary([item(2000, 1)]) == 3000 and comfortable_vocabulary([item(2000, 5)]) == 1200
    # old, easier things don't hold back what you're comfortable with now
    assert comfortable_vocabulary([item(800, None, "2026-01-01"), item(800, None, "2026-01-02"), item(2500, None)]) == 2500
    words, confidence = blend_with_start(600, {"vocabulary_needed": 2400, "items_used": 1, "items_rated": 1})
    assert (words, confidence) == (600, 0.2)  # one rating is not enough to go on
    more = [blend_with_start(600, {"vocabulary_needed": 2400, "items_used": n, "items_rated": n}) for n in (3, 10, 40, 400)]
    assert sorted(more) == more and more[-1][0] < 2400 and more[-1][1] == 0.45


def test_a_custom_openai_compatible_provider_is_set_up_in_settings(client) -> None:
    from app.ai.config import load_ai_config
    from app.ai.gateway import Gateway

    gateway = Gateway(load_ai_config(cfg_root()), client.app.state.engine)
    client.app.state.ai = gateway
    custom = next(p for p in client.get("/api/ai/providers").json()["providers"] if p["id"] == "custom")
    assert custom["custom"] is True and custom["base_url"] == ""
    assert client.put("/api/ai/custom", json={"base_url": "ftp://x", "model": "m"}).status_code == 422
    saved = client.put("/api/ai/custom", json={"base_url": "http://localhost:11434/v1/", "model": "qwen3:8b"}).json()
    custom = next(p for p in saved["providers"] if p["id"] == "custom")
    assert custom["base_url"] == "http://localhost:11434/v1" and custom["model"] == "qwen3:8b" and custom["local"] is True
    client.put("/api/ai/choice", json={"provider": "custom"})
    status = gateway.status("tutor.postprocess")
    assert status["enabled"] is True and status["provider_id"] == "custom" and status["model"] == "qwen3:8b"
    # a new gateway (a restart) reads it back
    again = Gateway(load_ai_config(cfg_root()), client.app.state.engine)
    assert again.custom() == {"base_url": "http://localhost:11434/v1", "model": "qwen3:8b"}


def cfg_root():
    from pathlib import Path

    return Path(__file__).resolve().parents[2]
