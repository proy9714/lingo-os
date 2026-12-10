"""Simulated learners take the Level Lab test, to measure how precise it is (docs/LEVEL_LAB.md).

Each simulated learner has a true vocabulary curve (r50, k) and habits: how often they guess on multiple choice, how
often they type a wrong meaning rather than "I don't know", how much a sentence helps them work a word out. The AI
marker gets marks wrong at its own true rate, and the test only knows the rate its marking check measured (16
verdicts). The starting profile can be badly wrong. Every test runs the app's own planner and model
(app/level/model.py), so the figures are the test's, not a sketch of it.

`lingo level simulate` prints the comparison between plans (version 2, version 3, version 3 with typed answers only).
"""

from __future__ import annotations

import math
import random
import statistics
from concurrent.futures import ProcessPoolExecutor
from dataclasses import dataclass
from typing import Any

from app.engine.vocab_model import expected_vocabulary
from app.level import model as m

SECONDS = {"choice": 6, "typed": 14, "sentence": 40}  # rough time per question, for the length estimate


@dataclass(frozen=True)
class Learner:
    r50: float
    k: float
    guess: float = 0.2  # multiple choice: guesses instead of "I don't know"
    attempt: float = 0.4  # typed: types a wrong meaning instead of "I don't know"
    infer_typed: float = 0.04
    infer_sentence: float = 0.15
    slip: float = 0.04
    marker_error: float = 0.05  # the AI's true rate of wrong marks
    dictionary_share: float = 0.5  # right typed answers that match a dictionary meaning (marked without the AI)
    start_factor: float = 1.0  # the starting profile's r50 as a multiple of the true one
    quick_known: float = 0.85  # multiple choice: share of right answers on known words given quickly
    quick_guess: float = 0.35  # … and of lucky guesses

    @property
    def vocabulary(self) -> float:
        return expected_vocabulary(self.r50, self.k)

    def knows(self, rank: float, rng: random.Random) -> bool:
        return rng.random() < 1 / (1 + (rank / self.r50) ** self.k)

    def _mark(self, right: bool, rng: random.Random) -> tuple[str, str]:
        if right and rng.random() < self.dictionary_share:
            return "right", "dictionary"
        flipped = rng.random() < self.marker_error
        return ("right" if right != flipped else "wrong"), "ai"

    def answer(self, kind: str, rank: float, rng: random.Random) -> dict[str, Any]:
        known = self.knows(rank, rng)
        if kind == "choice":
            # answer times overlap as in real tests: most known words are quick, some aren't; some guesses are quick
            quick = lambda share: rng.randint(1500, 4500) if rng.random() < share else rng.randint(6500, 14000)  # noqa: E731
            if known:
                return {"category": "right" if rng.random() < 1 - self.slip else "wrong", "ms": quick(self.quick_known)}
            if rng.random() < self.guess:
                return {"category": "right" if rng.random() < 0.25 else "wrong", "ms": quick(self.quick_guess)}
            return {"category": "skip", "ms": rng.randint(1000, 3000)}
        if kind == "typed":
            if known:
                roll = rng.random()
                if roll < 0.03:
                    return {"category": "skip", "by": "blank"}
                right = roll >= 0.03 + self.slip
            elif rng.random() < self.infer_typed:
                right = True
            elif rng.random() < self.attempt:
                right = False
            else:
                return {"category": "skip", "by": "blank"}
        else:  # a word in a sentence: always marked by the AI
            right = (rng.random() >= self.slip) if known else rng.random() < self.infer_sentence
            flipped = rng.random() < self.marker_error
            return {"category": "right" if right != flipped else "wrong", "by": "ai"}
        category, by = self._mark(right, rng)
        return {"category": category, "by": by}


def measured_error(learner: Learner, rng: random.Random, verdicts: int = 16) -> float:
    """What the marking check would measure for this marker: misses + 1 out of verdicts + 2."""
    misses = sum(1 for _ in range(verdicts) if rng.random() < learner.marker_error)
    return (misses + 1) / (verdicts + 2)


def take(learner: Learner, plan: m.Plan, seed: int, table: list[tuple[float, str]]) -> dict[str, Any]:
    """One whole test; the result as the app would report it, with the truth beside it."""
    rng = random.Random(seed)
    prior = min(m.PRIOR_RANGE[1], max(m.PRIOR_RANGE[0], learner.r50 * learner.start_factor))
    error = measured_error(learner, rng) if any(kind != "choice" for kind, _ in plan.stages) else m.MARKER_ERROR
    state = m.State(prior_mu=math.log(prior), seed=seed, error=error)
    why = "done"
    while True:
        question = m.next_question(state, plan)
        if question is None:
            break
        kind = question["kind"]
        state.asked.append({"kind": kind, "pseudo": question["pseudo"]})
        if question["pseudo"]:
            state.answers.append({"pseudo": True, "kind": "choice", "rank": None,
                                  "category": "wrong" if rng.random() < learner.guess else "skip", "ms": None})
        else:
            for rank in question["ranks"]:
                state.answers.append({"pseudo": False, "kind": kind, "rank": rank, **learner.answer(kind, rank, rng)})
        stop, why = m.should_stop(state, plan, table)
        if stop:
            break
    result = m.precision(state, table)
    truth = learner.vocabulary
    counts = state.counts()
    true_band = table[m.band_index(table, truth)][1] if table else None
    return {
        "truth": truth, "low": result["low"], "median": result["median"], "high": result["high"],
        "ratio": result["ratio"], "covered": result["low"] <= truth <= result["high"],
        "error": abs(math.log(result["median"] / truth)), "questions": state.real(), "counts": counts,
        "minutes": sum(SECONDS[k] * n for k, n in counts.items()) / 60, "stop": why,
        "band_right": result["band"]["band"] == true_band, "band_p": result["band"]["p"],
    }


def learners(n: int, seed: int = 1) -> list[Learner]:
    """A spread of learners: vocabularies from about 150 to 25,000 words, every kind of habit, starting profiles up
    to four times too high or too low, and markers from perfect to wrong one time in ten."""
    rng = random.Random(seed)
    out = []
    for _ in range(n):
        out.append(Learner(
            r50=math.exp(rng.uniform(math.log(120), math.log(14_000))),
            k=rng.choice([1.6, 2.0, 2.5, 3.2]),
            guess=rng.uniform(0.0, 0.6),
            attempt=rng.uniform(0.1, 0.7),
            infer_typed=rng.choice([0.02, 0.04, 0.08]),
            infer_sentence=rng.choice([0.08, 0.15, 0.25]),
            marker_error=rng.choice([0.0, 0.03, 0.06, 0.1]),
            dictionary_share=rng.uniform(0.3, 0.7),
            start_factor=rng.choice([0.25, 0.5, 1.0, 2.0, 4.0]),
            quick_known=rng.uniform(0.7, 0.95),
            quick_guess=rng.uniform(0.2, 0.6),
        ))
    return out


def _pct(values: list[float], q: float) -> float:
    ordered = sorted(values)
    return ordered[min(len(ordered) - 1, int(q * len(ordered)))]


def _take(job: tuple) -> dict[str, Any]:
    return take(*job)


def compare(plans: dict[str, m.Plan], n: int = 120, seed: int = 1, baselines: dict[str, Any] | None = None,
            alt: str | None = None, workers: int = 1) -> dict[str, Any]:
    """Every plan on the same learners: how often the 90% range holds the truth, how far off the middle is, how wide
    the range is, how often the band is right, and how long the test takes."""
    table = m.band_table(baselines or {"vocab_bands": {"cefr": [[0, "A1"], [1000, "A2"], [2000, "B1"], [3500, "B2"],
                                                                [6000, "C1"], [10000, "C2"]]}}, alt)
    people = learners(n, seed)
    out: dict[str, Any] = {"learners": n, "plans": {}}
    for name, plan in plans.items():
        jobs = [(person, plan, seed * 100_003 + i, table) for i, person in enumerate(people)]
        if workers > 1:
            with ProcessPoolExecutor(max_workers=workers) as pool:
                runs = list(pool.map(_take, jobs, chunksize=4))
        else:
            runs = [_take(job) for job in jobs]
        out["plans"][name] = {
            "coverage": round(sum(r["covered"] for r in runs) / n, 3),
            "median_error_pct": round(100 * (math.exp(statistics.median(r["error"] for r in runs)) - 1), 1),
            "p90_error_pct": round(100 * (math.exp(_pct([r["error"] for r in runs], 0.9)) - 1), 1),
            "median_ratio": round(statistics.median(r["ratio"] for r in runs), 2),
            "p90_ratio": round(_pct([r["ratio"] for r in runs], 0.9), 2),
            "band_right": round(sum(r["band_right"] for r in runs) / n, 3),
            "median_questions": statistics.median(r["questions"] for r in runs),
            "p90_questions": _pct([r["questions"] for r in runs], 0.9),
            "median_minutes": round(statistics.median(r["minutes"] for r in runs), 1),
            "capped": round(sum(r["stop"] == "cap" for r in runs) / n, 3),
        }
    return out
