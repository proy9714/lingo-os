"""The vocabulary test's model (app/level/vocab_test.py) and word bank (app/level/items.py)."""

from __future__ import annotations

import math

import numpy as np

from app.engine.vocab_model import expected_vocabulary, p_known, solve_r50
from app.level import model, simulate
from app.level import vocab_test as vt
from app.level.items import is_cognate, quiz_gloss


def test_p_known_falls_with_rank() -> None:
    assert p_known(10, 1000) > 0.99
    assert abs(p_known(1000, 1000) - 0.5) < 1e-9
    assert p_known(20_000, 1000) < 0.01
    assert p_known(None, 1000) < p_known(40_000, 1000)


def test_solve_r50_inverts_expected_vocabulary() -> None:
    for words in (500, 2_000, 8_000):
        r50 = solve_r50(words)
        assert abs(expected_vocabulary(r50) - words) / words < 0.01


# ------------------------------------------------------------------ simulated learners

CEFR = model.band_table({"vocab_bands": {"cefr": [[0, "A1"], [1000, "A2"], [2000, "B1"], [3500, "B2"], [6000, "C1"],
                                                  [10000, "C2"]]}}, None)


def test_simulated_learners_are_measured_within_the_range() -> None:
    """Version 3 on learners with every kind of habit and an AI marker that is sometimes wrong, from a starting
    profile up to four times off: the 90% range holds the truth, and the middle is close."""
    hits, errors = 0, []
    people = simulate.learners(16, seed=3)
    for n, person in enumerate(people):
        run = simulate.take(person, model.PLAN, 1000 + n, CEFR)
        hits += run["covered"]
        errors.append(run["error"])
        assert run["questions"] <= model.PLAN.max_items
        assert run["counts"].get("typed", 0) >= 12 and run["counts"].get("sentence", 0) >= 5
    assert hits >= 13, hits  # a 90% range should hold the truth nearly every time
    assert float(np.median(errors)) < 0.2, errors


def test_version_3_is_more_precise_than_version_2_on_the_same_learners() -> None:
    v3, v2 = [], []
    for n, person in enumerate(simulate.learners(10, seed=4)):
        v3.append(simulate.take(person, model.PLAN, 2000 + n, CEFR)["ratio"])
        v2.append(simulate.take(person, model.VERSION_2, 2000 + n, CEFR)["ratio"])
    assert float(np.median(v3)) < float(np.median(v2))


def test_a_wrong_mark_from_the_ai_counts_for_less_than_a_dictionary_match() -> None:
    p = model.p_known(4000.0)
    by_ai = model.likelihood({"kind": "typed", "category": "right", "by": "ai"}, p, 0.2, 0.1, 7000)
    by_dictionary = model.likelihood({"kind": "typed", "category": "right", "by": "dictionary"}, p, 0.2, 0.1, 7000)
    # where the word is surely unknown, an AI "right" is likelier (it may be a marking error) than a dictionary match
    unknown = model.p_known(4000.0) < 0.05
    assert np.all(by_ai[unknown] > by_dictionary[unknown])


def test_the_test_starts_easy() -> None:
    state = model.State(prior_mu=math.log(2000), seed=1)
    first = [model.next_question(state, model.PLAN)["ranks"][0]]
    for _ in range(2):
        state.asked.append({"kind": "choice", "pseudo": False})
        state.answers.append({"pseudo": False, "kind": "choice", "rank": first[-1], "category": "right", "ms": 2000})
        first.append(model.next_question(state, model.PLAN)["ranks"][0])
    assert first[0] < 1000 and first[0] < first[2], first


def test_guessing_on_made_up_words_raises_the_guess_rate() -> None:
    honest = [{"pseudo": True, "rank": None, "category": "skip", "ms": None}] * 6
    guesser = [{"pseudo": True, "rank": None, "category": "wrong", "ms": None}] * 6
    assert vt.guess_rate(honest)[0] < 0.1
    assert vt.guess_rate(guesser)[0] > 0.5


def test_a_guesser_is_not_rated_higher_for_lucky_answers() -> None:
    truth = expected_vocabulary(2_000, 2.5)
    honest = simulate.take(simulate.Learner(2_000, 2.5, guess=0.0), model.VERSION_2, 7, CEFR)
    guesser = simulate.take(simulate.Learner(2_000, 2.5, guess=0.8), model.VERSION_2, 7, CEFR)
    assert abs(math.log(guesser["median"] / truth)) < 0.45
    assert abs(math.log(honest["median"] / truth)) < 0.3


def test_slow_right_answers_count_for_less() -> None:
    ranks = [500, 1_500, 3_000, 5_000, 8_000, 12_000, 20_000]
    def answers(ms: int) -> list[dict]:
        quick = [{"pseudo": False, "rank": r, "category": "right", "ms": 2000} for r in (300, 400, 600, 700)]
        return quick + [{"pseudo": False, "rank": r, "category": "right", "ms": ms} for r in ranks]
    fast = vt._quantiles(vt.posterior(answers(2500), math.log(800))[0], vt.sizes(), (0.5,))[0]
    slow = vt._quantiles(vt.posterior(answers(11000), math.log(800))[0], vt.sizes(), (0.5,))[0]
    assert slow < fast


def test_the_next_word_is_asked_near_the_frontier() -> None:
    answers = [{"pseudo": False, "rank": r, "category": c, "ms": 2500}
               for r, c in [(300, "right"), (700, "right"), (1_500, "right"), (2_500, "skip"), (4_000, "skip"), (8_000, "skip")]]
    w, g = vt.posterior(answers, math.log(800))
    best = float(vt.CANDIDATES[int(np.argmax(vt.information(w, g, vt.CANDIDATES)))])
    assert 800 <= best <= 6_000, best


def test_older_tests_map_onto_the_new_answers() -> None:
    def item(category: str, choice=None, pseudo=False) -> dict:
        return {"pseudo": pseudo, "prompt": {"rank": 900}, "response": {"category": category, "choice": choice}}
    mapped = vt._answers([item("yes_right", 1), item("yes_wrong", 2), item("yes_wrong", None), item("no"),
                          item("yes_wrong", None, pseudo=True), item("yes_wrong", 0, pseudo=True)])
    assert [a["category"] for a in mapped] == ["right", "wrong", "skip", "skip", "skip", "wrong"]


# ------------------------------------------------------------------ the word bank


def test_cognates_are_recognised() -> None:
    assert is_cognate("de", "stabil", ["stable"])
    assert is_cognate("de", "Hygiene", ["hygiene"])
    assert is_cognate("ru", "проблема", ["problem"])
    assert not is_cognate("de", "Fenster", ["window"])
    assert not is_cognate("de", "Lehrer", ["teacher"])
    assert not is_cognate("de", "Freiheiten", ["plural of Freiheit"])  # a pointer names the word, not its meaning
    assert not is_cognate("es", "ventana", ["window"])


def test_quiz_meanings_are_clean() -> None:
    assert quiz_gloss(["geommath side", "page (of a book)"]) == "page; side"  # everyday sense first, labels gone
    assert quiz_gloss(["to write); to write", "arch to scribe"]) == "to write"  # stray brackets, archaic senses
    assert quiz_gloss(["of Wuppertal", "Wuppertaler"]) == "Wuppertaler"
    assert quiz_gloss(["used to express surprise", "wow"]) == "wow"
    assert quiz_gloss(["plural of Freiheit"]) == ""
