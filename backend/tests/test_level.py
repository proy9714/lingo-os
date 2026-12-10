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


# ------------------------------------------------------------------ a fake AI, and a fixture word bank


def _verdict(req) -> str:
    """The fake marker: the known mark for the check's cases; in a test, a typed or translated meaning is right when
    it names the word's fixture meaning ('meaning 800' for wort800)."""
    import json
    import re

    from app.level.check_cases import CASES

    prompt = req.prompt
    field = lambda name: re.search(rf"^{name}: (.*)$", prompt, re.M).group(1)  # noqa: E731
    if '"verdict": "right" | "partial" | "wrong"' in prompt:
        word, answer = field("Word").split(" (read ")[0], field("Learner's answer")
        for case in (c for cases in CASES.values() for c in cases["typed"]):
            if case[0] == word and case[3] == answer:
                return json.dumps({"verdict": case[4], "reason": "known"})
        rank = word.removeprefix("wort")
        return json.dumps({"verdict": "right" if f"meaning {rank}" in answer else "wrong"})
    if "Words to judge:" in prompt:
        sentence, words, answer = field("Sentence"), field("Words to judge").split(", "), field("Learner's translation")
        for case in (c for cases in CASES.values() for c in cases["sentences"]):
            if case[0] == sentence and case[3] == answer:
                return json.dumps({"words": [{"word": w, "verdict": v} for w, v in zip(case[2], case[4])]})
        return json.dumps({"words": [{"word": w, "verdict": "right" if f"meaning {w.removeprefix('wort')}" in answer else "wrong"}
                                     for w in words]})
    if "Target words" in prompt:
        words = re.findall(r"^- (\S+?)(?: \(.*\))?: ", prompt, re.M)
        return json.dumps({"sentence": f"Heute sehe ich {' und '.join(words)} im Park.", "translation": "Today I see them."})
    return json.dumps({"ok": True, "word": "Hallo"})


def _fake_ai(client, monkeypatch):
    from app.ai.config import parse_ai_config
    from app.ai.gateway import Gateway
    from app.level import grading

    tasks = {t: {"use": "cloud", "model": "fake-1"} for t in ("level.grade", "level.sentence", "lookup.context_gloss")}
    gateway = Gateway(parse_ai_config({"providers": {"cloud": {"kind": "fake"}}, "tasks": tasks}), client.app.state.engine)
    gateway.providers["cloud"].script = _verdict
    client.app.state.ai = gateway
    monkeypatch.setattr(grading, "check_sentence", lambda *_a: (True, []))  # the fixture has no German analyser model
    return gateway


def _word_bank(cfg, monkeypatch, tmp_path, pseudo: str | None = "Blarfen") -> None:
    from app.db.engine import make_engine
    from app.dictionary.yomitan import import_dictionary
    from app.level import items as item_source
    from yomitan_fixture import GERMAN_ROWS, make_zip

    with make_engine(cfg.dict_db_path).begin() as dict_conn:
        import_dictionary(dict_conn, make_zip(tmp_path / "de.zip", "de", GERMAN_ROWS, "wty-de-en"))
    # The fixture dictionary is tiny: stand in for the word bank (words at the asked rank, meanings named after them).
    monkeypatch.setattr(item_source, "candidate_near", lambda _d, _l, target, used, **_: next(
        item_source.Candidate(r, f"wort{r}", "", f"meaning {r}", "n") for r in range(int(target), 60_000)
        if f"wort{r}" not in used))
    monkeypatch.setattr(item_source, "distractors", lambda *_a, **_k: ["wrong one", "wrong two", "wrong three"])
    monkeypatch.setattr(item_source, "pseudo_word", lambda *_a: pseudo)
    monkeypatch.setattr(item_source, "pseudo_options", lambda *_a, **_k: ["a", "b", "c", "d"])


def test_without_a_checked_ai_the_level_lab_is_locked(client, cfg, monkeypatch, tmp_path) -> None:
    _word_bank(cfg, monkeypatch, tmp_path)
    test = client.get("/api/level/de/overview").json()["test"]
    assert test["ready"] is False and "AI" in test["reason"]
    response = client.post("/api/level/de/vocab/start")
    assert response.status_code == 409 and "AI" in response.json()["detail"]

    _fake_ai(client, monkeypatch)  # an AI, but not checked yet
    test = client.get("/api/level/de/overview").json()["test"]
    assert test["ready"] is False and "Check" in test["reason"]
    assert client.post("/api/level/de/vocab/start").status_code == 409


def test_the_marking_check_unlocks_the_level_lab_for_that_model(client, cfg, monkeypatch, tmp_path) -> None:
    _word_bank(cfg, monkeypatch, tmp_path)
    gateway = _fake_ai(client, monkeypatch)
    check = client.post("/api/level/de/check").json()
    assert check["passed"] is True and check["agreement"] == 1.0 and check["verdicts"] == 16
    assert check["sentence_ok"] is True and check["state"]["ready"] is True
    listed = client.get("/api/level/check").json()
    assert next(x for x in listed["languages"] if x["language"] == "de")["ready"] is True

    # a marker that gets the false friends wrong fails, and the lock says why
    def lenient(req) -> str:
        out = _verdict(req)
        return out.replace('"wrong"', '"right"')
    gateway.providers["cloud"].script = lenient
    failed = client.post("/api/level/de/check").json()
    assert failed["passed"] is False and failed["agreement"] < 0.9
    assert "agreed with" in client.get("/api/level/de/overview").json()["test"]["reason"]


def test_vocab_test_flow(client, cfg, monkeypatch, tmp_path) -> None:
    """Multiple choice, typed meanings and translations; the result is a range with a knowledge curve and the words,
    saved to the profile."""
    import random as _random

    _word_bank(cfg, monkeypatch, tmp_path)
    _fake_ai(client, monkeypatch)
    assert client.post("/api/level/de/check").json()["passed"] is True

    step = client.post("/api/level/de/vocab/start").json()
    test_id = step["assessment_id"]
    rng = _random.Random(1)
    knows = lambda rank: rng.random() < 1 / (1 + (rank / 2_000) ** 2.5)  # noqa: E731
    kinds: list[str] = []
    while not step["done"]:
        item = step["item"]
        kinds.append(item["kind"])
        assert "correct" not in item and "meanings" not in item and "translation" not in item
        body: dict = {"item_id": item["id"], "ms": 2500}
        if item["kind"] == "choice":
            assert len(item["options"]) == 4
            if item["word"] != "Blarfen":  # an honest "I don't know" for the made-up word
                rank = int(item["word"].removeprefix("wort"))
                body["choice"] = item["options"].index(f"meaning {rank}") if knows(rank) else None
        elif item["kind"] == "typed":
            rank = int(item["word"].removeprefix("wort"))
            body["text"] = f"meaning {rank}" if knows(rank) else rng.choice(["", "banana"])
        else:
            words = [w for w in item["sentence"].split() if w.startswith("wort")]
            body["text"] = "Today I see " + " and ".join(f"meaning {w.removeprefix('wort')}" if knows(int(w.removeprefix("wort")))
                                                          else "something" for w in words)
        response = client.post(f"/api/level/vocab/{test_id}/answer", json=body)
        assert response.status_code == 200, response.text
        step = response.json()
        assert len(kinds) <= 110
    assert kinds[:15].count("choice") >= 15 and "typed" in kinds and "sentence" in kinds
    assert kinds.index("typed") < kinds.index("sentence")
    result = step["result"]
    assert result["low"] <= result["vocabulary"] <= result["high"]
    assert 500 < result["vocabulary"] < 8_000
    assert len(result["curve"]) == 6 and result["curve"][0]["known"] > result["curve"][-1]["known"]
    assert set(result["by_kind"]) == {"choice", "typed", "sentence"}
    assert {w["outcome"] for w in result["words"]} <= {"knew", "worked out", "missed", "didn't know", "partly", "understood"}
    assert result["precision"]["stop"] in {"precise", "cap"} and result["pseudo_claimed"] == 0
    assert result["marker"]["model"] == "fake-1" and 0 < result["marker_error"] < 0.1

    overview = client.get("/api/level/de/overview").json()
    assert overview["profile"]["measured"] is True
    assert overview["skills"]["vocabulary"]["result"]["curve"]
    # answering after the end is refused
    assert client.post(f"/api/level/vocab/{test_id}/answer", json={"item_id": 1, "choice": 0}).status_code == 422


def test_vocab_test_ended_early_saves_nothing(client, cfg, monkeypatch, tmp_path) -> None:
    _word_bank(cfg, monkeypatch, tmp_path, pseudo=None)
    _fake_ai(client, monkeypatch)
    assert client.post("/api/level/de/check").json()["passed"] is True

    step = client.post("/api/level/de/vocab/start").json()
    test_id = step["assessment_id"]
    for _ in range(3):
        step = client.post(f"/api/level/vocab/{test_id}/answer", json={"item_id": step["item"]["id"], "choice": None}).json()
    finished = client.post(f"/api/level/vocab/{test_id}/finish").json()
    assert finished["abandoned"] is True
    assert client.get("/api/level/de/overview").json()["profile"]["measured"] is False


def test_when_the_ai_cannot_mark_nothing_is_saved_and_the_answer_can_be_sent_again(client, cfg, monkeypatch, tmp_path) -> None:
    from app.ai.providers import ProviderError

    _word_bank(cfg, monkeypatch, tmp_path, pseudo=None)
    gateway = _fake_ai(client, monkeypatch)
    assert client.post("/api/level/de/check").json()["passed"] is True
    step = client.post("/api/level/de/vocab/start").json()
    test_id = step["assessment_id"]
    while step["item"]["kind"] == "choice":
        step = client.post(f"/api/level/vocab/{test_id}/answer", json={"item_id": step["item"]["id"], "choice": None}).json()

    def down(_req):
        raise ProviderError("overloaded")
    gateway.providers["cloud"].script = down
    body = {"item_id": step["item"]["id"], "text": "banana"}
    failed = client.post(f"/api/level/vocab/{test_id}/answer", json=body)
    assert failed.status_code == 503 and "Send it again" in failed.json()["detail"]
    gateway.providers["cloud"].script = _verdict
    assert client.post(f"/api/level/vocab/{test_id}/answer", json=body).status_code == 200


def test_typed_answers_matching_the_dictionary_need_no_ai() -> None:
    from app.level.grading import dictionary_match, is_blank

    assert dictionary_match("To write", ["to write", "to spell"])
    assert dictionary_match("house; home", ["house", "home", "building"])
    assert not dictionary_match("house, dog", ["house", "home"])
    assert not dictionary_match("writer", ["to write"])
    assert is_blank("  I don't know ") and is_blank("?") and is_blank(None) and not is_blank("dog")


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
    status = gateway.status("level.grade")
    assert status["enabled"] is True and status["provider_id"] == "custom" and status["model"] == "qwen3:8b"
    # a new gateway (a restart) reads it back
    again = Gateway(load_ai_config(cfg_root()), client.app.state.engine)
    assert again.custom() == {"base_url": "http://localhost:11434/v1", "model": "qwen3:8b"}


def cfg_root():
    from pathlib import Path

    return Path(__file__).resolve().parents[2]
