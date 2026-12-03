from __future__ import annotations


def test_the_level_lab_offers_only_the_vocabulary_test(client) -> None:
    for path in ("/api/level/de/ctest/start", "/api/level/de/dictation/start", "/api/level/de/speaking/start"):
        assert client.post(path).status_code in (404, 405)
    overview = client.get("/api/level/de/overview").json()
    assert "ctest_available" not in overview and "dictation_available" not in overview


def test_vocab_test_needs_a_dictionary(client) -> None:
    response = client.post("/api/level/es/vocab/start")
    assert response.status_code == 422 and "dictionary" in response.json()["detail"]


def test_starting_profile_comes_from_hours(client) -> None:
    profile = client.get("/api/level/de/overview").json()["profile"]
    assert profile["measured"] is False and profile["vocab_size"] >= 100


def test_vocab_test_flow(client, cfg, monkeypatch, tmp_path) -> None:
    """One tap per word; the result is a range with a knowledge curve and the words, saved to the profile."""
    import random as _random

    from app.db.engine import make_engine
    from app.dictionary.yomitan import import_dictionary
    from app.level import items as item_source
    from yomitan_fixture import GERMAN_ROWS, make_zip

    with make_engine(cfg.dict_db_path).begin() as dict_conn:
        import_dictionary(dict_conn, make_zip(tmp_path / "de.zip", "de", GERMAN_ROWS, "wty-de-en"))
    # The fixture dictionary is tiny: stand in for the word bank (words at the asked rank, meanings named after them).
    monkeypatch.setattr(item_source, "candidate_near", lambda _d, _l, target, used, **_: item_source.Candidate(
        target, f"wort{target}", "", f"meaning {target}", "n"))
    monkeypatch.setattr(item_source, "distractors", lambda *_a, **_k: ["wrong one", "wrong two", "wrong three"])
    monkeypatch.setattr(item_source, "pseudo_word", lambda *_a: "Blarfen")
    monkeypatch.setattr(item_source, "pseudo_options", lambda *_a, **_k: ["a", "b", "c", "d"])

    step = client.post("/api/level/de/vocab/start").json()
    test_id = step["assessment_id"]
    rng = _random.Random(1)
    while not step["done"]:
        item = step["item"]
        assert len(item["options"]) == 4 and "correct" not in item
        if item["word"] == "Blarfen":
            choice = None  # an honest "I don't know" for the made-up word
        else:
            rank = int(item["word"].removeprefix("wort"))
            right = item["options"].index(f"meaning {rank}")
            choice = right if rng.random() < 1 / (1 + (rank / 2_000) ** 2.5) else None
        response = client.post(f"/api/level/vocab/{test_id}/answer", json={"item_id": item["id"], "choice": choice, "ms": 2500})
        assert response.status_code == 200, response.text
        step = response.json()
    result = step["result"]
    assert result["low"] <= result["vocabulary"] <= result["high"]
    assert 500 < result["vocabulary"] < 8_000
    assert len(result["curve"]) == 6 and result["curve"][0]["known"] > result["curve"][-1]["known"]
    assert {w["outcome"] for w in result["words"]} <= {"knew", "worked out", "missed", "didn't know"}
    assert result["pseudo_claimed"] == 0

    overview = client.get("/api/level/de/overview").json()
    assert overview["profile"]["measured"] is True
    assert overview["skills"]["vocabulary"]["result"]["curve"]
    # answering after the end is refused
    assert client.post(f"/api/level/vocab/{test_id}/answer", json={"item_id": 1, "choice": 0}).status_code == 422


def test_vocab_test_ended_early_saves_nothing(client, cfg, monkeypatch, tmp_path) -> None:
    from app.db.engine import make_engine
    from app.dictionary.yomitan import import_dictionary
    from app.level import items as item_source
    from yomitan_fixture import GERMAN_ROWS, make_zip

    with make_engine(cfg.dict_db_path).begin() as dict_conn:
        import_dictionary(dict_conn, make_zip(tmp_path / "de.zip", "de", GERMAN_ROWS, "wty-de-en"))
    monkeypatch.setattr(item_source, "candidate_near", lambda _d, _l, target, used, **_: item_source.Candidate(
        target, f"wort{target}", "", f"meaning {target}", "n"))
    monkeypatch.setattr(item_source, "distractors", lambda *_a, **_k: ["x", "y", "z"])
    monkeypatch.setattr(item_source, "pseudo_word", lambda *_a: None)

    step = client.post("/api/level/de/vocab/start").json()
    test_id = step["assessment_id"]
    for _ in range(3):
        step = client.post(f"/api/level/vocab/{test_id}/answer", json={"item_id": step["item"]["id"], "choice": None}).json()
    finished = client.post(f"/api/level/vocab/{test_id}/finish").json()
    assert finished["abandoned"] is True
    assert client.get("/api/level/de/overview").json()["profile"]["measured"] is False
