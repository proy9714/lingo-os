"""The vocabulary test's model (app/level/vocab_test.py) and word bank (app/level/items.py)."""

from __future__ import annotations

import math
import random

import numpy as np

from app.engine.vocab_model import expected_vocabulary, p_known, solve_r50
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


def _learner_answer(rng: random.Random, rank: int, r50: float, k: float, guess: float) -> dict:
    if rng.random() < 1 / (1 + (rank / r50) ** k):  # knows it: quick and nearly always right
        return {"category": "right" if rng.random() < 0.95 else "wrong", "ms": rng.randint(1500, 4000)}
    if rng.random() < guess:  # doesn't, and guesses
        return {"category": "right" if rng.random() < 0.25 else "wrong", "ms": rng.randint(4000, 9000)}
    return {"category": "skip", "ms": rng.randint(1000, 3000)}


def _take_test(r50: float, k: float, guess: float, seed: int, prior: float = 800.0) -> tuple[list[dict], float]:
    """Runs the adaptive test as the app does (same ladder, same choice of words, same stopping rule)."""
    rng = random.Random(seed)
    mu = math.log(min(vt.PRIOR_RANGE[1], max(vt.PRIOR_RANGE[0], prior)))
    answers: list[dict] = []
    seq = 0
    while True:
        seq += 1
        if seq in vt.PSEUDO_AT:
            answers.append({"pseudo": True, "rank": None, "category": "wrong" if rng.random() < guess else "skip", "ms": None})
            continue
        real = [a for a in answers if not a["pseudo"]]
        if len(real) < len(vt.LADDER):
            target = vt.LADDER[len(real)]
        else:
            w, g = vt.posterior(answers, mu)
            target = float(vt.CANDIDATES[int(np.argmax(vt.information(w, g, vt.CANDIDATES)))])
        rank = int(min(max(target * math.exp(rng.gauss(0, 0.12)), 20), 30_000))
        answers.append({"pseudo": False, "rank": rank, **_learner_answer(rng, rank, r50, k, guess)})
        w, _ = vt.posterior(answers, mu)
        low, high = vt._quantiles(w, vt.sizes(), (0.05, 0.95))
        if len(real) + 1 >= vt.MAX_REAL or (len(real) + 1 >= vt.MIN_REAL and high / low <= vt.TARGET_RATIO):
            return answers, mu


def test_simulated_learners_are_measured_within_the_range() -> None:
    hits, errors = 0, []
    cases = [(500, 2.5, 0.1), (2_000, 2.0, 0.3), (7_000, 3.0, 0.1), (12_000, 2.5, 0.5)]
    for r50, k, guess in cases:
        truth = expected_vocabulary(r50, k)
        for seed in range(3):
            answers, mu = _take_test(r50, k, guess, seed, prior=27_500)  # even from a wildly wrong starting profile
            w, _ = vt.posterior(answers, mu)
            low, median, high = vt._quantiles(w, vt.sizes(), (0.05, 0.5, 0.95))
            hits += low <= truth <= high
            errors.append(abs(math.log(median / truth)))
            assert sum(1 for a in answers if not a["pseudo"]) <= vt.MAX_REAL
    assert hits >= 10, hits  # a 90% range should hold the truth nearly every time
    assert float(np.median(errors)) < 0.2, errors


def test_guessing_on_made_up_words_raises_the_guess_rate() -> None:
    honest = [{"pseudo": True, "rank": None, "category": "skip", "ms": None}] * 6
    guesser = [{"pseudo": True, "rank": None, "category": "wrong", "ms": None}] * 6
    assert vt.guess_rate(honest)[0] < 0.1
    assert vt.guess_rate(guesser)[0] > 0.5


def test_a_guesser_is_not_rated_higher_for_lucky_answers() -> None:
    honest, mu = _take_test(2_000, 2.5, 0.0, seed=7)
    guesser, _ = _take_test(2_000, 2.5, 0.8, seed=7)
    size = lambda answers: vt._quantiles(vt.posterior(answers, mu)[0], vt.sizes(), (0.5,))[0]  # noqa: E731
    truth = expected_vocabulary(2_000, 2.5)
    assert abs(math.log(size(guesser) / truth)) < 0.45
    assert abs(math.log(size(honest) / truth)) < 0.3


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
