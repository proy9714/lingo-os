// What each suggestion is and what it's about, worked out from its title, its channel or site and where it was found:
// ports of backend/app/services/variety.py (made for learners or not, format, series) and subjects.py. The word lists
// come from the computer (generated/ranking.ts); tests/ranking.test.ts checks that both say the same.
import { RANKING } from "../generated/ranking.ts";
import type { LocalDb } from "./db.ts";
import { titleKey } from "./detect.ts";
import { casefold, englishTitle, LEARNER, Words } from "./podcasts.ts";

const V = RANKING.variety;
const S = RANKING.subjects;

/** What the lists need to know of an item, whichever query it came from. */
export interface Labelled {
  id: number;
  type: string;
  title: string | null;
  creator?: string | null;
  site?: string | null;
  band?: string | null;
  published_at?: string | null;
  audience?: string;
  format?: string | null;
  subject?: string | null;
  reach?: string | null;
  /** set by discovery for feeds made for learners */
  _audience?: string | null;
  _series?: string | null;
  _dated?: boolean;
  _number?: number | null;
}

const WATCH_TYPES = new Set(["youtube", "video", "audio", "podcast_episode"]);
export const isWatched = (type: string) => WATCH_TYPES.has(type);

const nameKeys = new Map<string, string>();
/** A name without its spaces, signs and capitals (catalog.name_key). */
export function nameKey(name: string | null | undefined): string {
  if (!name) return "";
  let key = nameKeys.get(name);
  if (key === undefined) {
    if (nameKeys.size > 20_000) nameKeys.clear();
    nameKeys.set(name, (key = titleKey(name)));
  }
  return key;
}

/** The channel (videos, episodes) or site (reading) an item belongs to. */
export const ownerOf = (item: { type: string; creator?: string | null; site?: string | null }): string | null =>
  (isWatched(item.type) ? item.creator : item.site || item.creator) || null;
export const ownerKey = (item: { type: string; creator?: string | null; site?: string | null }) => nameKey(ownerOf(item));

export function kindOf(type: string): "manga" | "podcast" | "reading" | "video" {
  if (type === "manga_volume") return "manga";
  if (type === "podcast_episode") return "podcast";
  return ["epub", "pdf", "article", "text"].includes(type) ? "reading" : "video";
}

// ------------------------------------------------------------------------------------------------ format and audience

const TEACHES = new Words(V.teaches_words);
const FORMATS = Object.entries(V.format_words).map(([name, words]) => [name, new Words(words)] as const);
const NEWS_SITES = new Set(V.news_sites);
const NATIVE_SECTION = new RegExp(V.native_section, "iu");

const labels = new Map<string, [boolean, string | null]>();
function labelsOf(text: string): [boolean, string | null] {
  let found = labels.get(text);
  if (!found) {
    const folded = casefold(text);
    found = [LEARNER.search(folded), FORMATS.find(([, words]) => words.search(folded))?.[0] ?? null];
    if (labels.size > 20_000) labels.clear();
    labels.set(text, found);
  }
  return found;
}

/** The format some words name, if any. */
export const formatIn = (text: string): string | null => labelsOf(text)[1];

/** [audience, format] of an item (variety.classify). */
export function classify(item: Labelled, owners: Set<string>): ["learner" | "native", string | null] {
  const title = item.title ?? "";
  let [learner, format] = labelsOf([title, item.creator ?? "", item.site ?? ""].join(" "));
  learner ||= englishTitle(title);
  const audience = item._audience === "learner" || item._audience === "native"
    ? item._audience
    : learner || owners.has(nameKey(item.site || item.creator)) ? "learner" : "native";
  if (format === null) {
    if (item.type === "podcast_episode") format = "talk";
    else if (casefold(item.site ?? "").startsWith("wikipedia")) format = "encyclopedia";
    else if (TEACHES.search(casefold(title))) format = "lesson";
    else if (item.type === "article" && NEWS_SITES.has(nameKey(item.site || item.creator))) format = "news";
  }
  return [audience, format];
}

/** Channels known to be made for learners: the Comprehensible Input Wiki's, but for its lists of native content. */
export function learnerOwners(db: LocalDb, lang: string): Set<string> {
  const out = new Set<string>();
  for (const [name, config] of db.rows("SELECT name, config_json FROM content_sources WHERE language_code = ? AND origin = 'ci_wiki' AND kind = 'youtube_channel'", [lang])) {
    const { section, channel } = JSON.parse(String(config || "{}")) as { section?: string; channel?: string };
    if (NATIVE_SECTION.test(section ?? "")) continue;
    out.add(nameKey(String(name)));
    if (channel) out.add(nameKey(channel));
  }
  return out;
}

// ------------------------------------------------------------------------------------------------ issues and parts of a series

const EDGE_L = String.raw`(?<![\p{L}\p{N}_])`;
const EDGE_R = String.raw`(?![\p{L}\p{N}_])`;
const DATE = new RegExp(
  String.raw`${EDGE_L}(?:\p{Nd}{1,2}[./-]\s?\p{Nd}{1,2}[./-]\s?(?:20)?\p{Nd}{2}|20\p{Nd}{2}[./-]\p{Nd}{1,2}[./-]\p{Nd}{1,2})${EDGE_R}` +
    String.raw`|20\p{Nd}{2}\s?年\s?\p{Nd}{1,2}\s?月\s?\p{Nd}{1,2}\s?日`, "gu",
);
const LEVEL = new RegExp(`${EDGE_L}[ABCabc][12]${EDGE_R}`, "gu");
const NUMBER = /\p{Nd}+/gu;
const ZEROS = [0x30, 0x660, 0x6f0, 0x966, 0x9e6, 0xff10]; // Latin, Arabic, Persian, Devanagari, Bengali, full-width
const digits = (text: string) =>
  Number([...text].slice(0, 9).map((c) => c.codePointAt(0)! - (ZEROS.find((z) => c.codePointAt(0)! >= z && c.codePointAt(0)! < z + 10) ?? 0x30)).join(""));

/** [series, dated, number] of a title with a date or a number in it (variety.series_of). */
export function seriesOf(owner: string, title: string): [string | null, boolean, number | null] {
  const bare = title.replace(DATE, " ");
  const dated = bare !== title;
  const rest = bare.replace(LEVEL, " ");
  const numbers = rest.match(NUMBER) ?? [];
  if (!dated && !numbers.length) return [null, false, null];
  const letters = [...casefold(rest.replace(NUMBER, " "))].filter((c) => /\p{L}/u.test(c));
  if (letters.length < V.series_min_letters) return [null, false, null];
  return [`${owner}|${letters.join("")}`, dated, numbers.length && !dated ? digits(numbers[numbers.length - 1]) : null];
}

const reachOf = (band: string | null | undefined) => (band === "too_hard" ? "challenge" : band === "too_easy" ? "easy" : null);

/** Set each item's audience, format, series and reach in place (variety.label). */
export function label(items: Labelled[], owners: Set<string>): void {
  for (const item of items) {
    [item.audience, item.format] = classify(item, owners);
    [item._series, item._dated, item._number] = seriesOf(ownerKey(item), item.title ?? "");
    item.reach = reachOf(item.band);
  }
}

/** One card per series: its latest issue, or the part after the last one you've had. The others wait at the end. */
export function onePerSeries<T extends Labelled>(items: T[], had: Map<string, number>): [T[], T[]] {
  const groups = new Map<string, T[]>();
  for (const item of items) if (item._series) groups.set(item._series, [...(groups.get(item._series) ?? []), item]);
  const leads = new Map<string, number>();
  const held: T[] = [];
  for (const [key, group] of groups) {
    const last = had.get(key);
    const done = (i: T) => Number(last !== undefined && i._number! <= last);
    const order = group.some((i) => i._dated)
      ? [...group].sort((a, b) => ((a.published_at ?? "") < (b.published_at ?? "") ? 1 : (a.published_at ?? "") > (b.published_at ?? "") ? -1 : b.id - a.id))
      : [...group].sort((a, b) => done(a) - done(b) || a._number! - b._number! || a.id - b.id);
    leads.set(key, order[0].id);
    held.push(...order.slice(1));
  }
  return [items.filter((i) => !i._series || leads.get(i._series) === i.id), held];
}

// ------------------------------------------------------------------------------------------------ subject

export const SUBJECTS = Object.keys(S.words);
export const FORMAT_NAMES: string[] = V.formats;
const SUBJECT_WORDS = Object.entries(S.words).map(([name, words]) => [name, new Words(words)] as const);

const subjects = new Map<string, string | null>();
/** The subject whose words come up most in a line of text (the first listed at a tie). */
export function subjectIn(text: string): string | null {
  let found = subjects.get(text);
  if (found === undefined) {
    const folded = casefold(text);
    let most = 0;
    found = null;
    for (const [name, words] of SUBJECT_WORDS) {
      const hits = words.count(folded);
      if (hits > most) [found, most] = [name, hits];
    }
    if (subjects.size > 40_000) subjects.clear();
    subjects.set(text, found);
  }
  return found;
}

export function subjectOfText(item: { title?: string | null; creator?: string | null; site?: string | null }, description: string | null = null): string | null {
  for (const value of [item.title, description, `${item.creator ?? ""} ${item.site ?? ""}`]) {
    const found = value ? subjectIn([...value.slice(0, 1200)].slice(0, 600).join("")) : null;
    if (found) return found;
  }
  return null;
}

const counted = (counts: Map<string, number>) => [...counts].sort((a, b) => b[1] - a[1] || SUBJECTS.indexOf(a[0]) - SUBJECTS.indexOf(b[0]));

/** Items analysed on this phone, by the words in them. */
function subjectsOfWords(db: LocalDb, lang: string, ids: number[]): Map<number, string> {
  const out = new Map<number, string>();
  if (!ids.length) return out;
  const wanted = new Set(ids);
  const perItem = new Map<number, Map<string, number>>();
  for (const [id, lemma] of db.rows(
    "SELECT cl.content_item_id, l.lemma FROM content_lemmas cl JOIN lexemes l ON l.id = cl.lexeme_id " +
      "WHERE l.language_code = ? AND l.is_proper = 0 AND l.freq_rank BETWEEN 300 AND 40000", [lang],
  )) {
    const subject = wanted.has(Number(id)) ? subjectIn(String(lemma)) : null;
    if (!subject) continue;
    const counts = perItem.get(Number(id)) ?? new Map<string, number>();
    counts.set(subject, (counts.get(subject) ?? 0) + 1);
    perItem.set(Number(id), counts);
  }
  for (const [id, counts] of perItem) {
    const [first, second] = counted(counts);
    if (first[1] >= S.min_lemmas && (!second || first[1] >= S.lead * second[1])) out.set(id, first[0]);
  }
  return out;
}

interface Told { version: string; items: Map<number, string>; owners: Map<string, string> }
const told = new WeakMap<LocalDb, Map<string, Told>>();

/** Set each item's `subject` in place (subjects.label). `fromWords` are the computer's readings of items whose words
 * only it has, by their global id. */
export function labelSubjects(db: LocalDb, lang: string, items: Labelled[], fromWords: Map<string, string>, packVersion: string): void {
  const version = JSON.stringify([packVersion, db.rows(
    "SELECT COUNT(*), MAX(ci.id), COUNT(ca.content_item_id), MAX(ca.analyzed_at) FROM content_items ci LEFT JOIN content_analysis ca ON ca.content_item_id = ci.id WHERE ci.language_code = ?", [lang],
  )[0]]);
  let known = told.get(db)?.get(lang);
  if (known?.version !== version) {
    known = { version, items: new Map(), owners: new Map() };
    const owners = new Map<number, string>();
    const unsaid: number[] = [];
    for (const [id, gid, type, title, creator, site, description, measured] of db.rows(
      "SELECT ci.id, ci.gid, ci.type, ci.title, ci.creator, json_extract(ci.metadata_json, '$.site'), json_extract(ci.metadata_json, '$.description'), " +
        "ca.content_item_id IS NOT NULL FROM content_items ci LEFT JOIN content_analysis ca ON ca.content_item_id = ci.id WHERE ci.language_code = ?", [lang],
    ) as [number, string | null, string, string | null, string | null, string | null, string | null, number][]) {
      owners.set(id, ownerKey({ type, creator, site }));
      const found = subjectOfText({ title, creator, site }, description) ?? fromWords.get(gid ?? "");
      if (found) known.items.set(id, found);
      else if (measured) unsaid.push(id);
    }
    for (const [id, subject] of subjectsOfWords(db, lang, unsaid)) known.items.set(id, subject);
    const totals = new Map<string, number>();
    const per = new Map<string, Map<string, number>>();
    for (const [id, owner] of owners) {
      if (!owner) continue;
      totals.set(owner, (totals.get(owner) ?? 0) + 1);
      const subject = known.items.get(id);
      if (!subject) continue;
      const counts = per.get(owner) ?? new Map<string, number>();
      counts.set(subject, (counts.get(subject) ?? 0) + 1);
      per.set(owner, counts);
    }
    for (const [owner, counts] of per) {
      const [subject, n] = counted(counts)[0];
      if (totals.get(owner)! >= S.owner_min && n >= S.owner_share * totals.get(owner)!) known.owners.set(owner, subject);
    }
    if (!told.has(db)) told.set(db, new Map());
    told.get(db)!.set(lang, known);
  }
  for (const item of items) item.subject = known.items.get(item.id) ?? known.owners.get(ownerKey(item)) ?? null;
}
