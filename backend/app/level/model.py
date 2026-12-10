"""The Level Lab's model and its choice of questions, with no database and no AI (docs/LEVEL_LAB.md).

The app (app/level/vocab_test.py) and the simulator (app/level/simulate.py) both run exactly this code, so what the
simulations measure is what the test does.

You know the word at frequency rank r with probability p = 1 / (1 + (r / r50)^k): r50 is your frontier (the rank
where you know half the words), k how sharply your knowledge falls off past it. Both are estimated on a grid from
every answer. Each kind of question has its own likelihood:

    choice    pick the meaning from four or say "I don't know": guessing (γ, from made-up words), slips, working a
              word out (ε), and how long a right answer took;
    typed     type the meaning: no guessing; a slip, a blank, working it out; marked by the dictionary (certain) or
              by the AI (wrong with the probability measured in its marking check);
    sentence  translate a sentence: each target word is judged on its own, like a typed answer, but the sentence
              around it helps more (a larger ε).

The test asks easier words first, then each next word where its answer is expected to narrow the range of your
vocabulary the most. It stops once the 90% range is within ×1.5 and the band is settled, after every stage, or at
100 questions: simulation shows that more questions than that no longer make the result more accurate, only more
confident than it should be.
"""

from __future__ import annotations

import math
import random
import statistics
from dataclasses import dataclass, field
from typing import Any

import numpy as np

from app.engine.vocab_model import DEFAULT_K, expected_vocabulary

GRID = np.linspace(math.log(50), math.log(40_000), 161)  # log r50
K_GRID = np.array([1.2, 1.6, 2.0, 2.5, 3.2, 4.0])
K_PRIOR_SD = 0.35  # in log k, around 2.5
PRIOR_SD = 1.4  # in log r50, around what the app thought before the test
PRIOR_RANGE = (300.0, 12_000.0)  # a profile from an earlier, broken measurement can't pull the prior to an extreme
SLIP, BLANK, INFER = 0.04, 0.03, 0.08  # multiple choice
GUESS_PRIOR = (1.0, 5.0)  # Beta prior on guessing instead of "I don't know" (about one guess in six)
FAST_KNOWN, FAST_INFERRED = 0.85, 0.35  # P(a right answer is quick | known), P(… | worked out)
SLOW_MS, SLOW_RANGE = 7000, (4500, 12000)  # a right answer slower than this (or 2.2 × your usual) counts as slow
OPTIONS = 4
# typed and sentence answers: (slip, blank, ε, how often someone who doesn't know a word types a wrong meaning
# rather than "I don't know")
TYPED = (0.04, 0.04, 0.04, 0.4)
SENTENCE = (0.06, 0.03, 0.15, 0.7)
MARKER_ERROR = 0.06  # when a test has no measured marker error (older tests, the simulator's default)
CANDIDATES = np.geomspace(80, 30_000, 50)
BANDS = ((1, 1000), (1001, 2000), (2001, 4000), (4001, 8000), (8001, 16000), (16001, 32000))
CATEGORIES = ("right", "wrong", "skip")


@dataclass(frozen=True)
class Plan:
    """How a test runs: its stages (kind, number of questions), then more questions of `extend` until it is precise
    enough, and when it stops."""

    stages: tuple[tuple[str, int], ...] = (("choice", 15), ("typed", 12), ("sentence", 5))
    extend: str | None = "choice"  # as accurate as more typed answers in simulation, in about half the time
    target_ratio: float = 1.5  # the 90% range's high / low
    band_sure: float | None = 0.9  # and the band at least this likely (or the range within two neighbouring bands)
    max_items: int = 100  # a safety stop, never a goal
    min_items: int = 0
    pseudo_at: tuple[int, ...] = (4, 9, 14, 40, 55, 70, 85, 100)  # made-up words here, when the question is multiple choice
    ladder: tuple[float, ...] = (0.25, 0.5, 1.0)  # the first words, as a share of the starting estimate's r50
    ladder_absolute: bool = False  # version 2: the ladder is ranks, not shares
    sentence_targets: int = 2
    objective: str = "size"  # pick words that narrow the vocabulary range ("size") or, as version 2, (r50, k) ("joint")

    def stage(self, counts: dict[str, int]) -> str | None:
        """The kind of the next question, from how many of each kind were asked; None when the stages are done and
        the plan doesn't extend."""
        for kind, n in self.stages:
            if counts.get(kind, 0) < n:
                return kind
        return self.extend

    def stages_done(self, counts: dict[str, int]) -> bool:
        return all(counts.get(kind, 0) >= n for kind, n in self.stages)


PLAN = Plan()
TYPED_ONLY = Plan(stages=(("typed", 22), ("sentence", 5)), extend="typed", pseudo_at=())
VERSION_2 = Plan(stages=(("choice", 50),), extend=None, target_ratio=1.9, band_sure=None, max_items=50, min_items=30,
                 pseudo_at=(5, 12, 19, 26, 33, 40, 47), ladder=(700, 2500, 8000), ladder_absolute=True,
                 objective="joint")
PLANS = {"v3": PLAN, "v3-typed-only": TYPED_ONLY, "v2": VERSION_2}


# ------------------------------------------------------------------ the model

_SIZES: np.ndarray | None = None


def sizes() -> np.ndarray:
    """Expected vocabulary for every (k, r50) on the grid."""
    global _SIZES
    if _SIZES is None:
        _SIZES = np.array([[expected_vocabulary(round(math.exp(g), 3), float(k)) for g in GRID] for k in K_GRID])
    return _SIZES


def p_known(rank: float | np.ndarray) -> np.ndarray:
    """P(known) for each (k, r50) on the grid; with an array of ranks, shape (ranks, k, r50)."""
    r50 = np.exp(GRID)[None, :]
    k = K_GRID[:, None]
    ranks = np.atleast_1d(np.asarray(rank, dtype=float))[:, None, None]
    return np.squeeze(1.0 / (1.0 + (ranks / r50) ** k), axis=0) if np.ndim(rank) == 0 else 1.0 / (1.0 + (ranks / r50) ** k)


def _choice_tables(p: np.ndarray, guess: float) -> dict[str, np.ndarray]:
    unknown_right = INFER + (1 - INFER) * guess / OPTIONS
    return {
        "right": p * (1 - SLIP - BLANK) + (1 - p) * unknown_right,
        "wrong": p * SLIP + (1 - p) * (1 - INFER) * guess * (OPTIONS - 1) / OPTIONS,
        "skip": p * BLANK + (1 - p) * (1 - INFER) * (1 - guess),
    }


def _open_tables(p: np.ndarray, params: tuple[float, float, float, float]) -> dict[str, np.ndarray]:
    """What a typed or translated answer really is, before marking: right, wrong, or "I don't know"."""
    slip, blank, infer, attempt = params
    return {
        "right": p * (1 - slip - blank) + (1 - p) * infer,
        "wrong": p * slip + (1 - p) * (1 - infer) * attempt,
        "skip": p * blank + (1 - p) * (1 - infer) * (1 - attempt),
    }


def tables(kind: str, p: np.ndarray, guess: float, error: float) -> dict[str, np.ndarray]:
    """P(each observed answer) for a question of this kind; for typed and sentence answers the AI's marks may be
    wrong with probability `error` (right and wrong swap)."""
    if kind == "choice":
        return _choice_tables(p, guess)
    true = _open_tables(p, TYPED if kind == "typed" else SENTENCE)
    wrong = true["wrong"] + true["skip"]
    return {
        "right": true["right"] * (1 - error) + wrong * error,
        "wrong": wrong * (1 - error) + true["right"] * error,
        "skip": np.zeros_like(true["skip"]),
    }


def likelihood(answer: dict[str, Any], p: np.ndarray, guess: float, error: float, slow: float) -> np.ndarray:
    kind = answer.get("kind") or "choice"
    category = answer["category"]
    if kind == "choice":
        table = _choice_tables(p, guess)
        if category == "right" and answer.get("ms"):
            fast = answer["ms"] <= slow
            known = p * (1 - SLIP - BLANK) * (FAST_KNOWN if fast else 1 - FAST_KNOWN)
            unknown = (1 - p) * (INFER + (1 - INFER) * guess / OPTIONS) * (FAST_INFERRED if fast else 1 - FAST_INFERRED)
            return known + unknown
        return table[category]
    true = _open_tables(p, TYPED if kind == "typed" else SENTENCE)
    # A wrong meaning and "I don't know" both say the word isn't known; how often someone tries rather than skips
    # differs from person to person, so the model doesn't read anything into which of the two it was.
    true = {"right": true["right"], "wrong": true["wrong"] + true["skip"]}
    if category == "skip":
        category, answer = "wrong", {**answer, "by": "dictionary"}  # nothing to mark: no marking error
    if category == "partial":  # the right area, not the meaning: it could be either
        return 0.5 * (true["right"] + true["wrong"])
    if answer.get("by") == "dictionary":  # one of the dictionary's meanings: no marking error
        return true["right"] if category == "right" else true["wrong"]
    if category == "right":
        return true["right"] * (1 - error) + true["wrong"] * error
    return true["wrong"] * (1 - error) + true["right"] * error


def guess_rate(answers: list[dict[str, Any]]) -> tuple[float, int, int]:
    """(γ, made-up words shown, made-up words you chose a meaning for)."""
    pseudo = [a for a in answers if a["pseudo"] and a.get("category")]
    claimed = sum(1 for a in pseudo if a["category"] != "skip")
    return (GUESS_PRIOR[0] + claimed) / (GUESS_PRIOR[0] + GUESS_PRIOR[1] + len(pseudo)), len(pseudo), claimed


def slow_after(answers: list[dict[str, Any]]) -> float:
    """How long a right multiple-choice answer may take and still count as recognised: 2.2 × your usual time on the
    commonest words you got right (the ones you surely know), so a slow reader isn't marked down everywhere."""
    right = sorted((a for a in answers if not a["pseudo"] and (a.get("kind") or "choice") == "choice"
                    and a.get("category") == "right" and a.get("ms") and a.get("rank")), key=lambda a: a["rank"])
    times = [a["ms"] for a in right[: max(4, len(right) // 2)]]
    if len(times) < 4:
        return SLOW_MS
    return float(min(SLOW_RANGE[1], max(SLOW_RANGE[0], 2.2 * statistics.median(times))))


OBSERVED = {"right", "wrong", "skip", "partial"}


def posterior(answers: list[dict[str, Any]], prior_mu: float, error: float = MARKER_ERROR) -> tuple[np.ndarray, float]:
    """Weights over the (k, r50) grid, and γ. `answers`: {pseudo, kind, rank, category, by, ms}."""
    guess, _, _ = guess_rate(answers)
    log_k = np.log(K_GRID)[:, None]
    log_w = -0.5 * ((GRID[None, :] - prior_mu) / PRIOR_SD) ** 2 - 0.5 * ((log_k - math.log(DEFAULT_K)) / K_PRIOR_SD) ** 2
    log_w = np.broadcast_to(log_w, (len(K_GRID), len(GRID))).copy()
    slow = slow_after(answers)
    for answer in answers:
        if answer["pseudo"] or answer.get("category") not in OBSERVED or not answer.get("rank"):
            continue
        log_w += np.log(likelihood(answer, p_known(answer["rank"]), guess, error, slow) + 1e-12)
    w = np.exp(log_w - log_w.max())
    return w / w.sum(), guess


def quantiles(w: np.ndarray, values: np.ndarray, qs: tuple[float, ...]) -> list[float]:
    order = np.argsort(values, axis=None)
    flat_values, flat_w = values.ravel()[order], w.ravel()[order]
    cumulative = np.cumsum(flat_w)
    return [float(flat_values[min(int(np.searchsorted(cumulative, q)), len(flat_values) - 1)]) for q in qs]


def narrowing(w: np.ndarray, guess: float, ranks: np.ndarray, kind: str = "choice", error: float = MARKER_ERROR) -> np.ndarray:
    """How much asking a word of this kind at each rank is expected to narrow the range of what the test reports
    (log vocabulary): its variance now minus its expected variance after the answer."""
    p = p_known(ranks)  # (ranks, k, r50)
    table = tables(kind, p, guess, error)
    stacked = np.stack([table[c] for c in CATEGORIES])  # (category, ranks, k, r50)
    target = np.log(sizes())[None, None]
    joint = stacked * w[None, None]  # (category, ranks, k, r50)
    mass = joint.sum(axis=(2, 3))  # P(category) for each rank
    mean = (joint * target).sum(axis=(2, 3)) / np.maximum(mass, 1e-300)
    second = (joint * target**2).sum(axis=(2, 3)) / np.maximum(mass, 1e-300)
    after = np.sum(mass * (second - mean**2), axis=0)
    now_mean = float(np.sum(w * np.log(sizes())))
    now = float(np.sum(w * np.log(sizes()) ** 2)) - now_mean**2
    return now - after


def information(w: np.ndarray, guess: float, ranks: np.ndarray, kind: str = "choice", error: float = MARKER_ERROR) -> np.ndarray:
    """Expected information gain (in nats) about (k, r50) from asking a word of this kind at each of these ranks."""
    p = p_known(ranks)  # (ranks, k, r50)
    table = tables(kind, p, guess, error)
    stacked = np.stack([table[c] for c in CATEGORIES])  # (category, ranks, k, r50)
    predictive = np.einsum("cnkg,kg->cn", stacked, w)
    entropy = -np.sum(predictive * np.log(predictive + 1e-12), axis=0)
    expected = -np.einsum("cnkg,kg->n", stacked * np.log(stacked + 1e-12), w)
    return entropy - expected


# ------------------------------------------------------------------ bands


def band_table(baselines: dict[str, Any], alt: str | None) -> list[tuple[float, str]]:
    bands = baselines.get("vocab_bands") or {}
    return [(float(t), str(n)) for t, n in (bands.get(alt) if alt else None) or bands.get("cefr") or []]


def band_index(table: list[tuple[float, str]], size: float) -> int:
    index = 0
    for n, (threshold, _name) in enumerate(table):
        if size >= threshold:
            index = n
    return index


def band_spread(w: np.ndarray, table: list[tuple[float, str]]) -> dict[str, Any]:
    """How sure the band is: the likeliest band and its probability, and the bands at the 90% range's ends."""
    if not table:
        return {"band": None, "p": 0.0, "low": None, "high": None, "settled": True}
    grid_sizes = sizes()
    thresholds = np.array([t for t, _ in table])
    index = np.searchsorted(thresholds, grid_sizes, side="right") - 1
    mass = np.array([float(w[index == i].sum()) for i in range(len(table))])
    best = int(np.argmax(mass))
    low, high = quantiles(w, grid_sizes, (0.05, 0.95))
    lo, hi = band_index(table, low), band_index(table, high)
    return {"band": table[best][1], "p": round(float(mass[best]), 3), "low": table[lo][1], "high": table[hi][1],
            "settled": hi - lo <= 1}


# ------------------------------------------------------------------ the next question


@dataclass
class State:
    """A test so far, as the planner sees it: what was asked (kinds, in order) and every answer."""

    prior_mu: float
    seed: int
    error: float = MARKER_ERROR
    asked: list[dict[str, Any]] = field(default_factory=list)  # {kind, pseudo}
    answers: list[dict[str, Any]] = field(default_factory=list)  # {pseudo, kind, rank, category, by, ms}

    def counts(self) -> dict[str, int]:
        out: dict[str, int] = {}
        for item in self.asked:
            if not item["pseudo"]:
                out[item["kind"]] = out.get(item["kind"], 0) + 1
        return out

    def real(self) -> int:
        return sum(1 for item in self.asked if not item["pseudo"])


def next_question(state: State, plan: Plan = PLAN) -> dict[str, Any] | None:
    """{kind, pseudo, ranks}: the kind of the next question and the rank(s) of its word(s); None when the stages are
    done and the plan doesn't extend."""
    seq = len(state.asked) + 1
    rng = random.Random(state.seed + seq * 7919)
    kind = plan.stage(state.counts())
    if kind is None:
        return None
    if kind == "choice" and seq in plan.pseudo_at:
        return {"kind": "choice", "pseudo": True, "ranks": []}
    real = state.real()
    if real < len(plan.ladder):  # easy words first, so no one starts with a wall of unknown words
        base = plan.ladder[real] if plan.ladder_absolute else plan.ladder[real] * math.exp(state.prior_mu)
        target = float(min(max(base * math.exp(rng.gauss(0, 0.2)), 60), 30_000))
        ranks = [target] if kind != "sentence" else [target, target * 1.3]
        return {"kind": kind, "pseudo": False, "ranks": [int(r) for r in ranks]}
    w, guess = posterior(state.answers, state.prior_mu, state.error)
    gain = (narrowing if plan.objective == "size" else information)(w, guess, CANDIDATES, kind, state.error)
    order = list(np.argsort(-gain))
    if kind == "sentence":
        # two words a little apart, both among the most telling ranks
        first = int(rng.choice(order[:3]))
        second = next((i for i in order[1:8] if abs(int(i) - first) >= 2), order[1])
        ranks = [CANDIDATES[first], CANDIDATES[int(second)]][: plan.sentence_targets]
    else:
        ranks = [CANDIDATES[int(rng.choice(order[:3]))]]  # one of the three most telling ranks, so no two tests are alike
    return {"kind": kind, "pseudo": False,
            "ranks": [int(min(max(r * math.exp(rng.gauss(0, 0.12)), 20), 30_000)) for r in ranks]}


def precision(state: State, table: list[tuple[float, str]]) -> dict[str, Any]:
    w, _ = posterior(state.answers, state.prior_mu, state.error)
    low, median, high = quantiles(w, sizes(), (0.05, 0.5, 0.95))
    return {"low": low, "median": median, "high": high, "ratio": high / max(low, 1.0), "band": band_spread(w, table)}


def should_stop(state: State, plan: Plan, table: list[tuple[float, str]]) -> tuple[bool, str]:
    """(stop, why): 'precise' once the stages are done and the range and band are precise enough; 'cap' at the safety
    cap; 'done' when the plan has nothing more to ask."""
    real = state.real()
    if real >= plan.max_items:
        return True, "cap"
    if real < plan.min_items or not (plan.stages_done(state.counts()) or plan.min_items):
        return False, ""  # version 2 checks from its minimum on; version 3 once every stage is done
    now = precision(state, table)
    band = now["band"]
    band_ok = plan.band_sure is None or band["p"] >= plan.band_sure or band["settled"]
    if now["ratio"] <= plan.target_ratio and band_ok:
        return True, "precise"
    if plan.extend is None:
        return True, "done"
    return False, ""
