// Packs from the computer for the phone's light engine (docs/SYNC.md, phase 4; backend/app/sync/phone_packs.py):
// the frequency list and the computer's latest suggestions. They're kept in the phone's
// database in a table of their own (phone_packs), which isn't synced: each device has its own.
import { ARABIC_MARKS, GUESSES } from "../generated/frequency.ts";
import type { LocalDb } from "./db.ts";

export const PACK_NAMES = ["ranks", "suggestions"] as const;
export type PackName = (typeof PACK_NAMES)[number];

export function preparePacks(db: LocalDb): void {
  db.exec("CREATE TABLE IF NOT EXISTS phone_packs (name TEXT PRIMARY KEY, version TEXT NOT NULL, body TEXT NOT NULL)");
  // the Level Lab's word pool, from when the phone ran the test itself: the test is the computer's alone now
  db.run("DELETE FROM phone_packs WHERE name LIKE 'level.%'");
}

const parsed = new WeakMap<LocalDb, Map<string, { version: string; value: unknown }>>();

/** A pack's body (parsed once per version), or null if the phone doesn't have it. */
export function pack<T>(db: LocalDb, name: PackName, lang: string): T | null {
  const key = `${name}.${lang}`;
  // asked for once per word of a text: only the version is read each time, not the body (half a megabyte)
  const version = db.value<string>("SELECT version FROM phone_packs WHERE name = ?", [key]);
  if (version === null) return null;
  let cache = parsed.get(db);
  if (!cache) parsed.set(db, (cache = new Map()));
  const known = cache.get(key);
  if (known && known.version === version) return known.value as T;
  const value = JSON.parse(String(db.value("SELECT body FROM phone_packs WHERE name = ?", [key]))) as T;
  cache.set(key, { version, value });
  return value;
}

export function packVersions(db: LocalDb, lang: string): Record<string, string> {
  return Object.fromEntries(
    db.rows("SELECT name, version FROM phone_packs WHERE name LIKE ?", [`%.${lang}`]).map(([name, version]) => [String(name).split(".")[0], String(version)]),
  );
}

/** Keep a pack the computer sent (`null` body: it has none for this language now). */
export function storePack(db: LocalDb, name: PackName, lang: string, version: string | null, body: unknown): void {
  const key = `${name}.${lang}`;
  if (version === null || body === null) db.run("DELETE FROM phone_packs WHERE name = ?", [key]);
  else db.run("INSERT OR REPLACE INTO phone_packs (name, version, body) VALUES (?, ?, ?)", [key, version, JSON.stringify(body)]);
  if (name === "suggestions" && body) applyScores(db, body as Suggestions);
}

export interface Suggestions {
  columns: string[];
  scores: unknown[][];
  shelves: Record<string, string[]>;
  up_next: string[];
  items: Record<string, Record<string, unknown>>;
  word_columns?: string[];
  words?: unknown[][];
}

/** What the computer knows of the words of an item it analysed (backend/app/sync/phone_packs.py WORD_COLUMNS). */
export interface ItemWords {
  speech_wpm: number | null;
  subject: string | null;
  learn: number | null;
  need: number;
  faded: number;
  learning_words: number;
  topic: number;
  because: string | null;
  copy: number;
}

interface WordsRead { version: string; words: Map<string, ItemWords>; subjects: Map<string, string> }
const readWords = new WeakMap<Suggestions, WordsRead>();
const NO_WORDS: WordsRead = { version: "", words: new Map(), subjects: new Map() };

/** The computer's readings of its items' words, by global id (none when the phone is used alone). */
export function wordSubjects(db: LocalDb, lang: string): WordsRead {
  const body = pack<Suggestions>(db, "suggestions", lang);
  if (!body) return NO_WORDS;
  let found = readWords.get(body);
  if (!found) {
    found = { version: String(db.value("SELECT version FROM phone_packs WHERE name = ?", [`suggestions.${lang}`])), words: new Map(), subjects: new Map() };
    const columns = body.word_columns ?? [];
    for (const row of body.words ?? []) {
      const words = Object.fromEntries(columns.map((c, i) => [c, row[i]])) as unknown as ItemWords;
      found.words.set(String(row[0]), words);
      if (words.subject) found.subjects.set(String(row[0]), words.subject);
    }
    readWords.set(body, found);
  }
  return found;
}

/** The computer's level scores again, after the phone worked its own out anew. */
export function reapplyScores(db: LocalDb, lang: string): void {
  const body = pack<Suggestions>(db, "suggestions", lang);
  if (body) applyScores(db, body);
}

/** Every item's level score as the computer worked it out, so the library shows each item's level as it does there. */
function applyScores(db: LocalDb, body: Suggestions): void {
  const at = Object.fromEntries(body.columns.map((c, i) => [c, i]));
  db.tx(() => {
    for (const row of body.scores) {
      const id = db.value<number>("SELECT id FROM content_items WHERE gid = ?", [row[at.gid] as string]);
      if (id === null) continue;
      db.run(
        "INSERT INTO content_scores (content_item_id, profile_version, coverage, expected_unknown, unknown_density, i1_score, band, estimated) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(content_item_id) DO UPDATE SET profile_version = excluded.profile_version, " +
          "coverage = excluded.coverage, expected_unknown = excluded.expected_unknown, unknown_density = excluded.unknown_density, " +
          "i1_score = excluded.i1_score, band = excluded.band, estimated = excluded.estimated " +
          "WHERE excluded.estimated = 0 OR content_scores.estimated = 1", // what the phone measured stands before a guess
        [id, row[at.profile_version], row[at.coverage], row[at.expected_unknown], row[at.unknown_density], row[at.i1_score], row[at.band], row[at.estimated]],
      );
    }
  });
}

/** A word's frequency rank (1 = commonest) from the frequency list, or null if it isn't in it (or there's no list).
 * The lists write German ß as ss, and Korean verbs by their stem alone (먹 for 먹다), as
 * backend/app/languages/frequency.py reads them. */
export function rankOf(db: LocalDb, lang: string, ...forms: string[]): number | null {
  const words = pack<{ words: string[] }>(db, "ranks", lang);
  if (!words) return null;
  const ranks = rankMap(words.words);
  const found = forms.filter(Boolean).map((f) => {
    const key = keyOf(f);
    return ranks.get(key) ?? (lang === "ko" && key.length > 1 && key.endsWith("다") ? ranks.get(key.slice(0, -1)) : undefined);
  }).filter((r): r is number => r !== undefined);
  return found.length ? Math.min(...found) : null;
}

const MARKS = new RegExp(ARABIC_MARKS, "g");
/** A word as the lists write it (frequency.py key). */
const keyOf = (word: string) => word.toLowerCase().replaceAll("ß", "ss").normalize("NFC").replace(MARKS, "");

/** How common a word is that isn't in the list itself, from the word it's most likely a form of (frequency.py). */
export function guessedRank(db: LocalDb, lang: string, lemma: string): number | null {
  const words = pack<{ words: string[] }>(db, "ranks", lang);
  if (!words || !GUESSES[lang]) return null;
  const ranks = rankMap(words.words);
  const word = keyOf(lemma);
  const least = lang === "ko" ? 1 : lang === "ar" ? 2 : 3;
  const found = GUESSES[lang].flatMap(([start, end, swaps]) => {
    const stem = word.slice(start.length, word.length - end.length);
    if (!word.startsWith(start) || !word.endsWith(end) || stem.length < (start ? 3 : least)) return [];
    return swaps.flatMap((swap) => ranks.get(stem + swap) ?? []);
  });
  return found.length ? Math.min(...found) : null;
}

const rankMaps = new WeakMap<string[], Map<string, number>>();
function rankMap(words: string[]): Map<string, number> {
  let map = rankMaps.get(words);
  if (!map) {
    map = new Map();
    words.forEach((word, i) => map!.set(word, i + 1));
    rankMaps.set(words, map);
  }
  return map;
}

/** Rank of the lemma itself; other forms only when the lemma is not in the frequency list (services/annotate.py). */
export const bestRank = (db: LocalDb, lang: string, lemma: string, forms: string[]) =>
  rankOf(db, lang, lemma) ?? rankOf(db, lang, ...forms) ?? guessedRank(db, lang, lemma);
