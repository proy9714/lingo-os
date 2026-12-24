// Finding podcasts on the phone (docs/PEERS.md, phase C): Apple's podcast directory searched from the device itself, as
// the computer does (backend/app/services/podcasts.py `search`), with the same countries, the same browse for learners
// and native speakers, and the same test of which shows are made for learners (services/variety.py `classify`). The
// tables come from the computer (generated/podcasts.ts); tests/podcasts.test.ts checks the answers match its own.
//
// Apple's directory lets web pages ask it directly; in the Android app the request goes through the phone's own network
// code anyway. Only the words you search for are sent.
import { DISCOVERY } from "../generated/discovery.ts";
import { PODCAST_DIRECTORY as D } from "../generated/podcasts.ts";

export interface FoundShow {
  title: string;
  author: string | null;
  feed_url: string;
  image: string | null;
  genre: string | null;
  episodes: number | null;
  audience: "learner" | "native";
}

/** Python's str.casefold() for the letters that differ from lowercasing in these languages. */
export function casefold(value: string): string {
  return value.toLowerCase().replace(/ß/g, "ss").replace(/ς/g, "σ");
}

const LETTER = /^\p{L}$/u;
const isAlpha = (char: string | undefined) => char !== undefined && LETTER.test(char);

/** The character before `at` and the one at `at`, whole (a letter outside the basic plane takes two code units). */
function before(text: string, at: number): string | undefined {
  if (at <= 0) return undefined;
  const low = text.charCodeAt(at - 1);
  return low >= 0xdc00 && low <= 0xdfff && at >= 2 ? text.slice(at - 2, at) : text[at - 1];
}
const after = (text: string, at: number) => (at < text.length ? String.fromCodePoint(text.codePointAt(at)!) : undefined);

/** variety._Words: each word matched as the start of a word (scripts with spaces), or anywhere (Japanese, Chinese …);
 * a trailing "$" asks for the whole word. */
export class Words {
  private readonly words: { word: string; starts: boolean; whole: boolean }[];

  constructor(words: string[]) {
    this.words = words.map((raw) => {
      const whole = raw.endsWith("$");
      const word = casefold(raw.replace(/\$+$/, ""));
      const first = word ? String.fromCodePoint(word.codePointAt(0)!) : "";
      const code = first ? first.codePointAt(0)! : 0;
      const starts = (code < 128 && isAlpha(first)) || (code >= 0xc0 && code <= 0x6ff); // Latin, Cyrillic, Arabic …
      return { word, starts, whole };
    });
  }

  search(text: string): boolean {
    return this.words.some((entry) => has(text, entry));
  }

  /** How many of the words are in the text (already casefolded). */
  count(text: string): number {
    let n = 0;
    for (const entry of this.words) if (has(text, entry)) n++;
    return n;
  }
}

function has(text: string, { word, starts, whole }: { word: string; starts: boolean; whole: boolean }): boolean {
  let at = text.indexOf(word);
  while (at !== -1) {
    const end = at + word.length;
    if ((!starts || at === 0 || !isAlpha(before(text, at))) && (!whole || end === text.length || !isAlpha(after(text, end)))) return true;
    at = text.indexOf(word, at + 1);
  }
  return false;
}

export const LEARNER = new Words(D.learner_words);
const ENGLISH = new Set(D.english_words);

/** None of the languages taught is English: a title with two English words in it is aimed at learners. */
export const englishTitle = (title: string) => (casefold(title).match(/[a-z]+/g) ?? []).filter((w) => ENGLISH.has(w)).length >= 2;

/** Who a show is made for, from its title and author (variety.classify, as a podcast episode). */
export function audienceOf(title: string, creator: string | null): "learner" | "native" {
  const words = casefold(`${title} ${creator ?? ""} `);
  return LEARNER.search(words) || englishTitle(title) ? "learner" : "native";
}

// ------------------------------------------------------------------------------------------------ the level a show names

export const LEVELS = ["A1", "A2", "B1", "B2", "C1", "C2"];
const LEVEL_WORDS = Object.entries(D.level_words).map(([word, levels]) => ({ word: new Words([word]), levels }));
const CEFR = /(?<![a-z0-9])([abc][12])(?![a-z0-9])/g;
const JLPT = /(?<![a-z0-9])n([1-5])(?![a-z0-9])/g;
const HSK = /(?<![a-z0-9])hsk ?([1-6])(?![0-9])/g;

function levelsIn(lang: string, words: string): string[] {
  const low = casefold(words);
  let found = [...low.matchAll(CEFR)].map((m) => m[1].toUpperCase());
  if (!found.length && lang === "ja") found = [...low.matchAll(JLPT)].map((m) => D.jlpt[m[1]]);
  if (!found.length && lang === "zh") found = [...low.matchAll(HSK)].map((m) => D.hsk[m[1]]);
  if (!found.length) found = LEVEL_WORDS.flatMap(({ word, levels }) => (word.search(low) ? levels : []));
  const places = found.map((level) => LEVELS.indexOf(level));
  const [from, to] = [Math.min(...places), Math.max(...places)];
  return !places.length || to - from > 2 ? [] : LEVELS.slice(from, to + 1); // "A1 to C1": for everyone, which says nothing
}

/** The level a show made for learners says it's for, as a range: named in the episode's title, the show's, or its
 * description (services/podcasts.py named_level). Empty when none is named: it isn't guessed. */
export function namedLevel(lang: string, title: string, author: string | null, description: string | null, episode = ""): string[] {
  const about = [...(description ?? "")].slice(0, 600).join("");
  const learning = LEARNER.search(casefold(`${title} ${author ?? ""} ${about} `).replace(CEFR, " "));
  if (!learning && !(DISCOVERY.language_words[lang] ?? []).some((w) => title.toLowerCase().includes(w))) return [];
  for (const text of [episode, title, about]) {
    const found = levelsIn(lang, text);
    if (found.length) return found;
  }
  return [];
}

/** How far a named level is from yours, as a difference in coverage; null when either isn't known. */
export function levelOffset(named: string[], yours: string | null): number | null {
  const you = LEVELS.indexOf((yours ?? "").slice(0, 2));
  if (!named.length || you < 0) return null;
  const nearest = Math.max(LEVELS.indexOf(named[0]), Math.min(LEVELS.indexOf(named[named.length - 1]), you));
  return D.level_offsets[Math.max(-2, Math.min(2, you - nearest)) + 2];
}

export const levelLabel = (named: string[]): string | null =>
  !named.length ? null : named.length === 1 ? named[0] : `${named[0]}–${named[named.length - 1]}`;

/** Python's date.toordinal() for a local calendar day: the topics browsed change each day. */
export function dayOrdinal(now: Date): number {
  return Math.floor(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()) / 86_400_000) + 719_163;
}

interface DirectoryShow {
  collectionName?: string;
  trackName?: string;
  artistName?: string;
  feedUrl?: string;
  artworkUrl600?: string;
  artworkUrl100?: string;
  primaryGenreName?: string;
  trackCount?: number;
  releaseDate?: string;
}

/** Ask the directory for one term in one country; nothing (not an error) when it doesn't answer. */
export type Directory = (term: string, country: string, limit: number) => Promise<DirectoryShow[]>;

export const appleDirectory: Directory = async (term, country, limit) => {
  const url = `${D.search_url}?${new URLSearchParams({ media: "podcast", term, country, limit: String(limit) })}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (response.status !== 200) return [];
    const data = (await response.json()) as { results?: DirectoryShow[] };
    return Array.isArray(data.results) ? data.results : [];
  } catch {
    return []; // one country or topic not answering leaves the others
  } finally {
    clearTimeout(timer);
  }
};

/** Shows that still publish first; the directory says when each last did. */
function living(shows: DirectoryShow[]): DirectoryShow[] {
  const stopped = (r: DirectoryShow) => (Date.parse(r.releaseDate ?? "") < Date.now() - D.stopped_days * 86_400_000 ? 1 : 0);
  const once = new Map<string | undefined, DirectoryShow>();
  for (const show of shows) if (!once.has(show.feedUrl)) once.set(show.feedUrl, show); // one that several countries list takes one turn
  return [...once.values()].sort((a, b) => stopped(a) - stopped(b));
}

export function roundRobin<T>(lists: T[][]): T[] {
  const out: T[] = [];
  const longest = Math.max(0, ...lists.map((l) => l.length));
  for (let n = 0; n < longest; n++) for (const list of lists) if (n < list.length) out.push(list[n]);
  return out;
}

const SEARCH_CACHE_MS = 600_000;
const BROWSE_CACHE_MS = 6 * 3600_000;
const found = new Map<string, { at: number; shows: FoundShow[] }>();

/**
 * Shows matching `query`, from the language's countries at once. With no query: podcasts for learners and, in turn
 * with them, podcasts made for native speakers on a few topics a day (in plain rotation: the phone has no taste model
 * yet, so it doesn't lean toward the kinds you finish as the computer does).
 */
export async function searchPodcasts(
  lang: string,
  query: string | null,
  opts: { limit?: number; day?: number; directory?: Directory } = {},
): Promise<FoundShow[]> {
  const limit = opts.limit ?? 20;
  const directory = opts.directory ?? appleDirectory;
  const typed = (query ?? "").trim();
  const countries = D.countries[lang] ?? ["us"];
  const asks: [string, string, string | null][] = [];
  if (typed) {
    for (const country of countries) asks.push([typed, country, null]);
  } else {
    const natives = D.native_queries[lang] ?? [];
    const day = opts.day ?? dayOrdinal(new Date());
    const count = Math.min(D.native_per_day, natives.length);
    const topics = Array.from({ length: count }, (_, n) => natives[(day + n) % natives.length]);
    for (const country of countries) asks.push([D.learner_queries[lang] ?? "podcast", country, "learner"]);
    for (const ask of D.learner_asks[lang] ?? []) asks.push([ask, "us", "learner"]); // most say what they teach in English
    for (const topic of topics) asks.push([topic, countries[0], topic]);
  }
  const key = `${lang}|${casefold(typed)}`;
  const cached = found.get(key);
  if (cached && !opts.directory && Date.now() - cached.at < (typed ? SEARCH_CACHE_MS : BROWSE_CACHE_MS)) return cached.shows.slice(0, limit);

  const answers = await Promise.all(asks.map(([term, country]) => directory(term, country, typed ? limit : Math.max(limit, D.browse_limit))));
  // one list per topic; shows for learners and for native speakers then take turns, so neither fills the screen
  const lists = new Map<string | null, DirectoryShow[]>();
  if (typed) lists.set(null, answers.flat());
  else {
    const words = new RegExp(D.word_lists, "i"); // lists of words to sleep to aren't listening
    const learners = answers.filter((_, n) => asks[n][2] === "learner").map((shows) => shows.filter((r) => !words.test(r.collectionName ?? "")));
    lists.set("learner", living(roundRobin(learners)));
    asks.forEach(([, , topic], n) => topic !== "learner" && lists.set(topic, living(answers[n])));
  }
  const native = roundRobin([...lists].filter(([topic]) => topic !== "learner" && topic !== null).map(([, shows]) => shows));
  const first: [DirectoryShow, "learner" | null][] = typed
    ? (lists.get(null) ?? []).map((r) => [r, null])
    : (lists.get("learner") ?? []).map((r) => [r, "learner"]);
  const ordered = roundRobin<[DirectoryShow, "learner" | "native" | null]>([first, native.map((r) => [r, "native"])]);

  const shows = new Map<string, FoundShow>();
  for (const [r, kind] of ordered) {
    const feed = r.feedUrl;
    if (!feed || shows.has(feed)) continue;
    const title = r.collectionName || r.trackName || "Podcast";
    shows.set(feed, {
      title,
      author: r.artistName ?? null,
      feed_url: feed,
      image: r.artworkUrl600 || r.artworkUrl100 || null,
      genre: r.primaryGenreName ?? null,
      episodes: r.trackCount ?? null,
      audience: kind ?? audienceOf(title, r.artistName ?? null),
    });
  }
  const out = [...shows.values()];
  if (!opts.directory && out.length) found.set(key, { at: Date.now(), shows: out });
  return out.slice(0, limit);
}
