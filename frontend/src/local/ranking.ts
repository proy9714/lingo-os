// The suggestions, ranked on the phone itself: a port of backend/app/services/recommend.py, ranker.py and the list
// building of variety.py, which explain it (docs/RECOMMENDATION.md has examples). Both rank from the same data, so a
// paired phone and computer agree; used alone, the phone has everything it needs.
//
// The one thing the phone lacks is the words of what a computer analysed. What those say (new words taught, fading
// ones brought back, closeness to what you enjoyed) comes from the computer with each sync (packs.ts ItemWords).
import { RANKING } from "../generated/ranking.ts";
import type { LocalDb } from "./db.ts";
import { bandForSize, getProfile, wordsRange } from "./engine.ts";
import { alreadyHad, lessons, record, SEEN_SQL, unfinished, withoutCopies, type Offered } from "./history.ts";
import {
  kindOf, label, labelSubjects, learnerOwners, nameKey, onePerSeries, ownerKey, type Labelled,
} from "./labels.ts";
import { pack, wordSubjects, type ItemWords, type Suggestions } from "./packs.ts";
import { localDay, LocalApiError, nowOf, putSetting, pyRound, setting, type Context } from "./router.ts";
import { namedLevel } from "./podcasts.ts";
import { dot, engagement, lengthBucket, multiplier, muted, signalsOf, tasteOf, type Judged, type Taste, type Vector } from "./taste.ts";

const R = RANKING.ranker;
const V = RANKING.variety;
const L = RANKING.lists;
const DAY = 86_400_000;
const CONFIDENCE = RANKING.confidence as Record<string, number>;
export const LEVEL_FILTER = L.level_filter as Record<string, string[]>;
export const SHELF_TYPES: Record<string, string[]> = {
  watch: ["youtube", "video", "audio"], listen: ["podcast_episode"], read: ["epub", "pdf", "article", "text"], manga: ["manga_volume"],
};
type Parts = Record<string, number>;
const PARTS = ["learn", "reinforce", "speed", "series", "recent", "skipped", "named"];
const WEIGHTS = R.weights as Parts;
const UNMEASURED = 0.3; // the level fit assumed for what couldn't be measured (no frequency list yet): after what fits, before what doesn't

export interface Item extends Judged {
  title: string;
  creator: string | null;
  site: string | null;
  source: string;
  external_id: string | null;
  url: string | null;
  status: string;
  progress: number | null;
  origin: string;
  coverage: number | null;
  i1_score: number | null;
  band: string | null;
  expected_unknown: number | null;
  estimated: boolean;
  learning_words: number;
  watched: number;
  speech_wpm: number | null;
  collection_id: number | null;
  collection_index: number | null;
  published_at: string | null;
  image: string | null;
  later: boolean;
  level_basis: string | null;
  related?: string;
  _own: boolean; // analysed on this phone: its words are here
  _score: number;
  _taste?: number;
  _said?: string[];
  _parts?: Parts;
  _weights?: Parts;
  _given?: Parts;
  _due?: number;
  _explore?: boolean;
  _place?: number;
  _today?: number;
  _timeFit?: boolean;
  _fill?: boolean;
  _new?: boolean; // came out this week
}

// ------------------------------------------------------------------------------------------------ what may be suggested

const ITEM_SQL =
  "SELECT ci.id, ci.gid AS _gid, ci.type, ci.title, ci.creator, ci.source, ci.external_id, ci.source_url AS url, ci.duration_sec, ci.word_count, ci.status, " +
  "ci.progress, ci.origin, cs.coverage, cs.i1_score, cs.band, cs.expected_unknown, COALESCE(cs.estimated, 0) AS estimated, " +
  "EXISTS (SELECT 1 FROM content_lemmas o WHERE o.content_item_id = ci.id) AS _own, " +
  "(SELECT COUNT(*) FROM content_lemmas cl JOIN user_words w ON w.lexeme_id = cl.lexeme_id WHERE cl.content_item_id = ci.id AND w.status IN ('learning', 'familiar')) AS learning_words, " +
  "(SELECT COUNT(*) FROM activity_sessions s WHERE s.content_item_id = ci.id AND s.is_baseline = 0) AS watched, ca.speech_wpm, ci.collection_id, " +
  "ci.collection_index, ci.published_at, json_extract(ci.metadata_json, '$.image') AS image, json_extract(ci.metadata_json, '$.site') AS site, " +
  "json_extract(ci.metadata_json, '$.saved_at') IS NOT NULL AS later, json_extract(ci.metadata_json, '$.level_basis') AS level_basis, " +
  "json_extract(ci.metadata_json, '$.audience') AS _audience " +
  "FROM content_items ci LEFT JOIN content_scores cs ON cs.content_item_id = ci.id LEFT JOIN content_analysis ca ON ca.content_item_id = ci.id ";

/** Never what you've had, dismissed, disliked or put away. An item whose level isn't known yet joins when you added it
 * or follow its show, or when the phone analysed it without a frequency list; a paired computer's finds wait to be measured. */
const OPEN_SQL =
  "ci.status NOT IN ('dismissed', 'archived', 'finished') AND COALESCE(json_extract(ci.metadata_json, '$.opinion'), '') <> 'dislike' " +
  `AND NOT ${SEEN_SQL} `;
const KNOWN_SQL = "(cs.band IS NOT NULL OR (:alone AND (ci.origin <> 'scraper' OR ci.type = 'podcast_episode' OR ca.content_item_id IS NOT NULL)))";
const typesOf = (shelf: string | null) => (shelf ? SHELF_TYPES[shelf] : Object.values(SHELF_TYPES).flat()).map((t) => `'${t}'`).join(", ");

function dressed(db: LocalDb, lang: string, rows: (Item & { _gid: string | null })[]): Item[] {
  const words = wordSubjects(db, lang).words;
  const older = words.size ? undefined : pack<Suggestions>(db, "suggestions", lang)?.items; // from an older version of the computer's app
  return rows.map(({ _gid, ...item }) => {
    const own = Boolean(item._own);
    const known: ItemWords | undefined = own || !_gid ? undefined : words.get(_gid);
    const given = own || !_gid ? undefined : (older?.[_gid]?.explain as { parts?: Parts } | undefined)?.parts;
    const estimated = Boolean(item.estimated);
    return {
      ...item, estimated, later: Boolean(item.later), kind: kindOf(item.type), _own: own, _score: 0, _words: known, _given: given,
      speech_wpm: known?.speech_wpm ?? item.speech_wpm, learning_words: estimated ? 0 : known?.learning_words ?? item.learning_words,
      level_basis: estimated ? item.level_basis : null,
    };
  });
}

function candidates(db: LocalDb, lang: string, shelf: string | null): Item[] {
  const alone = Number(pack<Suggestions>(db, "suggestions", lang) === null);
  return dressed(db, lang, db.all(`${ITEM_SQL} WHERE ci.language_code = :l AND ci.type IN (${typesOf(shelf)}) AND ${OPEN_SQL} AND ${KNOWN_SQL}`, { l: lang, alone }));
}

/** How many suggestions a shelf has, near your level or added by you: whether to look for more. */
export function poolSize(db: LocalDb, lang: string, shelf: string, bands: string[]): number {
  return Number(db.value(
    "SELECT COUNT(*) FROM content_items ci LEFT JOIN content_scores cs ON cs.content_item_id = ci.id LEFT JOIN content_analysis ca ON ca.content_item_id = ci.id " +
      `WHERE ci.language_code = :l AND ci.type IN (${typesOf(shelf)}) AND ${OPEN_SQL} AND ${KNOWN_SQL} AND (ci.origin <> 'scraper' OR cs.band IN (${bands.map((b) => `'${b}'`).join(", ")}))`,
    { l: lang, alone: Number(pack<Suggestions>(db, "suggestions", lang) === null) },
  ));
}

const confidence = (item: Item) => (item.estimated ? CONFIDENCE[item.level_basis ?? ""] ?? 0.8 : 1);
const base = (item: Item) => (item.band === null && item.i1_score === null ? UNMEASURED : item.i1_score ?? 0) * confidence(item);

// ------------------------------------------------------------------------------------------------ what each is worth to you now

const list = (ids: number[]) => ids.join(",");
const median = (sorted: number[]) => (sorted.length % 2 ? sorted[(sorted.length - 1) / 2] : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2);

export interface Shape {
  tried: Set<string>;
  nativeShare: number;
  exploreEvery: number;
  variety: number;
  mix: Mix | null;
  learning: Map<number, number[]>;
}
interface Worth extends Shape {
  learn: Map<number, number>;
  learnMedian: number | null;
  recall: Map<number, number>;
  comfort: number | null;
  lang: string;
  levels: [string, string] | null; // the range your level is thought to be in
  shown: Map<number, number>;
  series: Set<number>;
  wpm: number;
  weights: Parts;
  kindMinutes: Map<string, number>;
  now: Date;
}

/** How well you'd recognise each word you're learning right now, from when you last met it. The computer replays your
 * whole history with it (engine/memory.py); the phone goes by how often you met it. */
function recallOf(db: LocalDb, lang: string, now: Date): Map<number, number> {
  const out = new Map<number, number>();
  for (const [id, status, since, lookedUp, met, days] of db.rows(
    "SELECT w.lexeme_id, w.status, COALESCE(w.status_changed_at, w.first_seen_at), w.last_lookup_at, m.last_met, COALESCE(m.days, 0) FROM user_words w " +
      "JOIN lexemes l ON l.id = w.lexeme_id LEFT JOIN (SELECT cl.lexeme_id, MAX(s.started_at) AS last_met, COUNT(DISTINCT substr(s.started_at, 1, 10)) AS days " +
      "FROM activity_sessions s CROSS JOIN content_lemmas cl ON cl.content_item_id = s.content_item_id WHERE s.is_baseline = 0 GROUP BY cl.lexeme_id) m " +
      "ON m.lexeme_id = w.lexeme_id WHERE w.status IN ('learning', 'familiar') AND l.language_code = ?", [lang],
  )) {
    const last = [met, lookedUp, since].filter(Boolean).map(String).sort().pop();
    const lasts = (status === "familiar" ? 10 : 1) * 2 ** Math.min(Number(days), 5);
    out.set(Number(id), last ? 2 ** (-Math.max(0, (now.getTime() - Date.parse(last)) / DAY) / lasts) : 0);
  }
  return out;
}

function learnValues(db: LocalDb, ids: number[], r50: number): Map<number, number> {
  if (!ids.length) return new Map();
  return new Map(db.rows(
    "SELECT cl.content_item_id, SUM((1.0 - CASE WHEN w.status IN ('known', 'ignored', 'learning', 'familiar') THEN 1.0 WHEN w.status = 'seen' THEN MIN(w.p_known, 0.5) " +
      "WHEN l.freq_rank IS NULL THEN 0.05 WHEN l.freq_rank <= :r1 THEN 0.85 WHEN l.freq_rank <= :r2 THEN 0.45 WHEN l.freq_rank <= :r4 THEN 0.18 ELSE 0.05 END) " +
      "* CASE WHEN cl.count >= 3 THEN 1.0 WHEN cl.count = 2 THEN 0.7 ELSE 0.35 END " +
      "* CASE WHEN l.freq_rank IS NULL THEN 0.1 WHEN l.freq_rank <= :r8 THEN 1.0 WHEN l.freq_rank <= 20000 THEN 0.4 ELSE 0.1 END) " +
      "FROM content_lemmas cl JOIN lexemes l ON l.id = cl.lexeme_id LEFT JOIN user_words w ON w.lexeme_id = cl.lexeme_id " +
      `WHERE cl.content_item_id IN (${list(ids)}) AND l.is_proper = 0 GROUP BY cl.content_item_id`,
    { r1: r50, r2: 2 * r50, r4: 4 * r50, r8: 8 * r50 },
  ).map(([id, value]) => [Number(id), Number(value ?? 0)]));
}

/** How fast you read (words a minute), from texts you read most of. */
function readingWpm(db: LocalDb, lang: string): number {
  const speeds = db.rows(
    "SELECT ci.word_count * MIN(1.0, MAX(ci.progress, CASE WHEN ci.status = 'finished' THEN 1.0 ELSE 0 END)) / (SUM(s.active_seconds) / 60.0) " +
      "FROM content_items ci JOIN activity_sessions s ON s.content_item_id = ci.id WHERE ci.language_code = ? AND ci.type IN ('article', 'text', 'epub', 'pdf') " +
      "AND ci.word_count > 0 AND s.is_baseline = 0 AND (ci.status = 'finished' OR ci.progress >= 0.6) GROUP BY ci.id HAVING SUM(s.active_seconds) >= 120", [lang],
  ).map((r) => Number(r[0])).filter(Boolean).sort((a, b) => a - b);
  return speeds.length < 3 ? R.reading_wpm : Math.max(40, Math.min(400, median(speeds)));
}

function comfortWpm(db: LocalDb, lang: string): number | null {
  const words = wordSubjects(db, lang).words;
  const speeds = db.rows(
    "SELECT ci.gid, ca.speech_wpm FROM content_items ci LEFT JOIN content_analysis ca ON ca.content_item_id = ci.id LEFT JOIN (SELECT content_item_id, " +
      "SUM(active_seconds) AS secs FROM activity_sessions WHERE is_baseline = 0 GROUP BY content_item_id) s ON s.content_item_id = ci.id " +
      "WHERE ci.language_code = ? AND ci.duration_sec > 0 AND (ci.status = 'finished' OR COALESCE(s.secs, 0) >= 0.6 * ci.duration_sec)", [lang],
  ).map(([gid, wpm]) => Number(words.get(String(gid))?.speech_wpm ?? wpm ?? 0)).filter((v) => v > 0).sort((a, b) => a - b);
  return speeds.length < 3 ? null : speeds[Math.floor(speeds.length * 0.75)];
}

const minutesOf = (item: Item, wpm: number) => (item.duration_sec ? item.duration_sec / 60 : item.word_count ? item.word_count / wpm : null);

function worthOf(db: LocalDb, lang: string, items: Item[], taste: Taste, weights: Parts, now: Date): Worth {
  const own = items.filter((i) => i._own && !i.estimated);
  const wpm = readingWpm(db, lang);
  const values = learnValues(db, own.map((i) => i.id), getProfile(db, lang)?.r50 ?? 800);
  const learn = new Map<number, number>();
  for (const item of items) {
    const given = item._words?.learn;
    if (item.estimated) continue;
    if (given !== undefined && given !== null) learn.set(item.id, given);
    const value = values.get(item.id);
    if (value === undefined) continue;
    const minutes = minutesOf(item, wpm);
    learn.set(item.id, minutes ? value / Math.max(minutes, 1) : value / 10);
  }
  const recall = recallOf(db, lang, now);
  const learning = new Map<number, number[]>();
  if (own.length && recall.size) {
    for (const [id, lexeme] of db.rows(
      "SELECT cl.content_item_id, cl.lexeme_id FROM content_lemmas cl JOIN user_words w ON w.lexeme_id = cl.lexeme_id " +
        `WHERE w.status IN ('learning', 'familiar') AND cl.content_item_id IN (${list(own.map((i) => i.id))})`,
    )) if (recall.has(Number(lexeme))) learning.set(Number(id), [...(learning.get(Number(id)) ?? []), Number(lexeme)]);
  }
  const shown = new Map(db.rows(
    "SELECT ii.content_item_id, ii.shown, ii.last_shown_at FROM item_impressions ii JOIN content_items ci ON ci.id = ii.content_item_id WHERE ci.language_code = ?", [lang],
  ).map(([id, n, last]) => [Number(id), Number(n) * 0.5 ** (last ? Math.max(0, (now.getTime() - Date.parse(String(last))) / DAY) / R.skip_half_life_days : 0)]));
  const series = new Set(db.rows(
    "SELECT ci.id FROM content_items ci JOIN (SELECT c.collection_id, MAX(c.collection_index) AS last FROM content_items c WHERE c.language_code = :l " +
      "AND c.collection_id IS NOT NULL AND c.collection_index IS NOT NULL AND (c.status = 'finished' OR c.progress >= 0.5 OR EXISTS (SELECT 1 FROM activity_sessions s " +
      "WHERE s.content_item_id = c.id AND s.is_baseline = 0 AND s.active_seconds >= 120)) GROUP BY c.collection_id) done ON done.collection_id = ci.collection_id " +
      "WHERE ci.language_code = :l AND ci.collection_index > done.last AND ci.collection_index <= done.last + 1", { l: lang },
  ).map((r) => Number(r[0])));
  const tried = new Set(db.rows(
    "SELECT DISTINCT ci.type, ci.creator, json_extract(ci.metadata_json, '$.site') FROM content_items ci JOIN activity_sessions s ON s.content_item_id = ci.id " +
      "WHERE ci.language_code = ? AND s.is_baseline = 0", [lang],
  ).map(([type, creator, site]) => ownerKey({ type: String(type), creator: creator as string | null, site: site as string | null })).filter(Boolean));
  const [variety, further] = (R.surprise as Record<string, number[]>)[taste.surprise];
  const learned = [...learn.values()].sort((a, b) => a - b);
  return {
    learn, learnMedian: learned.length >= 2 ? median(learned) : null, recall, learning, comfort: comfortWpm(db, lang), lang, levels: yourLevels(db, lang), shown, series, tried, wpm, weights, now,
    nativeShare: taste.nativeShare, exploreEvery: Math.max(3, taste.exploreEvery + further), variety, mix: mixTargets(taste.mix, taste.wishes), kindMinutes: taste.kindMinutes,
  };
}

/** The range your level is thought to be in, as CEFR levels (ranker.your_levels). */
function yourLevels(db: LocalDb, lang: string): [string, string] | null {
  const profile = getProfile(db, lang);
  if (!profile) return null;
  const [low, high] = wordsRange(profile.vocab_size, profile.confidence).map((w) => bandForSize(lang, w)[0]);
  return low && high ? [low, high] : null;
}

/** What a level named in the title says about the item for you; 0 when it names none (ranker.named_fit). */
export function namedFit(lang: string, title: string, creator: string | null, yours: [string, string] | null): number {
  const named = yours ? namedLevel(lang, title, creator, null) : [];
  if (!yours || !named.length) return 0;
  const at = (level: string) => ["A1", "A2", "B1", "B2", "C1", "C2"].indexOf(level);
  const away = Math.max(0, at(named[0]) - at(yours[1]), at(yours[0]) - at(named[named.length - 1]));
  const [fits, step, most] = R.named;
  return away === 0 ? fits : -step * Math.min(most, away);
}

/** Each part's contribution (0 = neutral) for one suggestion (ranker.parts). */
function partsOf(item: Item, worth: Worth): Parts {
  const out: Parts = Object.fromEntries(PARTS.map((name) => [name, 0]));
  const learn = worth.learn.get(item.id);
  if (!item.estimated && learn !== undefined && worth.learnMedian) out.learn = 0.5 * Math.max(-1, Math.min(1, Math.log2(Math.max(learn, 1e-3) / worth.learnMedian)));
  const faded = (worth.learning.get(item.id) ?? []).map((lexeme) => 1 - (worth.recall.get(lexeme) ?? 0));
  const need = item._words?.need ?? faded.reduce((a, b) => a + b, 0);
  if (need) out.reinforce = Math.log1p(Math.min(need, R.reinforce_cap)) / Math.log1p(R.reinforce_cap);
  if (worth.comfort && item.speech_wpm) out.speed = -Math.min(0.5, Math.max(0, (item.speech_wpm - worth.comfort * 1.15) / worth.comfort));
  if (worth.series.has(item.id)) out.series = 1;
  item._new = false;
  const fades = (R.recent_days as Record<string, number>)[item.type];
  if (item.published_at && fades) {
    const age = (worth.now.getTime() - Date.parse(item.published_at)) / DAY;
    if (!Number.isNaN(age)) {
      out.recent = Math.exp(-Math.max(0, age) / fades);
      item._new = age <= R.new_days;
    }
  }
  if (item.level_basis !== "label") out.named = namedFit(worth.lang, item.title, item.creator, worth.levels);
  const shown = worth.shown.get(item.id) ?? 0;
  if (shown > R.skip_free && item.status !== "in_progress") out.skipped = Math.max(R.skip_floor, -R.skip_step * (shown - R.skip_free));
  if (item._given) for (const name of ["learn", "reinforce", "speed"]) out[name] = item._given[name] ?? 0;
  item._due = item._words?.faded ?? faded.filter((f) => f >= 0.5).length;
  return out;
}

// ------------------------------------------------------------------------------------------------ learning the weights

const WEIGHTS_KEY = (lang: string) => `daily.weights.${lang}`; // kept on each device: they come from the same history
interface Fitted { version: number; fitted_at: string; weights: Parts; impressions: number; fitted: boolean }

/** Solve a·x = b for a small symmetric matrix. */
function solve(a: number[][], b: number[]): number[] {
  const m = a.map((row, i) => [...row, b[i]]);
  for (let i = 0; i < m.length; i++) {
    let pivot = i;
    for (let r = i + 1; r < m.length; r++) if (Math.abs(m[r][i]) > Math.abs(m[pivot][i])) pivot = r;
    [m[i], m[pivot]] = [m[pivot], m[i]];
    for (let r = i + 1; r < m.length; r++) {
      const f = m[r][i] / m[i][i];
      for (let c = i; c <= m.length; c++) m[r][c] -= f * m[i][c];
    }
  }
  const x = new Array<number>(m.length).fill(0);
  for (let i = m.length - 1; i >= 0; i--) x[i] = (m[i][m.length] - m[i].slice(i + 1, -1).reduce((sum, v, k) => sum + v * x[i + 1 + k], 0)) / m[i][i];
  return x;
}

/** The part weights that best explain what the cards you were shown led to, held to the hand-set ones by a prior, so a few
 * clicks nudge them and a few hundred can move them (ranker.fit_weights). Null: too little to go by yet. */
export function fitWeights(rows: [Parts, number, number][]): Parts | null {
  if (rows.length < R.min_impressions || rows.filter(([, y]) => y > 0).length < R.min_opened || !rows.some(([, y]) => y === 0)) return null;
  // level, taste and place also decide what gets opened: in the fit so the parts aren't credited with their work
  const beside: Parts = { level: 1, taste: 1, place: -0.3 };
  const names = [...R.learned, ...Object.keys(beside)];
  const x = rows.map(([parts]) => [1, ...names.map((n) => Number(parts[n]) || 0)]);
  const prior = [0, ...R.learned.map((n) => WEIGHTS[n]), ...Object.values(beside)];
  const precision = [1e-4, ...names.map(() => 4)];
  const total = rows.reduce((sum, [, , s]) => sum + s, 0);
  const rate = Math.min(0.95, Math.max(0.05, rows.reduce((sum, [, y, s]) => sum + s * y, 0) / Math.max(total, 1e-9)));
  const beta = [...prior];
  beta[0] = Math.log(rate / (1 - rate));
  for (let round = 0; round < 25; round++) {
    const gradient = beta.map((b, i) => -precision[i] * (b - prior[i]));
    const curve = beta.map((_, i) => beta.map((__, j) => (i === j ? precision[i] : 0)));
    rows.forEach(([, y, s], n) => {
      const p = 1 / (1 + Math.exp(-x[n].reduce((sum, v, i) => sum + v * beta[i], 0)));
      for (let i = 0; i < beta.length; i++) {
        gradient[i] += x[n][i] * s * (y - p);
        for (let j = 0; j < beta.length; j++) curve[i][j] += x[n][i] * x[n][j] * s * p * (1 - p);
      }
    });
    const step = solve(curve, gradient);
    step.forEach((v, i) => (beta[i] += v));
    if (Math.max(...step.map(Math.abs)) < 1e-6) break;
  }
  const out = { ...WEIGHTS };
  R.learned.forEach((n, i) => {
    out[n] = pyRound(Math.min(WEIGHTS[n] * R.weight_range[1], Math.max(WEIGHTS[n] * R.weight_range[0], beta[i + 1])), 4);
  });
  return out;
}

/** The weights in use, fitted again once a day to your suggestion history (recommend.learn_weights). */
function weightsOf(db: LocalDb, lang: string, now: Date): Parts {
  const stored = setting<Partial<Fitted>>(db, WEIGHTS_KEY(lang), {});
  if (stored.version === R.fit_version && stored.weights && now.getTime() - Date.parse(stored.fitted_at ?? "") < R.fit_every_hours * 3_600_000) {
    return { ...WEIGHTS, ...stored.weights };
  }
  const found = lessons(db, lang, now);
  let weights: Parts | null = null;
  if (found.length) {
    const went = new Map(signalsOf(db, lang).map((s) => [s.id, engagement(s)]));
    const times = new Map<number, number>();
    for (const row of found) times.set(row.item, (times.get(row.item) ?? 0) + 1);
    weights = fitWeights(found.map((row) => {
      const e = went.get(row.item);
      const outcome = !row.opened ? 0 : e === null || e === undefined ? 0.5 : Math.max(0.1, Math.min(1, 0.4 + 0.6 * e));
      const weight = 0.5 ** (row.age / R.fit_half_life_days) * (row.opened ? 1 : times.get(row.item)! ** -0.5);
      return [{ ...row.parts, place: Math.log1p(row.place ?? 0) / Math.log(25) }, outcome, weight];
    }));
  }
  putSetting(db, WEIGHTS_KEY(lang), { version: R.fit_version, fitted_at: now.toISOString(), weights: weights ?? WEIGHTS, impressions: found.length, fitted: weights !== null });
  return weights ?? { ...WEIGHTS };
}

// ------------------------------------------------------------------------------------------------ building the list place by place

export type Mix = Record<"format" | "subject", Map<string, number>>;
/** The share of a list each format and subject may take before its next item starts to cost ("": one you haven't tried). */
export function mixTargets(minutes: Record<"format" | "subject", Map<string, number>>, wishes: Record<string, Map<string, number>>): Mix {
  const targets = (trait: "format" | "subject") => {
    const [spent, said] = [minutes[trait], wishes[trait] ?? new Map<string, number>()];
    const total = [...spent.values()].reduce((a, b) => a + b, 0) + R.mix_prior_minutes * (spent.size + 1);
    const out = new Map([["", R.mix_range[0]]]);
    for (const name of new Set([...spent.keys(), ...said.keys()])) {
      const share = (1.3 * ((spent.get(name) ?? 0) + R.mix_prior_minutes)) / total;
      const wish = said.get(name) ?? 0;
      out.set(name, Math.max(R.mix_range[0], Math.min(R.mix_range[1], share)) * (wish > 0 ? 1.4 : wish < 0 ? 0.5 : 1));
    }
    return out;
  };
  return { format: targets("format"), subject: targets("subject") };
}

type Placeable = Labelled & { kind?: string; duration_sec?: number | null; word_count?: number | null; estimated?: boolean; _explore?: boolean };

/** The order of a list: each place to the item worth most there, less what resembling its neighbours costs (ranker._place). */
export function place<T extends Placeable>(pool: T[], scoreOf: (item: T) => number, vectors: Map<number, Vector>, shape: Shape, balance: boolean): T[] {
  const size = pool.length;
  const placed = new Uint8Array(size);
  const value = pool.map((item) => Math.log(Math.max(scoreOf(item), 1e-6)));
  const owner = pool.map(ownerKey);
  const bucket = pool.map((item) => lengthBucket(item.type, item.duration_sec, item.word_count));
  const uncertain = pool.map((item, n) => Boolean(item.estimated) || (owner[n] !== "" && !shape.tried.has(owner[n])));
  const mix = balance ? shape.mix : null;

  const alike = (a: number, b: number, topics: boolean): number => {
    const [x, y] = [pool[a], pool[b]];
    let sim = 0;
    if (owner[a] && owner[a] === owner[b]) sim += 1;
    if (topics) sim += 0.6 * Math.max(0, dot(vectors.get(x.id), vectors.get(y.id)));
    if (bucket[a] && bucket[a] === bucket[b]) sim += 0.25;
    if (x.kind && x.kind === y.kind) sim += 0.15;
    if (x.format && x.format === y.format) sim += 0.3;
    if (x.subject && x.subject === y.subject) sim += 0.35;
    if (x.audience && x.audience === y.audience) sim += 0.1;
    return sim;
  };
  /** Waiting places of `list`, from its first one still waiting. */
  const queue = (members: number[]) => {
    let at = 0;
    return {
      head: () => {
        while (at < members.length && placed[members[at]]) at++;
        return at < members.length ? members[at] : -1;
      },
      next: (count: number, out: number[]) => {
        while (at < members.length && placed[members[at]]) at++;
        for (let i = at, found = 0; i < members.length && found < count; i++) if (!placed[members[i]]) { out.push(members[i]); found++; }
      },
    };
  };
  const all = pool.map((_, n) => n);
  const waiting = queue(all);
  const unsure = queue(all.filter((n) => uncertain[n]));
  const unmeasured = queue(all.filter((n) => pool[n].estimated));
  const audiences = [...new Set(pool.map((i) => i.audience).filter(Boolean))].map((a) => queue(all.filter((n) => pool[n].audience === a)));
  const byOwner = new Map<string, number[]>();
  for (const n of all) if (byOwner.has(owner[n])) byOwner.get(owner[n])!.push(n); else byOwner.set(owner[n], [n]);
  const owners = [...byOwner].map(([key, members]) => ({ key, ...queue(members) }));

  const covered = new Set<number>();
  const onScreen = new Map<string, number>();
  const order: number[] = [];
  while (order.length < size) {
    const position = order.length;
    const topics = position < R.top;
    let exploring = position >= R.explore_first && (position - R.explore_first) % shape.exploreEvery === 0;
    const near = order.slice(-R.window);
    const found: number[] = [];
    waiting.next(topics ? R.lookahead : R.tail_lookahead, found);
    let onlyEstimated = false;
    if (exploring) {
      unsure.next(R.explore_reserve, found);
      if (Math.floor((position - R.explore_first) / shape.exploreEvery) % 2 === 1 && unmeasured.head() >= 0) {
        onlyEstimated = true;
        unmeasured.next(R.explore_reserve, found);
      }
    }
    let crowded = new Set<string>();
    const bonus: Record<string, number> = { learner: 0, native: 0 };
    if (balance) {
      // the best waiting item of each of the best channels and sites: an uncrowded one is among them
      const heads: number[] = [];
      for (const o of owners) {
        const head = o.key ? o.head() : -1;
        if (head < 0) continue;
        let at = heads.length;
        while (at > 0 && (value[heads[at - 1]] < value[head] || (value[heads[at - 1]] === value[head] && owner[heads[at - 1]] > o.key))) at--;
        if (at < R.owner_heads) {
          heads.splice(at, 0, head);
          if (heads.length > R.owner_heads) heads.pop();
        }
      }
      found.push(...heads);
      const last = order.slice(1 - R.owner_window).map((n) => owner[n]).filter(Boolean);
      crowded = new Set(last.filter((key) => last.filter((other) => other === key).length >= R.owner_cap));
      if (audiences.length > 1) for (const each of audiences) each.next(R.reserve, found);
      if (crowded.size && found.every((n) => !owner[n] || crowded.has(owner[n]))) {
        let extra = -1;
        for (const o of owners) {
          const head = crowded.has(o.key) ? -1 : o.head();
          if (head >= 0 && (extra < 0 || value[head] > value[extra])) extra = head;
        }
        if (extra >= 0) found.push(extra);
        else crowded = new Set(); // nothing else waiting: the cap gives way
      }
      const seen = order.slice(-R.balance_window).map((n) => pool[n].audience).filter(Boolean);
      if (audiences.length > 1 && seen.length) {
        const native = seen.filter((a) => a === "native").length / seen.length;
        bonus.native = R.balance_bonus * 2 * Math.max(0, shape.nativeShare - native);
        bonus.learner = R.balance_bonus * 2 * Math.max(0, native - shape.nativeShare);
      }
    }
    const over = { format: new Map<string, number>(), subject: new Map<string, number>() };
    if (mix && position >= 3) {
      for (const trait of ["format", "subject"] as const) {
        const last = order.slice(1 - R.mix_window).map((n) => pool[n][trait]);
        for (const name of new Set(last)) {
          if (!name) continue;
          const excess = (last.filter((n) => n === name).length + 1) / (last.length + 1) - (mix[trait].get(name) ?? mix[trait].get("") ?? R.mix_range[0]);
          if (excess > 0) over[trait].set(name, R.mix_cost * excess * Math.min(1, last.length / 6));
        }
      }
    }
    let [best, bestValue, plain, plainValue] = [-1, -Infinity, -1, -Infinity];
    for (const n of new Set(found)) {
      if (owner[n] && crowded.has(owner[n])) continue;
      const item = pool[n];
      const words = shape.learning.get(item.id) ?? [];
      let v = value[n] - shape.variety * near.reduce((most, other) => Math.max(most, alike(n, other, topics)), 0) + (bonus[item.audience ?? ""] ?? 0);
      if (words.length) v -= (R.word_overlap_penalty * words.filter((w) => covered.has(w)).length) / words.length;
      v -= (over.format.get(item.format ?? "") ?? 0) + (over.subject.get(item.subject ?? "") ?? 0);
      if (balance && owner[n]) v -= R.owner_fatigue * (onScreen.get(owner[n]) ?? 0);
      if (v > plainValue) [plain, plainValue] = [n, v];
      if (exploring && uncertain[n] && (item.estimated || !onlyEstimated) && v + R.explore_bonus > bestValue) [best, bestValue] = [n, v + R.explore_bonus];
    }
    if (best >= 0 && bestValue - R.explore_bonus < plainValue - R.explore_reach) best = -1; // nothing uncertain here is worth trying
    if (best < 0) [best, exploring] = [plain >= 0 ? plain : found[0], false];
    placed[best] = 1;
    pool[best]._explore = exploring;
    for (const word of shape.learning.get(pool[best].id) ?? []) covered.add(word);
    order.push(best);
    if (owner[best]) onScreen.set(owner[best], (onScreen.get(owner[best]) ?? 0) + 1);
    const gone = order.length > R.owner_screen ? owner[order[order.length - 1 - R.owner_screen]] : "";
    if (gone) onScreen.set(gone, onScreen.get(gone)! - 1);
  }
  return order.map((n) => pool[n]);
}

const best = <T extends { id: number }>(scoreOf: (item: T) => number) => (a: T, b: T) => scoreOf(b) - scoreOf(a) || a.id - b.id;

/** Your level's items, with content above and below it at regular places (variety.interleave_reach). */
function interleave<T extends Labelled>(core: T[], reach: T[], scoreOf: (item: T) => number): T[] {
  const challenges = reach.filter((i) => i.reach === "challenge").sort(best(scoreOf));
  const easy = reach.filter((i) => i.reach !== "challenge").sort(best(scoreOf));
  const owner = (item: T) => ownerKey(item) || `#${item.id}`;
  const out: T[] = [];
  let taken = 0;
  const next = (): T | null => {
    const [first, second] = taken % (V.challenge_per_easy + 1) === V.challenge_per_easy ? [easy, challenges] : [challenges, easy];
    const source = first.length ? first : second;
    if (!source.length) return null;
    taken++;
    const recent = new Set(out.slice(-V.reach_screen).map(owner));
    return source.splice(Math.max(0, source.slice(0, V.reach_lookahead).findIndex((i) => !recent.has(owner(i)))), 1)[0];
  };
  for (let i = 0; i < core.length; ) {
    const extra = out.length >= V.reach_first && (out.length - V.reach_first) % V.reach_every === 0 ? next() : null;
    out.push(extra ?? core[i++]);
  }
  return [...out, ...[...challenges, ...easy].sort(best(scoreOf))];
}

const isNews = (item: Labelled) => item.type === "article" && item.format === "news";
/** What came out this week is never far away (variety.keep_fresh). */
export function keepFresh<T extends Labelled & { _new?: boolean }>(items: T[], scoreOf: (item: T) => number): T[] {
  const owner = (item: T) => ownerKey(item) || `#${item.id}`;
  const fresh = items.filter((i) => i._new).sort(best(scoreOf));
  if (!fresh.length) return items;
  const out: T[] = [];
  const moved = new Set<number>();
  for (const item of items) {
    if (moved.has(item.id)) continue;
    const last = out.slice(1 - V.fresh_every);
    if (out.length >= V.fresh_first && !item._new && !last.some((i) => i._new)) {
      const close = new Set(last.map(owner));
      const waiting = fresh.find((i) => !moved.has(i.id) && !close.has(owner(i)));
      if (waiting && scoreOf(waiting) >= V.fresh_worth * scoreOf(item)) {
        moved.add(waiting.id);
        out.push(waiting);
      }
    }
    out.push(item);
    if (item._new) moved.add(item.id);
  }
  return out;
}

/** News articles spread out: a few in any screenful while there's something else to read that's worth about as much
 * (variety.space_news). */
export function spaceNews<T extends Labelled>(items: T[], scoreOf?: (item: T) => number): T[] {
  const out: T[] = [];
  const queue = [...items];
  while (queue.length) {
    let index = 0;
    if (isNews(queue[0]) && out.slice(1 - V.news_window).filter(isNews).length >= V.news_cap) {
      let others: number[] = [];
      for (let n = 0; n < queue.length && others.length < V.reach_lookahead; n++) if (!isNews(queue[n])) others.push(n);
      if (!others.length) return [...out, ...queue]; // only news is left: the cap gives way
      if (scoreOf) {
        const floor = scoreOf(queue[0]) * V.news_gives_way;
        others = others.filter((n) => scoreOf(queue[n]) >= floor);
        if (!others.length) {
          out.push(queue.shift()!);
          continue;
        }
      }
      const last = out.slice(1 - R.owner_window).map(ownerKey);
      index = others.find((n) => !ownerKey(queue[n]) || last.filter((key) => key === ownerKey(queue[n])).length < R.owner_cap) ?? others[0];
    }
    out.push(queue.splice(index, 1)[0]);
  }
  return out;
}

type Composable = Placeable & { origin: string; i1_score: number | null; _fill?: boolean; _new?: boolean };
const inBand = (item: Composable) => item.band === null || L.in_band.includes(item.band ?? "") || item.origin !== "scraper";

/** The whole list for a shelf, from labelled items sorted best first (recommend.compose). */
export function compose<T extends Composable>(items: T[], scoreOf: (item: T) => number, vectors: Map<number, Vector>, shape: Shape): T[] {
  let near = items.filter(inBand);
  let off = items.filter((i) => !inBand(i));
  let far: T[] = [];
  if (near.length >= L.min_in_band) { // what's hopelessly above your level takes no place among the others
    far = off.filter((i) => i.reach === "challenge" && (i.i1_score ?? 0) < V.reach_fit);
    off = off.filter((i) => !far.includes(i));
  }
  if (near.length >= L.min_in_band && !off.some((i) => i.reach === "challenge")) {
    const edge = near.filter((i) => i.band === "stretch").slice(0, Math.floor(near.length / V.reach_every));
    for (const item of edge) item.reach = "challenge";
    near = near.filter((i) => i.reach === null);
    off = [...off, ...edge].sort(best(scoreOf));
  }
  if (near.length < L.min_in_band) for (const item of off) item._fill = true;
  return [...interleave(keepFresh(spaceNews(place(near, scoreOf, vectors, shape, true), scoreOf), scoreOf), off, scoreOf), ...far];
}

// ------------------------------------------------------------------------------------------------ the orders, kept while they hold

interface Ranking { at: number; took: number; version: string; must: string; items: Item[]; vectors: Map<number, Vector>; worth: Worth; taste: Taste }
const kept = new WeakMap<LocalDb, Map<string, Ranking>>();
const tastes = new WeakMap<LocalDb, Map<string, { version: string; taste: Taste }>>();
const score = (item: Item) => item._score;

/** Forget the orders (a restored backup, a merge of another device's changes). */
export const forgetRankings = (db: LocalDb) => {
  kept.delete(db);
  tastes.delete(db);
};

function versions(db: LocalDb, lang: string, now: Date): { version: string; must: string } {
  // what must show in the very next list: what you said, dismissed, liked or rated, and a computer's new readings
  const must = JSON.stringify([
    now.toISOString().slice(0, 10), wordSubjects(db, lang).version, db.value("SELECT version FROM phone_packs WHERE name = ?", [`suggestions.${lang}`]),
    db.rows(
      "SELECT (SELECT group_concat(topic || weight || COALESCE(updated_at, '')) FROM interests), (SELECT group_concat(value_json) FROM app_settings WHERE key = 'reco.surprise' OR key GLOB :c), " +
        "(SELECT COUNT(*) || '/' || COALESCE(SUM(status = 'dismissed'), 0) || '/' || COALESCE(SUM(json_extract(metadata_json, '$.opinion') IS NOT NULL), 0) || '/' || " +
        "COALESCE(MAX(json_extract(metadata_json, '$.opinion_at')), '') || '/' || COALESCE(SUM(perceived_difficulty), 0) FROM content_items WHERE language_code = :l AND origin || status <> 'scrapercandidate')",
      { l: lang, c: `calibration.${lang}.*` },
    )[0],
  ]);
  const version = JSON.stringify([must, db.rows(
    "SELECT (SELECT COUNT(*) || '/' || MAX(id) FROM content_items WHERE language_code = :l), (SELECT COUNT(*) || '/' || MAX(computed_at) FROM content_scores), " +
      "(SELECT MAX(id) FROM activity_sessions), (SELECT COUNT(*) || '/' || COALESCE(MAX(status_changed_at), '') FROM user_words), " +
      "(SELECT COUNT(*) FROM content_items WHERE status = 'finished')", { l: lang },
  )[0]]);
  return { version, must };
}

function ranking(db: LocalDb, lang: string, shelf: string | null, ctx: Context): Ranking {
  const now = nowOf(ctx);
  const { version, must } = versions(db, lang, now);
  const key = `${lang}|${shelf ?? "all"}`;
  if (!kept.has(db)) kept.set(db, new Map());
  const orders = kept.get(db)!;
  const known = orders.get(key);
  // Ranking a big library takes a phone a moment: while things only trickle in (new finds, minutes watched), the order at
  // hand serves a while longer, the longer the more it took. What you've had since is left out of it either way.
  const age = Date.now() - (known?.at ?? 0);
  if (known && ((known.version === version && age < 30 * 60_000) || (known.must === must && known.took > 150 && age < known.took * 30))) return wanted(db, lang, known);

  const started = Date.now();
  const weights = weightsOf(db, lang, now);
  if (!tastes.has(db)) tastes.set(db, new Map());
  let taste = tastes.get(db)!.get(lang);
  if (taste?.version !== version) tastes.get(db)!.set(lang, (taste = { version, taste: tasteOf(db, lang, now) }));
  const profile = taste.taste;
  const words = wordSubjects(db, lang);
  let items = candidates(db, lang, shelf);
  label(items, learnerOwners(db, lang));
  labelSubjects(db, lang, items, words.subjects, words.version);
  const vectors = profile.vectors(items.filter((i) => i._own && !i.estimated).map((i) => i.id));
  const worth = worthOf(db, lang, items, profile, weights, now);
  for (const item of items) {
    const [factor, reasons] = multiplier(profile, item, vectors.get(item.id));
    const parts = partsOf(item, worth);
    item._score = base(item) * factor * Math.exp(PARTS.reduce((sum, name) => sum + weights[name] * parts[name], 0));
    item._taste = pyRound(factor, 3);
    item._said = reasons;
    item._parts = Object.fromEntries(PARTS.filter((name) => parts[name]).map((name) => [name, pyRound(parts[name], 3)]));
    item._weights = Object.fromEntries(Object.keys(item._parts).map((name) => [name, pyRound(weights[name], 3)]));
  }
  items.sort(best(score));
  const { seen, series } = alreadyHad(db, lang);
  items = withoutCopies(items, seen).filter((i) => !i._copy && !muted(profile, i));
  const [stay, held] = onePerSeries(items, series);
  const ordered = [...compose(stay, score, vectors, worth), ...held];
  ordered.forEach((item, n) => (item._place = n));
  const made = { at: Date.now(), took: Date.now() - started, version, must, items: ordered, vectors, worth, taste: profile };
  orders.set(key, made);
  return made;
}

/** An order without what you've had, hidden or put away since. */
function wanted(db: LocalDb, lang: string, known: Ranking): Ranking {
  const gone = new Set(db.rows(
    `SELECT ci.id FROM content_items ci WHERE ci.language_code = ? AND (ci.status IN ('dismissed', 'archived') OR ${SEEN_SQL})`, [lang],
  ).map((r) => Number(r[0])));
  return known.items.some((i) => gone.has(i.id)) ? { ...known, items: known.items.filter((i) => !gone.has(i.id)) } : known;
}

export const currentTaste = (db: LocalDb, lang: string, ctx: Context): Taste => tasteOf(db, lang, nowOf(ctx));

/** What a shelf's best places are made of: the share of each format and subject (discover.py crowding). */
export function crowding(db: LocalDb, lang: string, shelf: string, ctx: Context): Map<string, number> {
  const items = ranking(db, lang, shelf, ctx).items.slice(0, 90);
  const shares = new Map<string, number>();
  if (items.length < 20) return shares;
  for (const item of items) for (const name of [item.format, item.subject]) if (name) shares.set(name, (shares.get(name) ?? 0) + 1 / items.length);
  return shares;
}

// ------------------------------------------------------------------------------------------------ as the app shows them

/** An episode nothing is known of yet: the computer's score only gives it a place in the list, so no level is shown. */
const guessed = (item: Item) => item.estimated && item.type === "podcast_episode" && !["channel1", "channel3", "label"].includes(item.level_basis ?? "");

function reasonsOf(item: Item): string[] {
  const reasons = item.coverage !== null && !guessed(item)
    ? [`≈ ${pyRound(item.coverage * 100)}% known`]
    : [item.type === "podcast_episode" ? "from a show you follow" : item.origin === "scraper" ? "found for you" : "you added it", "level not measured yet"];
  const parts = item._parts ?? {};
  if (parts.series > 0) reasons.push("the next one in a series you're following");
  reasons.push(...(item._said ?? []));
  if (item._due) reasons.push(`brings back ${item._due} ${item._due === 1 ? "word" : "words"} you're learning, just as they start to fade`);
  else if (item.learning_words) reasons.push(`brings back ${item.learning_words} of your saved words`);
  if ((parts.learn ?? 0) >= 0.2) reasons.push("teaches more new words you're ready for than most");
  if ((parts.named ?? 0) > 0) reasons.push("made for your level, by its title");
  if (item._new) reasons.push("new this week");
  if (item._explore) reasons.push("something new to try: it helps the suggestions learn what you like");
  if (item._timeFit) reasons.push("fits the time left in today's goal");
  if (item._fill) reasons.push("the closest to your level found so far");
  else if (item.reach === "challenge") reasons.push("a challenge above your level: worth a try when you want to stretch");
  else if (item.reach === "easy") reasons.push("easy for you: relaxed practice");
  if (item.estimated) {
    if (item.type === "podcast_episode") {
      if (!guessed(item)) reasons.push(item.level_basis === "label" ? "level estimated from what the show says it's for" : "level estimated from the show's other episodes");
    } else reasons.push(item.level_basis === "label" ? "level estimated from the channel's label" : item.level_basis === "language" ? "a learner channel, level not measured yet" : "level estimated from the channel");
  }
  return reasons;
}

function present(db: LocalDb, item: Item) {
  // what may have changed since the order was made
  const [status, progress, later] = db.rows("SELECT status, progress, json_extract(metadata_json, '$.saved_at') IS NOT NULL FROM content_items WHERE id = ?", [item.id])[0] ?? [item.status, item.progress, 0];
  return {
    ...Object.fromEntries(Object.entries(item).filter(([key]) => !key.startsWith("_"))), id: item.id, status, progress, later: Boolean(later),
    ...(guessed(item) ? { coverage: null, expected_unknown: null, band: null, estimated: false } : {}),
    score: pyRound(item._score, 4), reasons: reasonsOf(item),
    explain: {
      fit: pyRound(item.i1_score ?? 0, 3), confidence: confidence(item), taste: item._taste ?? 1, parts: item._parts ?? {}, weights: item._weights ?? {},
      topic: item._topic ?? 0, explore: Boolean(item._explore),
    },
  };
}

/** One shelf's suggestions, a page at a time. */
export function feed(db: LocalDb, lang: string, shelf: string, offset: number, limit: number, level: string | null, ctx: Context) {
  const items = ranking(db, lang, shelf, ctx).items;
  const ordered = level && LEVEL_FILTER[level] ? items.filter((i) => LEVEL_FILTER[level].includes(i.band ?? "") && !guessed(i)) : items;
  const page = ordered.slice(offset, offset + limit);
  const end = offset + page.length;
  return {
    language: lang, shelf, total: ordered.length, estimated: ordered.filter((i) => i.estimated).length, items: page.map((i) => present(db, i)),
    next_offset: end < ordered.length ? end : null,
  };
}

/** Today's places per kind of content, in proportion to your recent minutes on each. */
export function kindQuotas(minutes: Map<string, number>, present: string[], n: number): Record<string, number> {
  const kinds = [...present].sort();
  if (kinds.length < 2) return Object.fromEntries(kinds.map((k) => [k, n]));
  const total = kinds.reduce((sum, k) => sum + (minutes.get(k) ?? 0), 0);
  const cap = Math.max(1, Math.ceil(L.kind_max_share * n));
  return Object.fromEntries(kinds.map((k) => [
    k, Math.max(1, Math.min(cap, pyRound((((minutes.get(k) ?? 0) + L.kind_prior_minutes) / (total + L.kind_prior_minutes * kinds.length)) * n))),
  ]));
}

function minutesLeft(db: LocalDb, lang: string, now: Date): number | null {
  const goal = setting<Record<string, number>>(db, "goals", {})[lang] ?? 60;
  const today = localDay(now);
  const done = db.rows(
    "SELECT started_at, active_seconds FROM activity_sessions WHERE language_code = ? AND is_baseline = 0 AND started_at >= ?", [lang, new Date(now.getTime() - 2 * DAY).toISOString()],
  ).reduce((sum, [at, seconds]) => sum + (localDay(String(at)) === today ? Number(seconds ?? 0) : 0), 0) / 60;
  return goal - done > 0 ? goal - done : null;
}

/** Today's short list: the same order, preferring what fits the minutes left in your goal (recommend.up_next). */
export function upNext(db: LocalDb, lang: string, n: number, ctx: Context) {
  const { items, vectors, worth } = ranking(db, lang, null, ctx);
  const left = minutesLeft(db, lang, nowOf(ctx));
  const explored = new Map(items.map((i) => [i.id, i._explore])); // the shelves' own marks, put back below
  for (const item of items) {
    const minutes = minutesOf(item, worth.wpm);
    const fit = !left || left < 5 || minutes === null ? 1 : minutes <= left * 1.25 ? 1.15 : minutes > left * 2 ? 0.8 : 1;
    item._today = item._score * fit;
    item._timeFit = fit > 1 && left !== null && left <= 30;
  }
  const today = (item: Item) => item._today ?? item._score;
  const near = items.filter((i) => !i.reach);
  const head = (near.length >= n ? near : items).slice(0, R.top);
  const last = (i: Item) => Number(i.estimated && !i._explore);
  const pool = place([...head].sort((a, b) => last(a) - last(b) || today(b) - today(a)), today, vectors, worth, true);
  const picks = new Set<Item>();
  const kinds = new Map<string, number>();
  const creators = new Map<string, number>();
  const take = (item: Item) => {
    picks.add(item);
    kinds.set(item.kind, (kinds.get(item.kind) ?? 0) + 1);
    if (item.creator) creators.set(item.creator, (creators.get(item.creator) ?? 0) + 1);
  };
  for (const band of ["stretch", "comfortable"]) {
    const match = pool.find((i) => i.band === band && !i.estimated && !picks.has(i));
    if (match) take(match);
  }
  const quota = kindQuotas(worth.kindMinutes, [...new Set(pool.map((i) => i.kind))], n);
  for (const [loose, cap] of [[0, L.creator_limit], [0, 3], [1, 3], [n, 4], [n, 6], [n, n]]) {
    for (const item of pool) {
      if (picks.size >= n) break;
      if (picks.has(item) || (kinds.get(item.kind) ?? 0) >= (quota[item.kind] ?? L.kind_limit) + loose || (item.creator && (creators.get(item.creator) ?? 0) >= cap)) continue;
      take(item);
    }
  }
  const shown = pool.filter((i) => picks.has(i)).slice(0, n).map((i) => present(db, i));
  for (const item of items) [item._explore, item._timeFit] = [explored.get(item.id), false];
  return { language: lang, available: items.length, picks: shown };
}

const ARTICLE: Record<string, string> = { video: "a video", podcast: "a podcast episode", reading: "something to read", manga: "manga" };

/** Up next beside a video or episode and after a text (recommend.related). */
export function related(db: LocalDb, id: number, n: number, ctx: Context) {
  const seed = db.get<{ lang: string; type: string; creator: string | null; site: string | null; collection_id: number | null; collection_index: number | null }>(
    "SELECT language_code AS lang, type, creator, json_extract(metadata_json, '$.site') AS site, collection_id, collection_index FROM content_items WHERE id = ?", [id],
  );
  if (!seed) throw new LocalApiError(404, "no such item");
  const { items, vectors, taste } = ranking(db, seed.lang, null, ctx);
  const [kind, owner] = [kindOf(seed.type), ownerKey(seed)];
  taste.vectors([id]);
  const about = vectors.get(id);
  const scored: [number, string, Item][] = [];
  for (const item of items) {
    if (item.id === id || (item.kind === "manga") !== (kind === "manga")) continue;
    const close = dot(about, vectors.get(item.id));
    const next = seed.collection_id !== null && item.collection_id === seed.collection_id && seed.collection_index !== null && item.collection_index === seed.collection_index + 1;
    const why = next ? "next" : owner && ownerKey(item) === owner ? "owner" : close >= L.related_topic_min ? "topic" : "";
    if (!why && item.kind !== kind) continue;
    scored.push([Math.log(Math.max(item._score, 1e-6)) + (why === "next" ? L.related_next : why === "owner" ? L.related_owner : 0) + L.related_topic * close, why, item]);
  }
  scored.sort((a, b) => b[0] - a[0] || a[2].id - b[2].id);
  const picks: [string, Item][] = [];
  const perOwner = new Map<string, number>();
  let others = 0;
  for (const [, why, item] of scored) {
    if (picks.length >= n) break;
    const key = ownerKey(item) || nameKey(`#${item.id}`);
    if ((perOwner.get(key) ?? 0) >= (key === owner ? L.related_per_owner : 2)) continue;
    if (item.kind !== kind && ++others > L.related_other_kinds) continue;
    perOwner.set(key, (perOwner.get(key) ?? 0) + 1);
    picks.push([why, item]);
  }
  const lead = picks.filter(([, item]) => item.kind === kind).slice(0, 2);
  const shownOwner = seed.creator || seed.site;
  return {
    item_id: id, language: seed.lang,
    items: [...lead, ...picks.filter((p) => !lead.includes(p))].map(([why, item]) => {
      const card = present(db, item);
      const say = why === "next" ? "the next one in this series"
        : why === "owner" ? (shownOwner ? `more from ${shownOwner}` : "more from the same source")
        : why === "topic" ? (item.kind === kind ? "on a similar topic" : `on a similar topic, as ${ARTICLE[item.kind]}`) : null;
      return { ...card, reasons: say ? [say, ...card.reasons] : card.reasons, related: why || "for_you" };
    }),
  };
}

/** What you're in the middle of: its own list, never mixed into the suggestions. */
export function continuing(db: LocalDb, lang: string, ctx: Context) {
  const ids = unfinished(db, lang, nowOf(ctx));
  const items = ids.length ? dressed(db, lang, db.all(`${ITEM_SQL} WHERE ci.id IN (${list(ids)}) AND ci.language_code = ?`, [lang])) : [];
  label(items, learnerOwners(db, lang));
  for (const item of items) {
    item.reach = null;
    item._score = base(item);
  }
  return { language: lang, items: ids.flatMap((id) => items.find((i) => i.id === id) ?? []).map((i) => present(db, i)) };
}

/** Cards that were on screen: each counts at most once every 6 hours, and is kept with what the ranking knew of it. */
export function recordSeen(db: LocalDb, ids: number[], surface: string, ctx: Context): number {
  const now = nowOf(ctx);
  const before = new Date(now.getTime() - R.seen_every_hours * 3_600_000).toISOString();
  const offered = new Map<number, Offered>();
  const asked = new Set(ids);
  // a shelf's own place says more than the mixed list's: "all" first, the shelves over it
  for (const [key, { items }] of [...(kept.get(db) ?? [])].sort(([a], [b]) => Number(b.endsWith("|all")) - Number(a.endsWith("|all")))) {
    for (const item of items) {
      if (!asked.has(item.id)) continue;
      offered.set(item.id, {
        lang: key.split("|")[0], place: item._place ?? 0,
        parts: {
          ...item._parts, level: pyRound(Math.log(Math.max(base(item), 1e-3)), 3), taste: pyRound(Math.log(Math.max(item._taste ?? 1, 1e-3)), 3),
          estimated: Number(item.estimated), format: item.format ?? null, subject: item.subject ?? null, explore: Number(Boolean(item._explore)),
        },
      });
    }
  }
  let counted = 0;
  db.tx(() => {
    for (const id of asked) {
      const { changes } = db.run(
        "INSERT INTO item_impressions (content_item_id, shown, first_shown_at, last_shown_at) SELECT ?, 1, ?, ? " +
          "WHERE EXISTS (SELECT 1 FROM content_items WHERE id = ?) ON CONFLICT(content_item_id) DO UPDATE SET shown = shown + 1, " +
          "last_shown_at = excluded.last_shown_at WHERE item_impressions.last_shown_at IS NULL OR item_impressions.last_shown_at < ?",
        [id, now.toISOString(), now.toISOString(), id, before],
      );
      counted += changes;
      if (changes && offered.has(id)) record(db, id, offered.get(id)!, surface, now);
    }
  });
  return counted;
}
