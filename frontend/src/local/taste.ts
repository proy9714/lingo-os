// What you like, learned from what you do and moved by what you said: a port of backend/app/services/taste.py (which
// explains it). The one difference: topics need an item's words, and the phone has those only of what it analysed
// itself; for the rest, how close each item is to what you enjoyed comes from the computer (packs.ts ItemWords).
import { RANKING } from "../generated/ranking.ts";
import type { LocalDb } from "./db.ts";
import { calibrationSummary } from "./engine.ts";
import { classify, isWatched, kindOf, labelSubjects, learnerOwners, nameKey, ownerKey, ownerOf, type Labelled } from "./labels.ts";
import { wordSubjects, type ItemWords } from "./packs.ts";
import { surpriseOf, wishesOf, type Wishes } from "./preferences.ts";
import { pyRound } from "./router.ts";

const T = RANKING.taste;
const R = RANKING.ranker;
const DAY = 86_400_000;
export type Vector = Map<number, number>;

export interface Signal extends Labelled {
  duration_sec: number | null;
  word_count: number | null;
  status: string;
  progress: number | null;
  dismissed_by_you: number;
  opened: boolean;
  seconds: number;
  sessions: number;
  last_session?: string | null;
  other_time?: string | null;
  first_session?: string | null;
  marked: number;
  opinion: string | null;
  dismiss_reason: string | null;
  rated: number | null;
}

export function lengthBucket(type: string, seconds: number | null | undefined, words: number | null | undefined): string | null {
  if (isWatched(type)) {
    if (!seconds) return null;
    const minutes = seconds / 60;
    return minutes < 6 ? "under 6 min" : minutes < 12 ? "6–12 min" : minutes < 20 ? "12–20 min" : minutes < 35 ? "20–35 min" : "over 35 min";
  }
  if (!words) return null;
  return words < 400 ? "short (under 400 words)" : words < 1000 ? "medium (400–1,000 words)" : words < 2500 ? "long (1,000–2,500 words)" : "very long (2,500+ words)";
}

/** From −1 (didn't like it) to +1.3 (liked it, or watched all of it and came back); null when it says nothing. */
export function engagement(item: Signal): number | null {
  const tooHard = (value: number) => value < 0 && (T.above_level.includes(item.band ?? "") || (item.rated ?? 0) >= 4);
  if (item.opinion === "dislike") return -1;
  if (item.dismissed_by_you) return T.not_about_taste.includes(item.dismiss_reason ?? "") ? null : T.mild_no;
  if (item.opinion === "like") return T.liked;
  if (item.marked && item.seconds < 60) return 0.4;
  if (isWatched(item.type)) {
    if (!item.seconds && !item.opened) return null;
    const share = item.seconds / (item.duration_sec || 600);
    let e = share >= 0.6 || item.status === "finished" ? 1 : share >= 0.3 ? 0.5 : share >= 0.1 ? 0 : -0.4;
    if (item.sessions >= 2 && share >= 0.3) e += 0.3;
    return tooHard(e) ? null : e;
  }
  const progress = item.progress ?? 0;
  if (item.status === "finished" || progress >= 0.6) return 1;
  if (item.seconds >= 300 || progress >= 0.25) return 0.5;
  if (item.opened && item.seconds < 60) return tooHard(-0.3) ? null : -0.3;
  return item.opened ? 0 : null;
}

const clamp = (value: number, low = -1, high = 1) => Math.max(low, Math.min(high, value));
const daysSince = (when: string | null | undefined, now: Date) => (when ? Math.max(0, (now.getTime() - Date.parse(when)) / DAY) || 0 : 0);
const encoder = new TextEncoder();

function hash(text: string): number {
  let h = 2166136261;
  for (const byte of encoder.encode(text)) h = Math.imul(h ^ byte, 16777619) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35) >>> 0;
  return (h ^ (h >>> 16)) >>> 0;
}

/** A draw from a Beta(α, β) belief, the same all day and on every device, from −1 to +1. */
export function dailyDraw(lang: string, key: string, day: string, alpha: number, beta: number): number {
  const u = (hash(`${lang}|${key}|${day}`) + 0.5) / 4294967296;
  const z = clamp((Math.log(u / (1 - u)) * Math.sqrt(3)) / Math.PI, -2.5, 2.5);
  const total = alpha + beta;
  return 2 * clamp(alpha / total + z * Math.sqrt((alpha * beta) / (total * total * (total + 1))), 0, 1) - 1;
}

const WISH = new Map(Object.entries(T.wish).map(([k, v]) => [Number(k), v]));
/** What's learned, moved by what you said: "more" never ends below neutral, "less" never above it. */
function stated(learned: number, weight: number | null): number {
  if (!weight) return learned;
  const wish = WISH.get(weight) ?? clamp(weight);
  return wish > 0 ? Math.min(1, Math.max(learned, 0) + wish) : Math.max(-1, Math.min(learned, 0) + wish);
}

export function dot(a: Vector | undefined, b: Vector | undefined): number {
  if (!a?.size || !b?.size) return 0;
  if (a.size > b.size) [a, b] = [b, a];
  let sum = 0;
  for (const [k, v] of a) sum += v * (b.get(k) ?? 0);
  return sum;
}

const SIGNAL_SQL =
  "SELECT ci.id, ci.type, ci.creator, json_extract(ci.metadata_json, '$.site') AS site, ci.duration_sec, ci.word_count, ci.status, ci.progress, " +
  "COALESCE(json_extract(ci.metadata_json, '$.dismissed_by_you'), 0) AS dismissed_by_you, ci.last_opened_at IS NOT NULL AS opened, " +
  "COALESCE(SUM(s.active_seconds), 0) AS seconds, COUNT(s.id) AS sessions, MAX(s.started_at) AS last_session, " +
  "COALESCE(json_extract(ci.metadata_json, '$.dismissed_at'), json_extract(ci.metadata_json, '$.opinion_at'), ci.last_opened_at, ci.added_at) AS other_time, " +
  "COALESCE(json_extract(ci.metadata_json, '$.marked_watched'), 0) AS marked, ci.title, json_extract(ci.metadata_json, '$.audience') AS _audience, " +
  "MIN(s.started_at) AS first_session, json_extract(ci.metadata_json, '$.opinion') AS opinion, " +
  "json_extract(ci.metadata_json, '$.dismiss_reason') AS dismiss_reason, ci.perceived_difficulty AS rated, cs.band " +
  "FROM content_items ci LEFT JOIN activity_sessions s ON s.content_item_id = ci.id LEFT JOIN content_scores cs ON cs.content_item_id = ci.id " +
  "WHERE ci.language_code = ? AND (s.id IS NOT NULL OR ci.last_opened_at IS NOT NULL OR json_extract(ci.metadata_json, '$.dismissed_by_you') = 1 " +
  "OR json_extract(ci.metadata_json, '$.opinion') IS NOT NULL OR json_extract(ci.metadata_json, '$.marked_watched') = 1) GROUP BY ci.id";

export const signalsOf = (db: LocalDb, lang: string) => db.all<Signal>(SIGNAL_SQL, [lang]).map((s) => ({ ...s, opened: Boolean(s.opened) }));

interface Anchor { id: number; title: string; kind: string; owner: string; weight: number; vector: Vector }

// ------------------------------------------------------------------------------------------------ topics of what the phone analysed

const list = (ids: Iterable<number>) => [...ids].map((i) => Math.trunc(i)).join(",");

function telling(db: LocalDb, lang: string): Map<number, number> {
  const docs = Number(db.value(
    "SELECT COUNT(DISTINCT cl.content_item_id) FROM content_lemmas cl JOIN content_items ci ON ci.id = cl.content_item_id WHERE ci.language_code = ?", [lang],
  )) || 1;
  const fillers = new Set(db.rows(`SELECT id FROM lexemes WHERE language_code = ? AND lower(lemma) IN (${T.fillers.map((w) => `'${w}'`).join(", ")})`, [lang]).map((r) => Number(r[0])));
  const out = new Map<number, number>();
  for (const [lexeme, count] of db.rows(
    "SELECT cl.lexeme_id, COUNT(*) FROM content_lemmas cl JOIN content_items ci ON ci.id = cl.content_item_id JOIN lexemes l ON l.id = cl.lexeme_id " +
      `WHERE ci.language_code = ? AND l.freq_rank BETWEEN ? AND ? AND ${T.topic_filter} GROUP BY cl.lexeme_id`, [lang, ...T.topic_ranks],
  )) {
    if (Number(count) / docs <= T.max_doc_share && !fillers.has(Number(lexeme))) out.set(Number(lexeme), Math.log((docs + 1) / (Number(count) + 1)) + 1);
  }
  return out;
}

function vectorsOf(db: LocalDb, ids: number[], idf: Map<number, number>): Map<number, Vector> {
  const raw = new Map<number, [number, number][]>();
  if (!idf.size || !ids.length) return new Map();
  for (const [id, lexeme, count] of db.rows(
    `SELECT cl.content_item_id, cl.lexeme_id, cl.count FROM content_lemmas cl JOIN lexemes l ON l.id = cl.lexeme_id WHERE cl.content_item_id IN (${list(ids)}) ` +
      `AND l.freq_rank BETWEEN ? AND ? AND ${T.topic_filter}`, T.topic_ranks,
  )) {
    const weight = idf.get(Number(lexeme));
    if (weight === undefined) continue;
    const terms = raw.get(Number(id)) ?? [];
    terms.push([Number(lexeme), (1 + Math.log(Number(count))) * weight]);
    raw.set(Number(id), terms);
  }
  return new Map([...raw].map(([id, terms]) => {
    const top = terms.sort((a, b) => b[1] - a[1]).slice(0, T.topic_terms);
    const norm = Math.sqrt(top.reduce((sum, [, w]) => sum + w * w, 0)) || 1;
    return [id, new Map(top.map(([k, w]) => [k, w / norm]))];
  }));
}

function unit(weights: Vector): Vector {
  const norm = Math.sqrt([...weights.values()].reduce((sum, v) => sum + v * v, 0)) || 1;
  return new Map([...weights].map(([k, v]): [number, number] => [k, v / norm]).filter(([, v]) => Math.abs(v) >= 0.005));
}

function topicWords(db: LocalDb, topics: Vector, count: number): string[] {
  const top = [...topics].filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]).slice(0, count).map(([k]) => k);
  if (!top.length) return [];
  const names = new Map(db.rows(`SELECT id, lemma FROM lexemes WHERE id IN (${list(top)})`).map((r) => [Number(r[0]), String(r[1])]));
  const words = top.map((k) => names.get(k) ?? "").filter((w) => w && [...w].every((c) => /\p{L}/u.test(c)));
  return words.filter((w, i) => words.findIndex((other) => other.toLowerCase() === w.toLowerCase()) === i);
}

// ------------------------------------------------------------------------------------------------ the profile

class Mean {
  readonly sums = new Map<string, number>();
  readonly weights = new Map<string, number>();
  add(key: string | null | undefined, value: number, weight: number): void {
    if (!key) return;
    this.sums.set(key, (this.sums.get(key) ?? 0) + value);
    this.weights.set(key, (this.weights.get(key) ?? 0) + weight);
  }
  /** Pulled toward neutral until there's enough evidence. */
  means(shrink: number, more: Map<string, number> = new Map()): Map<string, number> {
    return new Map([...this.sums].map(([k, sum]) => [k, clamp(sum / ((this.weights.get(k) ?? 0) + (more.get(k) ?? 0) + shrink))]));
  }
}
const add = (map: Map<string, number>, key: string, value: number) => map.set(key, (map.get(key) ?? 0) + value);

/** What the ranking sets on each item as it scores it. */
export interface Judged extends Labelled {
  kind: string;
  duration_sec: number | null;
  word_count: number | null;
  _topic?: number;
  _copy?: boolean;
  _words?: ItemWords;
}

export interface Taste {
  lang: string;
  day: string;
  signals: number;
  channels: Map<string, number>;
  names: Map<string, string>;
  evidence: Map<string, number>;
  beliefs: Map<string, [number, number]>;
  lengths: Map<string, number>;
  formats: Map<string, number>;
  subjects: Map<string, number>;
  mix: Record<"format" | "subject", Map<string, number>>;
  wishes: Wishes;
  surprise: string;
  kindMinutes: Map<string, number>;
  nativeShare: number;
  exploreEvery: number;
  topics: Vector;
  lately: Vector;
  topicWords: string[];
  latelyWords: string[];
  anchors: Anchor[];
  avoid: Anchor[];
  vectors: (ids: number[]) => Map<number, Vector>;
  draws: Map<string, number>;
}

/** How much you take to each format and subject, by name, with what you said: what the search for new content leans on. */
export function leanings(taste: Taste): Map<string, number> {
  const out = new Map<string, number>();
  for (const [kind, learned] of [["format", taste.formats], ["subject", taste.subjects]] as const) {
    for (const name of new Set([...learned.keys(), ...taste.wishes[kind].keys()])) out.set(name, stated(learned.get(name) ?? 0, taste.wishes[kind].get(name) ?? null));
  }
  return out;
}

/** Channels and sites whose cards you keep passing by: weight of evidence against them (ranker.skipped_owners). */
function skippedOwners(db: LocalDb, lang: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const [type, creator, site, shown] of db.rows(
    "SELECT ci.type, ci.creator, json_extract(ci.metadata_json, '$.site'), ii.shown FROM item_impressions ii JOIN content_items ci ON ci.id = ii.content_item_id " +
      "WHERE ci.language_code = ? AND ii.shown > ? AND ci.last_opened_at IS NULL AND NOT EXISTS (SELECT 1 FROM activity_sessions s WHERE s.content_item_id = ci.id)",
    [lang, R.skip_free],
  )) {
    const key = ownerKey({ type: String(type), creator: creator as string | null, site: site as string | null });
    if (key) add(out, key, 0.15 * Math.min(Number(shown) - R.skip_free, 4));
  }
  return out;
}

export function tasteOf(db: LocalDb, lang: string, now: Date): Taste {
  const owners = learnerOwners(db, lang);
  const words = wordSubjects(db, lang);
  const signals = signalsOf(db, lang);
  labelSubjects(db, lang, signals, words.subjects, words.version);
  const [channel, length, format, subject] = [new Mean(), new Mean(), new Mean(), new Mean()];
  const beliefs = new Map<string, [number, number]>();
  const belief = (key: string) => {
    if (!beliefs.has(key)) beliefs.set(key, [T.prior, T.prior]);
    return beliefs.get(key)!;
  };
  const names = new Map<string, string>();
  const mix = { format: new Map<string, number>(), subject: new Map<string, number>() };
  const kindMinutes = new Map<string, number>();
  const enjoyedBy = new Map<string, number>();
  const seenBy = new Map<string, number>();
  const weighted: [number, number][] = [];
  const recently: [number, number][] = [];
  const liked: [number, Signal, number][] = [];
  const disliked: [number, Signal, number][] = [];
  const first = new Map<string, string>();
  for (const item of signals) {
    const key = ownerKey(item);
    if (key && item.first_session && (!first.has(key) || item.first_session < first.get(key)!)) first.set(key, item.first_session);
  }
  let count = 0;
  let [tried, worked] = [T.new_try_prior[0] + T.new_try_prior[1], T.new_try_prior[0]];
  for (const item of signals) {
    const e = engagement(item);
    if (e === null) continue;
    const age = daysSince(item.last_session || item.other_time, now);
    const w = 0.5 ** (age / T.half_life_days);
    count++;
    const enjoyed = clamp((e + 1) / 2.3, 0, 1);
    const [owner, key] = [ownerOf(item), ownerKey(item)];
    if (owner) {
      if (!names.has(key)) names.set(key, owner);
      channel.add(key, w * e, w);
      const b = belief(key);
      b[0] += w * enjoyed;
      b[1] += w * (1 - enjoyed);
    }
    length.add(lengthBucket(item.type, item.duration_sec, item.word_count), w * e, w);
    const [audience, fmt] = classify(item, owners);
    format.add(fmt, w * e, w);
    subject.add(item.subject, w * e, w);
    const shareW = 0.5 ** (age / T.share_half_life_days);
    add(enjoyedBy, audience, shareW * enjoyed);
    add(seenBy, audience, shareW);
    let seconds = item.seconds;
    if (item.marked && seconds < 60) seconds = 0.5 * (item.duration_sec || ((item.word_count ?? 0) / 150) * 60);
    if (item.duration_sec) seconds = Math.min(seconds, 1.5 * item.duration_sec);
    const spent = (shareW * Math.min(seconds, 7200)) / 60;
    add(kindMinutes, kindOf(item.type), spent);
    if (fmt) add(mix.format, fmt, spent);
    if (item.subject) add(mix.subject, item.subject, spent);
    if (owner && item.first_session && first.get(key) === item.first_session) {
      tried += w;
      worked += e >= 0.5 ? w : 0;
    }
    if (e !== 0) {
      weighted.push([item.id, w * e]);
      if (age <= T.lately_days) recently.push([item.id, 0.5 ** (age / T.lately_half_life_days) * e]);
    }
    if (e >= 0.5) liked.push([age, item, 0.5 ** (age / T.anchor_half_life_days) * Math.min(1, e)]);
    else if (e <= -0.3) disliked.push([age, item, 0.5 ** (age / T.avoid_half_life_days) * Math.min(1, -e)]);
  }
  // cards passed by again and again: weakly against their format and their audience
  for (const card of db.all<Labelled & { shown: number; last_shown_at: string | null }>(
    "SELECT ci.id, ci.type, ci.title, ci.creator, json_extract(ci.metadata_json, '$.site') AS site, json_extract(ci.metadata_json, '$.audience') AS _audience, " +
      "ii.shown, ii.last_shown_at FROM item_impressions ii JOIN content_items ci ON ci.id = ii.content_item_id WHERE ci.language_code = ? AND ii.shown > 2 " +
      "AND ci.last_opened_at IS NULL AND NOT EXISTS (SELECT 1 FROM activity_sessions s WHERE s.content_item_id = ci.id)", [lang],
  )) {
    const weight = T.passed_weight * Math.min(card.shown - 2, 3) * 0.5 ** (daysSince(card.last_shown_at, now) / T.share_half_life_days);
    const [audience, fmt] = classify(card, owners);
    add(seenBy, audience, weight);
    format.add(fmt, -0.3 * weight, weight);
  }
  // what you like in your other languages, faintly
  for (const [other] of db.rows("SELECT DISTINCT language_code FROM activity_sessions WHERE language_code <> ?", [lang])) {
    const code = String(other);
    const elsewhere = signalsOf(db, code);
    const theirs = wordSubjects(db, code);
    labelSubjects(db, code, elsewhere, theirs.subjects, theirs.version);
    const theirOwners = learnerOwners(db, code);
    for (const item of elsewhere) {
      const e = engagement(item);
      if (e === null) continue;
      const w = T.other_languages * 0.5 ** (daysSince(item.last_session || item.other_time, now) / T.half_life_days);
      length.add(lengthBucket(item.type, item.duration_sec, item.word_count), w * e, w);
      format.add(classify(item, theirOwners)[1], w * e, w);
      subject.add(item.subject, w * e, w);
    }
  }
  const skipped = skippedOwners(db, lang);
  for (const [key, weight] of skipped) {
    belief(key)[1] += weight;
    channel.sums.set(key, (channel.sums.get(key) ?? 0) - weight);
  }
  const rounded = (map: Map<string, number>) => new Map([...map].filter(([, v]) => v > 0).map(([k, v]) => [k, pyRound(v, 1)]));
  const rate = (a: string) => ((enjoyedBy.get(a) ?? 0) + 1) / ((seenBy.get(a) ?? 0) + 2);
  const [low, high] = T.explore_range;

  const idf = telling(db, lang);
  const cache = new Map<number, Vector>();
  const vectors = (ids: number[]) => {
    const missing = ids.filter((i) => !cache.has(i));
    for (const [id, vector] of vectorsOf(db, missing, idf)) cache.set(id, vector);
    return cache;
  };
  const byAge = (a: [number, Signal, number], b: [number, Signal, number]) => a[0] - b[0];
  const keptLiked = liked.sort(byAge).slice(0, T.anchors);
  const keptDisliked = disliked.sort(byAge).slice(0, T.anchors);
  vectors([...new Set([...weighted.map(([id]) => id), ...[...keptLiked, ...keptDisliked].map(([, item]) => item.id)])]);
  const summed = (parts: [number, number][]) => {
    const out: Vector = new Map();
    for (const [id, weight] of parts) for (const [k, v] of cache.get(id) ?? []) out.set(k, (out.get(k) ?? 0) + weight * v);
    return unit(out);
  };
  const anchorsOf = (kept: [number, Signal, number][]): Anchor[] => kept.flatMap(([, item, weight]) => {
    const vector = cache.get(item.id);
    return vector?.size ? [{ id: item.id, title: item.title ?? "", kind: kindOf(item.type), owner: ownerKey(item), weight, vector }] : [];
  });
  const [topics, lately] = [summed(weighted), summed(recently)];
  const said = topicWords(db, topics, 25);
  return {
    lang, day: now.toISOString().slice(0, 10), signals: count, names, beliefs, topics, lately, vectors,
    channels: channel.means(T.channel_shrink, skipped), evidence: channel.weights, lengths: length.means(T.length_shrink),
    formats: format.means(T.format_shrink), subjects: subject.means(T.format_shrink),
    mix: { format: rounded(mix.format), subject: rounded(mix.subject) }, wishes: wishesOf(db, lang), surprise: surpriseOf(db),
    kindMinutes: rounded(kindMinutes),
    nativeShare: clamp(rate("native") / (rate("native") + rate("learner")), T.native_range[0], T.native_range[1]),
    exploreEvery: count < 8 ? 5 : pyRound(high - (high - low) * (worked / tried)),
    topicWords: said, latelyWords: topicWords(db, lately, 15).filter((w) => !said.slice(0, 6).includes(w)),
    anchors: anchorsOf(keptLiked), avoid: anchorsOf(keptDisliked), draws: new Map(),
  };
}

const wishFor = (taste: Taste, kind: string, name: string | null | undefined): number | null =>
  name ? taste.wishes[kind]?.get(kind === "channel" ? nameKey(name) : name) ?? null : null;

/** You said never: its channel or site, its subject or its format. */
export const muted = (taste: Taste, item: Labelled) =>
  ([["channel", ownerOf(item)], ["subject", item.subject], ["format", item.format]] as const).some(([kind, name]) => (wishFor(taste, kind, name) ?? 0) <= -1);

function nearest(anchors: Anchor[], vector: Vector, exclude: number): [number, Anchor | null] {
  let [best, close]: [Anchor | null, number] = [null, 0];
  for (const anchor of anchors) {
    if (anchor.id === exclude) continue;
    const near = dot(anchor.vector, vector);
    if (near > 0 && near * anchor.weight > close * (best?.weight ?? 0)) [best, close] = [anchor, near];
  }
  return [close, best];
}

/** [×factor, reasons] for one item. */
export function multiplier(taste: Taste, item: Judged, vector: Vector | undefined): [number, string[]] {
  const [owner, key] = [ownerOf(item), ownerKey(item)];
  const channel = taste.channels.get(key) ?? 0;
  let sampled = channel;
  if (taste.signals >= 3) {
    let draw = 0;
    if (owner) {
      if (!taste.draws.has(key)) taste.draws.set(key, dailyDraw(taste.lang, key, taste.day, ...(taste.beliefs.get(key) ?? [T.prior, T.prior])));
      draw = taste.draws.get(key)!;
    }
    sampled = T.draw_share * draw + (1 - T.draw_share) * channel;
  }
  const said = { channel: wishFor(taste, "channel", owner), subject: wishFor(taste, "subject", item.subject), format: wishFor(taste, "format", item.format) };
  sampled = stated(sampled, said.channel);
  const bucket = lengthBucket(item.type, item.duration_sec, item.word_count);
  const length = bucket ? taste.lengths.get(bucket) ?? 0 : 0;
  const form = item.format ? stated(taste.formats.get(item.format) ?? 0, said.format) : 0;
  const about = item.subject ? stated(taste.subjects.get(item.subject) ?? 0, said.subject) : 0;
  const reasons: string[] = [];
  for (const [kind, name] of [["channel", owner], ["subject", item.subject], ["format", item.format]] as const) {
    if ((said[kind] ?? 0) > 0) reasons.push(`you asked for more ${kind === "channel" ? "from " : ""}${name}`);
  }
  if (channel >= 0.35 && owner) reasons.push(`you often ${isWatched(item.type) ? "watch" : "read"} ${owner}`);
  let topic = item._words?.topic ?? 0;
  let copy = Boolean(item._words?.copy);
  let because = item._words?.because ?? null;
  if (vector?.size) {
    const M = T.topic_mix;
    const [near, anchor] = nearest(taste.anchors, vector, item.id);
    const [away, avoided] = nearest(taste.avoid, vector, item.id);
    topic = clamp(
      M.long * dot(vector, taste.topics) + M.lately * dot(vector, taste.lately) + M.nearest * near * (anchor?.weight ?? 0) - M.avoid * away * (avoided?.weight ?? 0),
      -0.5, 0.8,
    );
    copy = anchor !== null && near >= T.duplicate_min && anchor.owner !== key;
    if (copy) topic = Math.min(topic, 0);
    const title = anchor ? (anchor.title.length <= 60 ? anchor.title : `${anchor.title.slice(0, 57).trimEnd()}…`) : "";
    const verb = (T.verbs as Record<string, string>)[anchor?.kind ?? "video"];
    because = copy ? `looks a lot like “${title}”, which you've ${verb}`
      : anchor && near >= T.because_min && topic > 0 && (anchor.owner !== key || !reasons.length) ? `because you ${verb} “${title}”`
      : topic >= 0.25 ? "similar to things you enjoyed" : null;
  }
  item._copy = copy;
  item._topic = pyRound(topic, 3);
  const W = T.weights;
  const raw = W.channel * sampled + W.length * length + W.format * form + W.subject * about + W.topic * topic - (copy ? T.duplicate_cost : 0);
  if (because) reasons.push(because);
  if (about >= 0.3 && item.subject && !said.subject) reasons.push(`about something you enjoy (${item.subject})`);
  if (form >= 0.3 && item.format && !said.format) reasons.push(`a kind you enjoy (${item.format})`);
  if (length >= 0.3 && bucket) reasons.push(`a length you usually finish (${bucket})`);
  if (owner && taste.signals >= 3 && !taste.channels.has(key) && sampled > 0.3 && !reasons.length) reasons.push(`new ${isWatched(item.type) ? "channel" : "source"} for you`);
  return [Math.exp(T.ceiling * Math.tanh(raw / T.ceiling)), reasons];
}

/** What the app has learned of your taste, for Settings (TasteProfile.summary). */
export function tasteSummary(db: LocalDb, taste: Taste, now: Date): Record<string, unknown> {
  const top = (map: Map<string, number>, sign: 1 | -1, limit: number) => [...map].filter(([, v]) => v * sign > 0.05).sort((a, b) => sign * (b[1] - a[1])).slice(0, limit);
  const named = (key: string, map: Map<string, number>, sign: 1 | -1, limit: number) => top(map, sign, limit).map(([k, v]) => ({ [key]: k, affinity: pyRound(v, 2) }));
  const channels = (sign: 1 | -1, limit: number) => top(taste.channels, sign, limit).map(([k, v]) => ({ name: taste.names.get(k) ?? k, affinity: pyRound(v, 2), key: k }));
  const total = [...taste.kindMinutes.values()].reduce((a, b) => a + b, 0);
  const calibration = (["listening", "reading"] as const).map((m) => [m, calibrationSummary(db, taste.lang, m, now)]);
  return {
    calibration: Object.fromEntries(calibration),
    language: taste.lang, signals: taste.signals,
    channels: channels(1, 8).map(({ key, ...row }) => ({ ...row, evidence: pyRound(taste.evidence.get(key) ?? 0, 1) })),
    less_of: channels(-1, 4).map(({ name, affinity }) => ({ name, affinity })),
    lengths: named("bucket", taste.lengths, 1, 3), topics: taste.topicWords.slice(0, 12), lately: taste.latelyWords.slice(0, 8),
    formats: named("format", taste.formats, 1, 4), fewer_formats: named("format", taste.formats, -1, 3),
    subjects: named("subject", taste.subjects, 1, 5), fewer_subjects: named("subject", taste.subjects, -1, 3),
    kinds: [...taste.kindMinutes].sort((a, b) => b[1] - a[1]).map(([kind, m]) => ({ kind, share: pyRound(m / total, 3), minutes: pyRound(m) })),
    native_share: pyRound(taste.nativeShare, 2), explore_every: taste.exploreEvery,
  };
}
