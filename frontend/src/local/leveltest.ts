// The Level Lab's adaptive vocabulary test on the phone (docs/LEVEL_LAB.md, docs/SYNC.md phase 4): a port of
// backend/app/level/vocab_test.py. The model and the result are the computer's (tests/fixtures/engine-cases.json
// checks they agree); the test words come from a pool the computer built from its dictionary (sync/phone_packs.py),
// since the phone has no dictionary to make questions from.
//
// The result is always a range (with the band it suggests), never one exact number. A test is only ever started by
// you, in the app.
import { ENGINE } from "../generated/engine.ts";
import { setStatus } from "./api.ts";
import { ensureLexeme } from "./changelog.ts";
import type { LocalDb } from "./db.ts";
import { applyMeasurement, bandForSize, DEFAULT_K, getProfile, pairwiseSum, solveR50 } from "./engine.ts";
import { LocalApiError, pyJson, pyRound } from "./router.ts";

const T = ENGINE.level_test;
const CATEGORIES = ["right", "wrong", "skip"] as const;
type Category = (typeof CATEGORIES)[number];

function linspace(start: number, stop: number, n: number): number[] {
  const step = (stop - start) / (n - 1);
  return Array.from({ length: n }, (_, i) => (i === n - 1 ? stop : i * step + start));
}
function geomspace(start: number, stop: number, n: number): number[] {
  const out = linspace(Math.log10(start), Math.log10(stop), n).map((e) => 10 ** e);
  out[0] = start;
  out[n - 1] = stop;
  return out;
}

export const GRID = linspace(T.grid[0], T.grid[1], T.grid[2]); // log r50
export const K_GRID: number[] = [...T.k_grid];
const G = GRID.length;
const K = K_GRID.length;
const R50 = GRID.map(Math.exp);
export const CANDIDATES = geomspace(T.candidates[0], T.candidates[1], T.candidates[2]);
const SIZES = Float64Array.from((T.sizes as number[][]).flat()); // expected vocabulary at each (k, r50)
const PSEUDO_AT = new Set<number>(T.pseudo_at);

/** P(known) at a rank for each (k, r50) of the grid, k-major. */
function pKnownGrid(rank: number): Float64Array {
  const out = new Float64Array(K * G);
  for (let k = 0; k < K; k++) for (let g = 0; g < G; g++) out[k * G + g] = 1 / (1 + (rank / R50[g]) ** K_GRID[k]);
  return out;
}

function likelihoods(p: Float64Array, guess: number): Record<Category, Float64Array> {
  const unknownRight = T.infer + ((1 - T.infer) * guess) / T.options;
  const right = new Float64Array(p.length);
  const wrong = new Float64Array(p.length);
  const skip = new Float64Array(p.length);
  for (let i = 0; i < p.length; i++) {
    right[i] = p[i] * (1 - T.slip - T.blank) + (1 - p[i]) * unknownRight;
    wrong[i] = p[i] * T.slip + (((1 - p[i]) * (1 - T.infer) * guess * (T.options - 1)) / T.options);
    skip[i] = p[i] * T.blank + (1 - p[i]) * (1 - T.infer) * (1 - guess);
  }
  return { right, wrong, skip };
}

export interface Answer {
  pseudo: boolean;
  rank: number | null;
  category: Category | string | null;
  ms: number | null;
  word: string;
  gloss?: string | null;
  reading?: string;
}

/** [γ, made-up words shown, made-up words you chose a meaning for]. */
export function guessRate(answers: Answer[]): [number, number, number] {
  const pseudo = answers.filter((a) => a.pseudo && a.category);
  const claimed = pseudo.filter((a) => a.category !== "skip").length;
  return [(T.guess_prior[0] + claimed) / (T.guess_prior[0] + T.guess_prior[1] + pseudo.length), pseudo.length, claimed];
}

const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

/** How long a right answer may take and still count as recognised: 2.2 × your usual time on the commonest words. */
export function slowAfter(answers: Answer[]): number {
  const right = answers
    .filter((a) => !a.pseudo && a.category === "right" && a.ms && a.rank)
    .sort((a, b) => Number(a.rank) - Number(b.rank));
  const times = right.slice(0, Math.max(4, Math.floor(right.length / 2))).map((a) => Number(a.ms));
  if (times.length < 4) return T.slow_ms;
  return Math.min(T.slow_range[1], Math.max(T.slow_range[0], 2.2 * median(times)));
}

/** Weights over the (k, r50) grid, and γ. */
export function posterior(answers: Answer[], priorMu: number): { w: Float64Array; guess: number } {
  const [guess] = guessRate(answers);
  const logW = new Float64Array(K * G);
  for (let k = 0; k < K; k++) {
    const kTerm = -0.5 * ((Math.log(K_GRID[k]) - Math.log(DEFAULT_K)) / T.k_prior_sd) ** 2;
    for (let g = 0; g < G; g++) logW[k * G + g] = -0.5 * ((GRID[g] - priorMu) / T.prior_sd) ** 2 + kTerm;
  }
  const slow = slowAfter(answers);
  for (const answer of answers) {
    if (answer.pseudo || !CATEGORIES.includes(answer.category as Category) || !answer.rank) continue;
    const p = pKnownGrid(answer.rank);
    const table = likelihoods(p, guess)[answer.category as Category];
    const fast = answer.ms ? answer.ms <= slow : false;
    for (let i = 0; i < p.length; i++) {
      let likelihood = table[i];
      if (answer.category === "right" && answer.ms) {
        const known = p[i] * (1 - T.slip - T.blank) * (fast ? T.fast_known : 1 - T.fast_known);
        const unknown = (1 - p[i]) * (T.infer + ((1 - T.infer) * guess) / T.options) * (fast ? T.fast_inferred : 1 - T.fast_inferred);
        likelihood = known + unknown;
      }
      logW[i] += Math.log(likelihood + 1e-12);
    }
  }
  let max = -Infinity;
  for (const v of logW) max = Math.max(max, v);
  const w = logW.map((v) => Math.exp(v - max));
  const total = pairwiseSum(w);
  return { w: w.map((v) => v / total), guess };
}

/** Values at these quantiles of the distribution `w` puts over `values`. */
export function quantiles(w: Float64Array, values: Float64Array, qs: number[]): number[] {
  const order = Array.from(values.keys()).sort((a, b) => values[a] - values[b] || a - b);
  const cumulative = new Float64Array(order.length);
  let running = 0;
  order.forEach((index, i) => {
    running += w[index];
    cumulative[i] = running;
  });
  return qs.map((q) => {
    let lo = 0;
    let hi = cumulative.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (cumulative[mid] < q) lo = mid + 1;
      else hi = mid;
    }
    return values[order[Math.min(lo, order.length - 1)]];
  });
}

const weighted = (w: Float64Array, values: Float64Array) => pairwiseSum(w.map((v, i) => v * values[i]));
const gridOf = (perG: (g: number) => number, perK: (k: number) => number = () => 1) => {
  const out = new Float64Array(K * G);
  for (let k = 0; k < K; k++) for (let g = 0; g < G; g++) out[k * G + g] = perG(g) * perK(k);
  return out;
};

/** Expected information gain (in nats) about (k, r50) from asking a word at each of these ranks. */
export function information(w: Float64Array, guess: number, ranks: number[]): number[] {
  return ranks.map((rank) => {
    const tables = likelihoods(pKnownGrid(rank), guess);
    let entropy = 0;
    let expected = 0;
    for (const c of CATEGORIES) {
      const table = tables[c];
      const predictive = weighted(w, table);
      entropy -= predictive * Math.log(predictive + 1e-12);
      expected -= weighted(w, table.map((v) => v * Math.log(v + 1e-12)));
    }
    return entropy - expected;
  });
}

/** The result from a set of answers: your vocabulary as a range, the band it suggests, each frequency band, each word. */
export function summarise(answers: Answer[], priorMu: number, lang: string) {
  const { w, guess } = posterior(answers, priorMu);
  const [low, mid, high] = quantiles(w, SIZES, [0.05, 0.5, 0.95]);
  const k = weighted(w, gridOf(() => 1, (i) => K_GRID[i]));
  const r50 = solveR50(mid, k);
  const [band, alt] = bandForSize(lang, mid);
  const [bandLow, altLow] = bandForSize(lang, low);
  const [bandHigh, altHigh] = bandForSize(lang, high);
  const real = answers.filter((a) => !a.pseudo);
  const [, shown, claimed] = guessRate(answers);
  const slow = slowAfter(answers);
  const curve = (T.bands as number[][]).map(([lo, hi]) => {
    const known = new Float64Array(K * G);
    for (const rank of linspace(lo, hi, 40)) {
      const p = pKnownGrid(rank);
      for (let i = 0; i < known.length; i++) known[i] += p[i];
    }
    for (let i = 0; i < known.length; i++) known[i] /= 40;
    const [kLow, kHigh] = quantiles(w, known, [0.05, 0.95]);
    const asked = real.filter((a) => lo <= Number(a.rank) && Number(a.rank) <= hi);
    return {
      from: lo, to: hi, known: pyRound(weighted(w, known), 3), low: pyRound(kLow, 3), high: pyRound(kHigh, 3),
      asked: asked.length, right: asked.filter((a) => a.category === "right").length,
    };
  });
  const words = [...real]
    .sort((a, b) => Number(a.rank) - Number(b.rank))
    .map((a) => ({
      word: a.word,
      rank: a.rank,
      meaning: a.gloss ?? null,
      outcome: { right: !a.ms || a.ms <= slow ? "knew" : "worked out", wrong: "missed", skip: "didn't know" }[a.category as Category],
    }));
  return {
    result: {
      version: T.version,
      vocabulary: Math.trunc(pyRound(mid, -1)),
      low: Math.trunc(pyRound(low, -1)),
      high: Math.trunc(pyRound(high, -1)),
      band, band_low: bandLow, band_high: bandHigh,
      jlpt: alt, jlpt_low: altLow, jlpt_high: altHigh,
      r50: pyRound(r50, 1),
      k: pyRound(k, 2),
      words_answered: real.length,
      pseudo_shown: shown,
      pseudo_claimed: claimed,
      guess_rate: pyRound(guess, 3),
      false_alarm_rate: pyRound(guess, 3),
      curve,
      words,
    } as Record<string, unknown>,
    w,
  };
}

// ------------------------------------------------------------------------------------------------ the test, from a pool

export interface PoolWord {
  word: string;
  reading: string;
  rank: number;
  gloss: string;
  pos: string;
  options: string[];
  correct: number;
}
export interface Pool {
  words: PoolWord[];
  pseudo: { word: string; options: string[] }[];
}

interface Item {
  id: number;
  seq: number;
  pseudo: boolean;
  prompt: Record<string, unknown>;
  response: Record<string, unknown> | null;
}

/** A small seeded random source (mulberry32): the same test never opens alike, as on the computer. */
function random(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const gauss = (mu: number, sigma: number) => mu + sigma * Math.sqrt(-2 * Math.log(1 - next())) * Math.cos(2 * Math.PI * next());
  const shuffle = <V>(values: V[]) => {
    for (let i = values.length - 1; i > 0; i--) {
      const j = Math.floor(next() * (i + 1));
      [values[i], values[j]] = [values[j], values[i]];
    }
    return values;
  };
  return { next, gauss, shuffle };
}

function load(db: LocalDb, assessmentId: number) {
  const row = db.get<{ id: number; language_code: string; status: string; result_json: string; method: string }>(
    "SELECT id, language_code, status, result_json, method FROM assessments WHERE id = ?",
    [assessmentId],
  );
  if (!row || row.method !== "vocab_adaptive") throw new LocalApiError(422, "no such vocabulary test");
  const items: Item[] = db
    .all<{ id: number; seq: number; item_type: string; prompt_json: string; response: string | null }>(
      "SELECT id, seq, item_type, prompt_json, response FROM assessment_items WHERE assessment_id = ? ORDER BY seq",
      [assessmentId],
    )
    .map((r) => ({
      id: r.id, seq: r.seq, pseudo: r.item_type === "pseudo_word", prompt: JSON.parse(r.prompt_json),
      response: r.response ? JSON.parse(r.response) : null,
    }));
  return { id: row.id, lang: row.language_code, status: row.status, meta: JSON.parse(row.result_json) as Record<string, unknown>, items };
}

/** A test the phone runs itself (started here); others are the computer's. */
export function isPhoneTest(db: LocalDb, assessmentId: number): boolean {
  const meta = db.value<string>("SELECT result_json FROM assessments WHERE id = ? AND method = 'vocab_adaptive'", [assessmentId]);
  try {
    return meta !== null && JSON.parse(meta).device === "phone";
  } catch {
    return false;
  }
}

function answersOf(items: Item[]): Answer[] {
  const out: Answer[] = [];
  for (const item of items) {
    const response = item.response ?? {};
    let category = response.category as string | undefined;
    if (category === "yes_right" || category === "yes_wrong" || category === "no") {
      category = category === "yes_right" ? "right" : category === "no" ? "skip" : response.choice !== null && response.choice !== undefined ? "wrong" : "skip";
    }
    if (!CATEGORIES.includes(category as Category)) continue;
    out.push({
      pseudo: item.pseudo, rank: (item.prompt.rank as number | null) ?? null, category: category as Category,
      ms: (response.ms as number | null) ?? null, word: String(item.prompt.word), gloss: (item.prompt.gloss as string) ?? null,
      reading: (item.prompt.reading as string) ?? "",
    });
  }
  return out;
}

function priorMu(db: LocalDb, lang: string): number {
  const profile = getProfile(db, lang);
  const r50 = profile?.r50 || 800;
  return Math.log(Math.min(T.prior_range[1], Math.max(T.prior_range[0], r50)));
}

export function start(db: LocalDb, lang: string, pool: Pool, seed = Math.floor(Math.random() * 2 ** 30)) {
  if (pool.words.length < 30) throw new LocalApiError(422, "The vocabulary test needs your computer first: sync with it once.");
  const meta = { version: T.version, prior_mu: priorMu(db, lang), seed, device: "phone" };
  const id = db.run(
    "INSERT INTO assessments (language_code, skill, method, result_json) VALUES (?, 'vocabulary', 'vocab_adaptive', ?)",
    [lang, pyJson(meta)],
  ).lastId;
  return { assessment_id: id, ...next(db, id, pool) };
}

export function answer(db: LocalDb, assessmentId: number, itemId: number, choice: number | null, ms: number | null, pool: Pool, now: Date) {
  const test = load(db, assessmentId);
  if (test.status !== "in_progress") throw new LocalApiError(422, "this test is already finished");
  if (test.meta.version !== T.version) throw new LocalApiError(422, "this test was started by an older version of the app: start a new one");
  const item = test.items.find((i) => i.id === itemId);
  if (!item) throw new LocalApiError(422, "no such word in this test");
  if (item.response) throw new LocalApiError(422, "this word was already answered");
  const options = (item.prompt.options as string[]) ?? [];
  if (choice !== null && !(choice >= 0 && choice < options.length)) throw new LocalApiError(422, "no such option");
  const category = choice === null ? "skip" : choice === item.prompt.correct ? "right" : "wrong";
  const timed = ms && ms >= 150 && ms <= 120_000 ? Math.trunc(ms) : null;
  db.run("UPDATE assessment_items SET response = ?, score = ?, response_ms = ? WHERE id = ?", [
    pyJson({ choice, category, ms: timed }), category === "right" ? 1 : 0, timed, itemId,
  ]);
  return advance(db, assessmentId, pool, now);
}

export function finish(db: LocalDb, assessmentId: number, now: Date) {
  const test = load(db, assessmentId);
  if (test.status !== "in_progress") throw new LocalApiError(422, "this test is already finished");
  const real = answersOf(test.items).filter((a) => !a.pseudo);
  if (real.length < T.min_to_save) {
    db.run("UPDATE assessments SET status = 'abandoned', finished_at = ? WHERE id = ?", [now.toISOString(), assessmentId]);
    return { done: true, abandoned: true, reason: `Fewer than ${T.min_to_save} words answered, so nothing was saved.` };
  }
  return finalize(db, test, now);
}

function advance(db: LocalDb, assessmentId: number, pool: Pool, now: Date) {
  const test = load(db, assessmentId);
  const answers = answersOf(test.items);
  const { w } = posterior(answers, Number(test.meta.prior_mu));
  const meanLogR50 = weighted(w, gridOf((g) => GRID[g]));
  db.run("UPDATE assessment_items SET theta_after = ? WHERE id = ?", [meanLogR50, test.items[test.items.length - 1].id]);
  const real = answers.filter((a) => !a.pseudo);
  const [low, high] = quantiles(w, SIZES, [0.05, 0.95]);
  if (real.length >= T.max_real || (real.length >= T.min_real && high / Math.max(low, 1) <= T.target_ratio)) return finalize(db, test, now);
  return next(db, assessmentId, pool);
}

function next(db: LocalDb, assessmentId: number, pool: Pool) {
  const test = load(db, assessmentId);
  const seq = test.items.length + 1;
  const rng = random(Number(test.meta.seed) + seq * 7919);
  const used = new Set(test.items.map((i) => String(i.prompt.word).toLowerCase()));
  let prompt: Record<string, unknown> | null = null;
  let type = "meaning_choice";
  if (PSEUDO_AT.has(seq)) {
    const fakes = pool.pseudo.filter((p) => !used.has(p.word.toLowerCase()) && p.options.length === T.options);
    if (fakes.length) {
      const fake = fakes[Math.floor(rng.next() * fakes.length)];
      prompt = { word: fake.word, rank: null, pseudo: true, options: rng.shuffle([...fake.options]), correct: -1 };
      type = "pseudo_word";
    }
  }
  if (prompt === null) {
    const realCount = test.items.filter((i) => !i.pseudo).length;
    let target: number;
    if (realCount < T.ladder.length) target = T.ladder[realCount] * Math.exp(rng.gauss(0, 0.2));
    else {
      const { w, guess } = posterior(answersOf(test.items), Number(test.meta.prior_mu));
      const gain = information(w, guess, CANDIDATES);
      const best = gain.map((g, i) => [g, i]).sort((a, b) => b[0] - a[0]).slice(0, 3).map(([, i]) => i);
      target = CANDIDATES[best[Math.floor(rng.next() * best.length)]] * Math.exp(rng.gauss(0, 0.12));
    }
    target = Math.min(Math.max(target, 20), 30_000);
    const near = pool.words
      .filter((word) => !used.has(word.word.toLowerCase()) && word.options.length === T.options)
      .sort((a, b) => Math.abs(Math.log(a.rank / target)) - Math.abs(Math.log(b.rank / target)))[0];
    if (!near) throw new LocalApiError(422, "could not find a suitable test word: sync with your computer to get more");
    const options = rng.shuffle([...near.options]);
    prompt = { word: near.word, reading: near.reading, rank: near.rank, gloss: near.gloss, pos: near.pos, options, correct: options.indexOf(near.gloss) };
  }
  const itemId = db.run(
    "INSERT INTO assessment_items (assessment_id, seq, item_type, difficulty, prompt_json) VALUES (?, ?, ?, ?, ?)",
    [assessmentId, seq, type, prompt.rank ? Math.log(Number(prompt.rank)) : null, pyJson(prompt, false)],
  ).lastId;
  const answered = test.items.filter((i) => !i.pseudo && i.response).length;
  return { done: false, item: { id: itemId, seq, word: prompt.word, options: prompt.options, answered, typical_length: T.typical } };
}

function finalize(db: LocalDb, test: ReturnType<typeof load>, now: Date) {
  const answers = answersOf(test.items);
  const { result, w } = summarise(answers, Number(test.meta.prior_mu), test.lang);
  return db.tx(() => {
    const profile = applyMeasurement(db, test.lang, { r50: Number(result.r50), k: Number(result.k), size: Number(result.vocabulary) }, now);
    result.profile_version = profile.version;
    const mu = weighted(w, gridOf((g) => GRID[g]));
    const sd = Math.sqrt(weighted(w, gridOf((g) => (GRID[g] - mu) ** 2)));
    const words = result.words as { outcome: string }[];
    const stamp = now.toISOString();
    db.run(
      "UPDATE assessments SET status = 'done', theta = ?, theta_se = ?, raw_score = ?, result_json = ?, finished_at = ? WHERE id = ?",
      [mu, sd, words.filter((x) => x.outcome === "knew" || x.outcome === "worked out").length / Math.max(1, words.length),
        pyJson({ ...test.meta, ...result }, false), stamp, test.id],
    );
    db.run(
      "INSERT INTO skill_estimates (language_code, skill, theta, theta_se, band, band_low, band_high, last_tested_at, updated_at) " +
        "VALUES (?, 'vocabulary', ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(language_code, skill) DO UPDATE SET theta = excluded.theta, " +
        "theta_se = excluded.theta_se, band = excluded.band, band_low = excluded.band_low, band_high = excluded.band_high, " +
        "last_tested_at = excluded.last_tested_at, updated_at = excluded.updated_at",
      [test.lang, mu, sd, result.band, result.band_low, result.band_high, stamp, stamp],
    );
    markWords(db, test.lang, answers, slowAfter(answers), now);
    return { done: true, result };
  });
}

/** Words recognised at once become known; ones worked out slowly, familiar; the rest are noted as met. */
function markWords(db: LocalDb, lang: string, answers: Answer[], slow: number, now: Date) {
  const stamp = now.toISOString();
  for (const answer of answers) {
    if (answer.pseudo) continue;
    const reading = answer.reading ?? "";
    const lexemeId = ensureLexeme(db, lang, answer.word, reading, "", answer.rank);
    const current = db.value<string>("SELECT status FROM user_words WHERE lexeme_id = ?", [lexemeId]);
    if (answer.category === "right") {
      const status = !answer.ms || answer.ms <= slow ? "known" : "familiar";
      if (current !== "known" && current !== "ignored" && (status === "known" || current === null || current === "seen" || current === "learning")) {
        setStatus(db, lang, answer.word, reading, status, { rank: answer.rank, event: "test_known", now });
      }
      continue;
    }
    db.run(
      "INSERT OR IGNORE INTO user_words (lexeme_id, status, p_known, first_seen_at, last_seen_at) VALUES (?, 'seen', 0.1, ?, ?)",
      [lexemeId, stamp, stamp],
    );
    db.run("INSERT INTO word_events (lexeme_id, event, value) VALUES (?, 'test_unknown', ?)", [lexemeId, answer.category]);
  }
}
