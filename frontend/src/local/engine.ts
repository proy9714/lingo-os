// The light engine on the phone (docs/SYNC.md, phase 4): a port of the computer's level model, starting estimate and
// difficulty scoring (backend/app/engine, app/services/estimate.py, calibration.py, content.py), so the phone works
// out your level and how hard a text is without the computer. Its settings come from the computer
// (generated/engine.ts, written by `lingo phone export`), and tests check it gives the computer's answers for the same
// cases (tests/fixtures/engine-cases.json).
//
// Level estimates are always ranges with a confidence value, never one exact number.
import { ENGINE } from "../generated/engine.ts";
import { LANGUAGE_CATALOG } from "../generated/languages.ts";
import type { LocalDb } from "./db.ts";
import { pyJson, pyRound, setting } from "./router.ts";

interface Step {
  level: number;
  hours: number;
  words: number;
  label: string;
}
export interface Baselines {
  roadmap?: Step[];
  vocab_bands?: Record<string, [number, string][]>;
  difficulty_divisor?: Record<string, number>;
}
export interface ExamLevel {
  id: string;
  label: string;
  level: string;
}
export interface Exam {
  id: string;
  name: string;
  levels: ExamLevel[];
}

export const BASELINES = ENGINE.baselines as unknown as Baselines;
export const DEFAULT_K: number = ENGINE.default_k;
const MAX_RANK: number = ENGINE.max_rank;
const UNRANKED: number = ENGINE.unranked;
const EXPOSURE_SCALE: number = ENGINE.exposure_scale;
export const SELF_LEVEL_WORDS = ENGINE.self_level_words as Record<string, number>;
export const TESTED_CONFIDENCE: number = ENGINE.tested_confidence;
export const STATUS_P = ENGINE.status_p as Record<string, number>;
const EXAMS = ENGINE.exams as Record<string, Exam[]>;
const spec = (code: string) => LANGUAGE_CATALOG.find((l) => l.code === code);

// ------------------------------------------------------------------------------------------------ vocabulary model

/** P(known | rank r) = 1 / (1 + (r / r50)^k) (engine/vocab_model.py). */
export function pKnown(rank: number | null | undefined, r50: number, k: number = DEFAULT_K): number {
  const r = rank === null || rank === undefined ? UNRANKED : Math.max(1, rank);
  return 1 / (1 + (r / r50) ** k);
}

/** Sum the way numpy does (pairwise, in blocks of 8), so totals match the computer's to the last digits. */
export function pairwiseSum(values: Float64Array, start = 0, n = values.length): number {
  if (n < 8) {
    let res = 0;
    for (let i = 0; i < n; i++) res += values[start + i];
    return res;
  }
  if (n <= 128) {
    const r = Array.from({ length: 8 }, (_, j) => values[start + j]);
    let i = 8;
    for (; i < n - (n % 8); i += 8) for (let j = 0; j < 8; j++) r[j] += values[start + i + j];
    let res = r[0] + r[1] + (r[2] + r[3]) + (r[4] + r[5] + (r[6] + r[7]));
    for (; i < n; i++) res += values[start + i];
    return res;
  }
  let n2 = Math.floor(n / 2);
  n2 -= n2 % 8;
  return pairwiseSum(values, start, n2) + pairwiseSum(values, start + n2, n - n2);
}

const vocabularies = new Map<string, number>();
const scratch = new Float64Array(MAX_RANK);

/** Expected vocabulary = Σ P(known) over the ranked list. */
export function expectedVocabulary(r50: number, k: number = DEFAULT_K): number {
  const key = `${r50}|${k}`;
  let total = vocabularies.get(key);
  if (total === undefined) {
    for (let r = 1; r <= MAX_RANK; r++) scratch[r - 1] = 1 / (1 + (r / r50) ** k);
    total = pairwiseSum(scratch);
    if (vocabularies.size > 4096) vocabularies.clear();
    vocabularies.set(key, total);
  }
  return total;
}

/** The r50 whose expected vocabulary equals `words` (bisection in log space). */
export function solveR50(words: number, k: number = DEFAULT_K): number {
  const target = Math.max(10, Math.min(words, MAX_RANK * 0.9));
  let lo = Math.log(1);
  let hi = Math.log(MAX_RANK * 4);
  for (let i = 0; i < 60; i++) {
    const mid = (lo + hi) / 2;
    if (expectedVocabulary(pyRound(Math.exp(mid), 3), k) < target) lo = mid;
    else hi = mid;
  }
  return pyRound(Math.exp((lo + hi) / 2), 1);
}

/** How likely you know a word (engine/knowledge.py): your status wins; otherwise its rank, plus what you've heard. */
export function knowledgeP(rank: number | null, status: string | null, pUser: number | null, heard: number, r50: number, k: number): number {
  if (status === "ignored") return 1;
  if (status && status !== "seen" && pUser !== null) return pUser;
  const base = pUser !== null ? pUser : pKnown(rank, r50, k);
  return heard ? 1 - (1 - base) * Math.exp(-heard / EXPOSURE_SCALE) : base;
}

// ------------------------------------------------------------------------------------------------ hours → level

function hoursForWords(roadmap: Step[], words: number): number {
  if (words <= roadmap[0].words) return roadmap[0].hours;
  for (let i = 0; i + 1 < roadmap.length; i++) {
    const [low, high] = [roadmap[i], roadmap[i + 1]];
    if (words <= high.words) {
      const span = high.words - low.words;
      const share = span ? (words - low.words) / span : 1;
      return low.hours + share * (high.hours - low.hours);
    }
  }
  return roadmap[roadmap.length - 1].hours;
}

/** Layer 1 of the level estimate (services/estimate.py): hours → roadmap level, moved up to a level you chose. */
export function hoursEstimate(
  language: string, totalHours: number, opts: { startWords?: number | null; startLabel?: string | null } = {}, baselines = BASELINES,
): Record<string, unknown> {
  const roadmap = [...(baselines.roadmap ?? [])].sort((a, b) => a.hours - b.hours);
  if (!roadmap.length) return { basis: "hours only", confidence: "none", level: null };
  const divisor = Number(baselines.difficulty_divisor?.[language] || (spec(language)?.divisor ?? 1));
  const adjusted = totalHours / divisor;
  let position = adjusted;
  let basis = "hours only";
  if (opts.startWords) {
    const fromLevel = hoursForWords(roadmap, opts.startWords);
    if (fromLevel > adjusted) [position, basis] = [fromLevel, "chosen level"];
  }
  let current = roadmap[0];
  let upcoming: Step | null = null;
  roadmap.forEach((step, index) => {
    if (position >= step.hours) {
      current = step;
      upcoming = index + 1 < roadmap.length ? roadmap[index + 1] : null;
    }
  });
  const next = upcoming as Step | null;
  let progress = 1;
  let words = current.words;
  if (next) {
    progress = (position - current.hours) / (next.hours - current.hours);
    words = current.words + progress * (next.words - current.words);
  }
  if (basis === "chosen level" && opts.startWords) words = opts.startWords;
  return {
    basis,
    start_label: basis === "chosen level" ? opts.startLabel ?? null : null,
    confidence: "low",
    divisor,
    adjusted_hours: pyRound(adjusted, 1),
    position_hours: pyRound(position, 1),
    level: current.level,
    level_label: current.label,
    max_level: roadmap[roadmap.length - 1].level,
    next_level: next ? next.level : null,
    next_level_adjusted_hours: next ? next.hours : null,
    hours_to_next_level: next ? pyRound((next.hours - position) * divisor, 1) : 0,
    progress_to_next: pyRound(progress, 3),
    words_prior: Math.trunc(pyRound(words, -1)),
  };
}

/** Approximate CEFR band (and JLPT for Japanese) for a receptive vocabulary size. */
export function bandForSize(lang: string, size: number, baselines = BASELINES): [string | null, string | null] {
  const bands = baselines.vocab_bands ?? {};
  const pick = (table: [number, string][] | undefined) => {
    let label: string | null = null;
    for (const [threshold, name] of table ?? []) if (size >= threshold) label = name;
    return label;
  };
  const alt = spec(lang)?.level_alt ?? null;
  return [pick(bands.cefr), alt ? pick(bands[alt]) : null];
}

// ------------------------------------------------------------------------------------------------ exams

export const examCatalogue = (lang: string): Exam[] => EXAMS[lang] ?? EXAMS.de.filter((e) => e.id === "other");

export function resolveExam(lang: string, exam: string, level: string): Record<string, string> {
  const found = examCatalogue(lang).find((e) => e.id === exam);
  if (!found) throw new Error(`unknown exam '${exam}' for ${lang}`);
  const step = found.levels.find((l) => l.id === level);
  if (!step) throw new Error(`${found.name} has no level '${level}'`);
  return { exam, name: found.name, level_id: level, label: step.label, level: step.level };
}

const ISO_DAY = /^(\d{4})-(\d{2})-(\d{2})$/;
/** Days from a YYYY-MM-DD day to another, or null if it isn't a real day. */
export function daysBetween(from: string, to: string): number | null {
  const a = ISO_DAY.exec(from.slice(0, 10));
  const b = ISO_DAY.exec(to.slice(0, 10));
  if (!a || !b) return null;
  const day = (m: RegExpExecArray) => {
    const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    const d = new Date(t);
    return d.getUTCFullYear() === Number(m[1]) && d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3]) ? t : null;
  };
  const [ta, tb] = [day(a), day(b)];
  return ta === null || tb === null ? null : Math.round((tb - ta) / 86_400_000);
}

/** How much an exam still counts: full for two years, then fading to a self-assessment's weight over a year. */
export function examWeight(passedOn: string | null | undefined, today: string): number {
  if (!passedOn) return 1;
  const age = daysBetween(passedOn, today);
  if (age === null) return 1;
  if (age <= ENGINE.exam_fades_after_days) return 1;
  return Math.max(0, 1 - (age - ENGINE.exam_fades_after_days) / 365);
}

// ------------------------------------------------------------------------------------------------ the profile

export interface Profile {
  language: string;
  version: number;
  r50: number;
  k: number;
  vocab_size: number;
  level: string | null;
  level_alt: string | null;
  confidence: number;
  read_cov_min: number | null;
  read_cov_max: number | null;
  listen_cov_min: number | null;
  listen_cov_max: number | null;
  updated_at: string;
  measured: boolean;
}

export function getProfile(db: LocalDb, lang: string): Profile | null {
  const row = db.get<Record<string, unknown>>(
    "SELECT language_code AS language, version, vocab_r50 AS r50, vocab_k AS k, est_vocab_size AS vocab_size, est_level AS level, " +
      "est_level_alt AS level_alt, level_confidence AS confidence, read_cov_min, read_cov_max, listen_cov_min, listen_cov_max, " +
      "updated_at FROM proficiency_profiles WHERE language_code = ?",
    [lang],
  );
  if (!row) return null;
  return { ...(row as unknown as Profile), measured: Number(row.confidence) >= TESTED_CONFIDENCE };
}

export function selfLevel(db: LocalDb, lang: string): string | null {
  const value = setting<unknown>(db, `self_level.${lang}`, null);
  return typeof value === "string" && value in SELF_LEVEL_WORDS ? value : null;
}

export function examResult(db: LocalDb, lang: string): Record<string, string> | null {
  const value = setting<unknown>(db, `exam.${lang}`, null);
  return value && typeof value === "object" && String((value as Record<string, unknown>).level) in SELF_LEVEL_WORDS
    ? (value as Record<string, string>)
    : null;
}

export function chosenStart(db: LocalDb, lang: string, today: string): [number, string] | null {
  const exam = examResult(db, lang);
  if (exam && examWeight(exam.passed_on, today) > 0) {
    return [SELF_LEVEL_WORDS[exam.level], `${exam.name || "exam"} ${exam.label || exam.level}`];
  }
  const chosen = selfLevel(db, lang);
  return chosen ? [SELF_LEVEL_WORDS[chosen], chosen] : null;
}

export const totalSeconds = (db: LocalDb, lang: string) =>
  Number(db.value("SELECT COALESCE(SUM(active_seconds), 0) FROM activity_sessions WHERE language_code = ?", [lang]) ?? 0);

/** The roadmap estimate from your hours, moved up to the level you chose (or passed) when that is further. */
export function startingEstimate(db: LocalDb, lang: string, today: string) {
  const start = chosenStart(db, lang, today);
  return hoursEstimate(lang, totalSeconds(db, lang) / 3600, { startWords: start?.[0] ?? null, startLabel: start?.[1] ?? null });
}

/** The starting estimate for one language: your chosen level, else your hours; blended with what you watched. */
export function syncLanguage(db: LocalDb, lang: string, today: string, now: Date): void {
  const profile = getProfile(db, lang);
  if (profile?.measured) return;
  const estimate = hoursEstimate(lang, totalSeconds(db, lang) / 3600);
  let hoursWords = Math.max(100, Number(estimate.words_prior) || 100);
  const chosen = selfLevel(db, lang);
  if (chosen) hoursWords = SELF_LEVEL_WORDS[chosen];
  const exam = examResult(db, lang);
  const weight = exam ? examWeight(exam.passed_on, today) : 0;
  if (exam && weight > 0) hoursWords = SELF_LEVEL_WORDS[exam.level];
  let [words, confidence] = blendWithHours(hoursWords, contentEvidence(db, lang));
  if (weight > 0) confidence = pyRound(Math.max(confidence, confidence + (ENGINE.exam_confidence - confidence) * weight), 3);
  words = pyRound(words);
  const r50 = solveR50(words, DEFAULT_K);
  const [level, alt] = bandForSize(lang, words);
  if (profile && Math.abs(profile.vocab_size - words) < 5 && Math.abs(profile.confidence - confidence) < 0.01) return;
  const reason = weight > 0 ? "exam" : confidence <= 0.2 ? "baseline" : "recompute";
  writeProfile(db, lang, { r50, k: DEFAULT_K, size: words, level, alt, confidence, reason }, now);
}

export function applyMeasurement(db: LocalDb, lang: string, m: { r50: number; k: number; size: number; reason?: string }, now: Date): Profile {
  const [level, alt] = bandForSize(lang, m.size);
  writeProfile(db, lang, { r50: m.r50, k: m.k, size: m.size, level, alt, confidence: TESTED_CONFIDENCE, reason: m.reason ?? "assessment" }, now);
  return getProfile(db, lang)!;
}

function writeProfile(
  db: LocalDb, lang: string,
  p: { r50: number; k: number; size: number; level: string | null; alt: string | null; confidence: number; reason: string }, now: Date,
): void {
  const stamp = now.toISOString();
  const existing = getProfile(db, lang);
  const version = existing ? existing.version + 1 : 1;
  const document = pyJson({
    language: lang,
    version,
    updated_at: stamp,
    level: { cefr: p.level, jlpt: p.alt, confidence: p.confidence, basis: p.reason },
    vocabulary: { estimated_size: pyRound(p.size), model: { r50: pyRound(p.r50, 1), k: p.k } },
  });
  db.tx(() => {
    db.run(
      "INSERT INTO proficiency_profiles (language_code, version, vocab_r50, vocab_k, est_vocab_size, est_level, est_level_alt, " +
        "level_confidence, profile_json, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(language_code) DO UPDATE SET " +
        "version = excluded.version, vocab_r50 = excluded.vocab_r50, vocab_k = excluded.vocab_k, est_vocab_size = excluded.est_vocab_size, " +
        "est_level = excluded.est_level, est_level_alt = excluded.est_level_alt, level_confidence = excluded.level_confidence, " +
        "profile_json = excluded.profile_json, updated_at = excluded.updated_at",
      [lang, version, p.r50, p.k, Math.trunc(pyRound(p.size)), p.level, p.alt, p.confidence, document, stamp],
    );
    db.run(
      "INSERT OR IGNORE INTO profile_snapshots (language_code, profile_version, reason, profile_json) VALUES (?, ?, ?, ?)",
      [lang, version, p.reason, document],
    );
  });
}

// ------------------------------------------------------------------------------------------------ what you watched

// How many times you went through each item (engine/evidence.py): every session counts the share of the item it covered.
export const WATCHES =
  "SELECT s.content_item_id, SUM(MIN(1.0, s.active_seconds * 1.0 / COALESCE(NULLIF(ci.duration_sec, 0), " +
  "NULLIF(ci.word_count, 0) * 0.4, 600))) AS watches, SUM(s.active_seconds) AS seconds FROM activity_sessions s " +
  "JOIN content_items ci ON ci.id = s.content_item_id WHERE s.is_baseline = 0 GROUP BY s.content_item_id";
const COVERAGE_TARGET = 0.9;

/** `rows`: (rank, count) of an item's words, most frequent word first. */
function needed(rows: [number, number][], running: number, target = COVERAGE_TARGET): number | null {
  const content = rows.reduce((sum, [, count]) => sum + count, 0);
  if (content < 50) return null;
  const others = Math.max(0, running - content);
  const total = content + others;
  let covered = others;
  if (covered / total >= target) return 0;
  for (const [rank, count] of rows) {
    covered += count;
    if (covered / total >= target) return Math.trunc(rank);
  }
  return null;
}

function weightedMedian(values: [number, number][]): number | null {
  if (!values.length) return null;
  values.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const total = values.reduce((sum, [, w]) => sum + (w || 1), 0);
  let running = 0;
  for (const [value, weight] of values) {
    running += weight || 1;
    if (running >= total / 2) return value;
  }
  return values[values.length - 1][0];
}

/** Layer 2 of the level estimate: what the content you watched or read actually contained. On the phone that's the
 * texts it analysed itself (the computer adds what it analysed when it next works the estimate out). */
export function contentEvidence(db: LocalDb, lang: string): Record<string, unknown> {
  const watched = db.rows(
    `SELECT ci.id, w.watches, w.seconds, ca.token_count FROM content_items ci JOIN (${WATCHES}) w ON w.content_item_id = ci.id ` +
      "LEFT JOIN content_analysis ca ON ca.content_item_id = ci.id WHERE ci.language_code = ?",
    [lang],
  );
  const analysed = watched.filter((r) => r[3]);
  const heard = db
    .rows(
      `SELECT SUM(cl.count * w.watches) FROM (${WATCHES}) w CROSS JOIN content_lemmas cl ON cl.content_item_id = w.content_item_id ` +
        "CROSS JOIN lexemes l ON l.id = cl.lexeme_id WHERE l.language_code = ? GROUP BY cl.lexeme_id",
      [lang],
    )
    .map((r) => Math.trunc(Number(r[0])));
  const needs: [number, number][] = [];
  for (const [itemId, , seconds] of analysed) {
    const info = db.get<{ word_count: number | null; ratio: number }>(
      "SELECT ci.word_count, COALESCE(ca.sample_ratio, 1) AS ratio FROM content_items ci LEFT JOIN content_analysis ca " +
        "ON ca.content_item_id = ci.id WHERE ci.id = ?",
      [itemId],
    );
    const running = info?.word_count ? pyRound(info.word_count * Math.min(1, info.ratio || 1)) : 0;
    const words = db
      .rows("SELECT COALESCE(l.freq_rank, 100000), cl.count FROM content_lemmas cl JOIN lexemes l ON l.id = cl.lexeme_id WHERE cl.content_item_id = ?", [itemId])
      .map((r) => [Number(r[0]), Number(r[1])] as [number, number])
      .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const need = needed(words, running);
    if (need) needs.push([need, Number(seconds) || 0]);
  }
  return {
    videos_watched: watched.length,
    videos_analysed: analysed.length,
    content_words_heard: Math.trunc(analysed.reduce((sum, r) => sum + Number(r[3]) * Number(r[1]), 0)),
    lemmas_heard: heard.length,
    lemmas_heard_10_plus: heard.filter((h) => h >= 10).length,
    lemmas_heard_3_to_9: heard.filter((h) => h >= 3 && h < 10).length,
    vocabulary_for_90_percent: weightedMedian(needs),
    coverage_target: COVERAGE_TARGET,
  };
}

/** Combine the hours prior with what your content needed. Returns [words, confidence]. */
export function blendWithHours(hoursWords: number, evidence: Record<string, unknown>): [number, number] {
  const need = Number(evidence.vocabulary_for_90_percent) || 0;
  const analysed = Number(evidence.videos_analysed) || 0;
  if (!need || analysed < 10) return [hoursWords, 0.2];
  const weight = Math.min(0.6, analysed / 250);
  const words = Math.exp((1 - weight) * Math.log(hoursWords) + weight * Math.log(need));
  return [words, pyRound(0.2 + (0.15 * weight) / 0.6, 3)];
}

// ------------------------------------------------------------------------------------------------ difficulty

const LISTENING = new Set(["youtube", "video", "audio", "podcast_episode"]);
export const modalityOf = (type: string) => (LISTENING.has(type) ? "listening" : "reading");

/** (lo, hi) coverage of the "just right" band for this kind of item (services/calibration.py). */
export function difficultyWindow(db: LocalDb, lang: string, type: string): [number, number] {
  const modality = modalityOf(type) as "listening" | "reading";
  const shift = Number(setting<unknown>(db, `band_shift.${lang}`, 0) ?? 0) || 0;
  const stored = setting<unknown>(db, `calibration.${lang}.${modality}`, null);
  const ideal = stored !== null && stored !== undefined ? Number(stored) : ENGINE.calibration.default_ideal[modality];
  const half = ENGINE.calibration.width[modality] / 2;
  return [ideal + shift - half, ideal + shift + half];
}

/** The band an item falls in, and how well it fits (1 at your ideal coverage; a bit easy costs less than a bit hard). */
export function bandAndFit(coverage: number, lo: number, hi: number): [string, number] {
  const [centre, width] = [(lo + hi) / 2, hi - lo];
  const band = coverage < lo - 0.1 ? "too_hard" : coverage < lo ? "stretch" : coverage <= hi ? "i_plus_1" : coverage <= hi + 0.02 ? "comfortable" : "too_easy";
  const spread = width * (coverage > centre ? ENGINE.calibration.easy_side : 1);
  return [band, pyRound(Math.exp(-(((coverage - centre) / spread) ** 2)), 4)];
}

/** Score items the phone analysed itself (content_lemmas), as services/content.py does, and keep the scores. */
export function scoreItems(db: LocalDb, lang: string, itemIds: number[]): Map<number, Record<string, unknown>> {
  const profile = getProfile(db, lang) ?? { r50: 800, k: DEFAULT_K, version: 0 };
  const heard = new Map(
    db
      .rows(
        `SELECT cl.lexeme_id, SUM(cl.count * w.watches) FROM (${WATCHES}) w CROSS JOIN content_lemmas cl ON cl.content_item_id = w.content_item_id ` +
          "CROSS JOIN lexemes l ON l.id = cl.lexeme_id WHERE l.language_code = ? GROUP BY cl.lexeme_id",
        [lang],
      )
      .map((r) => [Number(r[0]), Number(r[1])]),
  );
  const watches = new Map(db.rows(WATCHES).map((r) => [Number(r[0]), Number(r[1])]));
  const scores = new Map<number, Record<string, unknown>>();
  for (const itemId of itemIds) {
    const item = db.get<{ type: string; duration_sec: number | null; word_count: number | null; ratio: number }>(
      "SELECT ci.type, ci.duration_sec, ci.word_count, COALESCE(ca.sample_ratio, 1) AS ratio FROM content_items ci " +
        "LEFT JOIN content_analysis ca ON ca.content_item_id = ci.id WHERE ci.id = ?",
      [itemId],
    );
    const words = db.rows(
      "SELECT cl.lexeme_id, cl.count, l.freq_rank, w.status, w.p_known FROM content_lemmas cl JOIN lexemes l ON l.id = cl.lexeme_id " +
        "LEFT JOIN user_words w ON w.lexeme_id = l.id WHERE cl.content_item_id = ?",
      [itemId],
    );
    if (!item || !words.length) continue;
    // with no frequency list (a phone used alone), no word has a rank: its level can't be told, so it gets none (not "0% known")
    if (words.every((w) => w[2] === null)) continue;
    const running = item.word_count ? pyRound(item.word_count * Math.min(1, item.ratio || 1)) : 0;
    const contentTokens = words.reduce((sum, w) => sum + Number(w[1]), 0);
    const others = Math.max(0, running - contentTokens);
    let known = others;
    let expectedUnknown = 0;
    const itemWatches = watches.get(itemId) ?? 0;
    for (const [lexemeId, count, rank, status, pUser] of words) {
      let elsewhere = heard.get(Number(lexemeId)) ?? 0;
      if (itemWatches && elsewhere) {
        elsewhere -= Number(count) * itemWatches;
        if (elsewhere < 1e-9) elsewhere = 0;
      }
      const p = knowledgeP(rank === null ? null : Number(rank), status === null ? null : String(status), pUser === null ? null : Number(pUser), elsewhere, profile.r50, profile.k);
      known += Number(count) * p;
      expectedUnknown += 1 - p;
    }
    const coverage = known / (contentTokens + others);
    const [band, fit] = bandAndFit(coverage, ...difficultyWindow(db, lang, item.type));
    const minutes = (item.duration_sec ?? 0) / 60;
    scores.set(itemId, {
      coverage: pyRound(coverage, 4),
      expected_unknown: pyRound(expectedUnknown, 1),
      unknown_density: minutes ? pyRound(expectedUnknown / minutes, 2) : null,
      i1_score: fit,
      band,
    });
  }
  for (const [itemId, s] of scores) {
    db.run(
      "INSERT INTO content_scores (content_item_id, profile_version, coverage, expected_unknown, unknown_density, i1_score, band, estimated) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, 0) ON CONFLICT(content_item_id) DO UPDATE SET profile_version = excluded.profile_version, " +
        "coverage = excluded.coverage, expected_unknown = excluded.expected_unknown, unknown_density = excluded.unknown_density, " +
        "i1_score = excluded.i1_score, band = excluded.band, computed_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'), estimated = 0",
      [itemId, profile.version, s.coverage, s.expected_unknown, s.unknown_density, s.i1_score, s.band],
    );
  }
  return scores;
}
