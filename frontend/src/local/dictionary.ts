// The phone's own dictionaries (docs/PEERS.md, phase A): the same Yomitan zips the computer downloads, compacted the
// same way (backend/app/dictionary/structured.py) into the same tables (backend/app/db/migrations/dict), and looked up
// the same way (backend/app/dictionary/lookup.py). A port, line for line: tests/dictionary.test.ts checks it against
// the computer's own answers (tests/fixtures/dictionary-cases.json, written by `lingo phone export`).
//
// Nothing here touches the browser: the language store's worker (langstore.worker.ts) runs it on the device's disk,
// and the tests run it under Node.
import { LANGUAGE_CATALOG } from "../generated/languages.ts";
import type { LocalDb } from "./db.ts";
import type { ZipEntry } from "./zip.ts";

// ------------------------------------------------------------------------------------------------ compacting

type Node = Record<string, unknown>;

const GLOSS_CONTAINERS = new Set(["glossary", "glosses"]);
const SKIP_MARKERS = ["example", "attribution", "preamble", "details", "summary", "xref", "antonym", "backlink", "forms"];
const POS_MARKERS = new Set(["part-of-speech-info"]);
const NOTE_MARKERS = new Set(["Grammar-content"]);
const NOISE_TAGS = new Set(["★", "priority", "form", "non-lemma"]);
const UNSHOWN_TAG_CATEGORIES = new Set(["partOfSpeech", "transitivity"]);
const BLOCKS = new Set(["div", "li", "p", "br"]);
const MAX_GLOSSES = 12;
const MAX_GLOSS_CHARS = 300;

// Python's whitespace (its \s and str.strip()): a few more control characters than JavaScript's, and not U+FEFF
const WS = "\\t\\n\\v\\f\\r \\x1c-\\x1f\\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
const SPACES = new RegExp(`[${WS}]+`, "g");
const EDGES = new RegExp(`^[${WS}]+|[${WS}]+$`, "g");
const SPLIT = new RegExp(`[${WS}]+`);

const isNode = (value: unknown): value is Node => typeof value === "object" && value !== null && !Array.isArray(value);
/** Python's str() of a JSON value */
const pyStr = (value: unknown): string => (value === null ? "None" : value === true ? "True" : value === false ? "False" : String(value));
const truthy = (value: unknown): boolean =>
  Array.isArray(value) ? value.length > 0 : isNode(value) ? Object.keys(value).length > 0 : Boolean(value);
const strip = (text: string): string => text.replace(EDGES, "");
const unique = <T>(items: T[]): T[] => [...new Set(items)];

/** The first `n` characters, counted as Python does (an emoji or a rare kanji is one) */
function head(text: string, n: number): string {
  if (text.length <= n) return text;
  const chars = Array.from(text);
  return chars.length <= n ? text : chars.slice(0, n).join("");
}

function marker(node: Node): string {
  const data = node.data;
  return isNode(data) && "content" in data ? pyStr(data.content) : "";
}

/** All visible text under a node, skipping examples and attribution, dropping ruby readings. */
function text(node: unknown, skip = true): string {
  if (typeof node === "string") return node;
  if (Array.isArray(node)) return node.map((child) => text(child, skip)).join("");
  if (!isNode(node)) return "";
  if (node.tag === "rt" || node.tag === "rp") return "";
  const m = marker(node);
  if (skip && SKIP_MARKERS.some((s) => m.includes(s))) return "";
  if (m === "tags") return tags(node);
  const out = text(node.content, skip);
  return typeof node.tag === "string" && BLOCKS.has(node.tag) ? ` ${out} ` : out;
}

/** A sense's labels (Wiktionary's "comp", "obs"...) as " (computing, obsolete) ", by their full names. */
function tags(node: Node): string {
  const content = node.content;
  const labels: string[] = [];
  for (const child of Array.isArray(content) ? content : [content]) {
    if (!isNode(child)) continue;
    const data = child.data;
    if (isNode(data) && typeof data.category === "string" && UNSHOWN_TAG_CATEGORIES.has(data.category)) continue;
    const label = clean(truthy(child.title) ? pyStr(child.title) : text(child, false));
    if (label) labels.push(label);
  }
  return labels.length ? ` (${unique(labels).join(", ")}) ` : " ";
}

function clean(raw: string): string {
  return head(strip(raw.replace(SPACES, " ")), MAX_GLOSS_CHARS);
}

interface Found {
  g: string[];
  p: string[];
  n: string[];
}

function walk(node: unknown, out: Found): void {
  if (Array.isArray(node)) {
    for (const child of node) walk(child, out);
    return;
  }
  if (!isNode(node)) return;
  const m = marker(node);
  if (POS_MARKERS.has(m)) {
    out.p.push(clean(text(node, false)));
    return;
  }
  if (NOTE_MARKERS.has(m)) {
    out.n.push(clean(text(node, false)));
    return;
  }
  if (GLOSS_CONTAINERS.has(m)) {
    const content = node.content;
    for (const item of Array.isArray(content) ? content : [content]) {
      const gloss = clean(text(item));
      if (gloss) out.g.push(gloss);
    }
    return;
  }
  if (SKIP_MARKERS.some((s) => m.includes(s)) && !NOTE_MARKERS.has(m)) {
    // still look inside <details> for the grammar note
    if (m.includes("details") || m.includes("preamble")) walk(node.content, out);
    return;
  }
  walk(node.content, out);
}

/** What's kept of an entry: its glosses, parts of speech, a grammar note, and the words it's a form of. */
export interface Compact {
  g: string[];
  p?: string[];
  n?: string;
  f?: { lemma: string; rules: string[] }[];
}

/** A Yomitan entry's glossary (strings, structured content, deinflection arrays) as the little the app shows. */
export function compact(definitionTags: string, glossary: unknown[]): Compact {
  const out: Found = { g: [], p: [], n: [] };
  const forms: { lemma: string; rules: string[] }[] = [];
  for (const item of glossary) {
    if (typeof item === "string") {
      if (strip(item)) out.g.push(clean(item));
    } else if (Array.isArray(item) && item.length === 2 && typeof item[0] === "string") {
      const rules = truthy(item[1]) && typeof item[1] !== "number" ? Array.from(item[1] as Iterable<unknown>, pyStr) : [];
      forms.push({ lemma: item[0], rules: rules.slice(0, 4) });
    } else if (isNode(item)) {
      if (item.type === "text") {
        out.g.push(clean("text" in item ? pyStr(item.text) : ""));
      } else if (item.type === "structured-content") {
        const before = out.g.length;
        walk(item.content, out);
        if (out.g.length === before) {
          // no explicit gloss list: use the visible text
          const visible = clean(text(item.content));
          if (visible) out.g.push(visible);
        }
      }
    }
  }
  const pos = unique([...out.p, ...definitionTags.split(SPLIT)]).filter((p) => p && !NOISE_TAGS.has(p));
  const result: Compact = { g: unique(out.g.filter(Boolean)).slice(0, MAX_GLOSSES) };
  if (pos.length) result.p = pos.slice(0, 6);
  if (out.n.length) result.n = out.n[0];
  if (forms.length) result.f = forms;
  return result;
}

// ------------------------------------------------------------------------------------------------ importing

const TERM_BANK = /^term_bank_\d+\.json$/;
const INSERT =
  "INSERT INTO dict_terms (dictionary_id, term, reading, definition_tags, rules, score, glossary_json, sequence, term_tags) " +
  "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)";

export class NotAYomitanDictionary extends Error {}

/** 'Jitendex.org [2026-11-23]' → 'Jitendex.org', so a new release replaces the old one. */
export function dictionaryName(title: string): string {
  return title.replace(/\s*\[[^\]]*\]\s*$/, "").trim() || title;
}

export interface ImportResult {
  dictionary: string;
  language: string;
  entries: number;
  inflected_forms: number;
  skipped: number;
}

const decoder = new TextDecoder();
const json = async (entry: ZipEntry): Promise<unknown> => JSON.parse(decoder.decode(await entry.read()));

/**
 * Import a Yomitan dictionary zip's files (zip.ts `entries`), one term bank at a time, in one transaction: cut off
 * halfway (the app closed), nothing of it is kept. Re-importing a dictionary with the same title replaces the old copy.
 */
export async function importDictionary(
  db: LocalDb,
  files: ZipEntry[],
  options: { source: string; language?: string; priority?: number; progress?: (done: number, total: number) => void },
): Promise<ImportResult> {
  const indexFile = files.find((f) => f.name === "index.json");
  if (!indexFile) throw new NotAYomitanDictionary(`${options.source} has no index.json`);
  const index = (await json(indexFile)) as Record<string, unknown>;
  const format = "format" in index ? index.format : index.version;
  if (format !== 1 && format !== 2 && format !== 3) {
    throw new NotAYomitanDictionary(`${options.source}: unsupported Yomitan format ${pyStr(index.format ?? null)}`);
  }
  const lang = options.language || (typeof index.sourceLanguage === "string" ? index.sourceLanguage : "");
  if (!lang) throw new NotAYomitanDictionary(`${options.source}: no sourceLanguage in index.json; pass the language explicitly`);
  const name = dictionaryName(String(index.title || options.source.replace(/\.[^.]*$/, "")));
  const banks = files
    .filter((f) => TERM_BANK.test(f.name))
    .sort((a, b) => Number(a.name.replace(/\D/g, "")) - Number(b.name.replace(/\D/g, "")));

  let total = 0;
  let forms = 0;
  let skipped = 0;
  db.exec("BEGIN IMMEDIATE");
  try {
    db.run("DELETE FROM dictionaries WHERE language_code = ? AND name = ?", [lang, name]);
    const id = db.run(
      "INSERT INTO dictionaries (language_code, name, kind, format, revision, attribution, source_path, priority) " +
        "VALUES (?, ?, 'term', 'yomitan', ?, ?, ?, ?)",
      [lang, name, "revision" in index ? pyStr(index.revision) : "", String(index.attribution || index.url || ""), options.source, options.priority ?? 100],
    ).lastId;
    for (const [n, bank] of banks.entries()) {
      const rows = (await json(bank)) as unknown[][];
      const batch: unknown[][] = [];
      for (const row of rows) {
        const [term, reading, defTags, rules, score, glossary] = row;
        const data = compact(String(defTags || ""), Array.isArray(glossary) ? glossary : [glossary]);
        if (!data.g.length && !data.f) {
          skipped++;
          continue;
        }
        if (data.f && !data.g.length) forms++;
        batch.push([
          id, term, reading || "", String(defTags || ""), String(rules || ""), Math.trunc(Number(score) || 0), JSON.stringify(data),
          Number.isInteger(row[6]) ? row[6] : null, typeof row[7] === "string" ? row[7] : null,
        ]);
      }
      db.insertMany(INSERT, batch);
      total += batch.length;
      options.progress?.(n + 1, banks.length);
    }
    db.run("UPDATE dictionaries SET entry_count = ? WHERE id = ?", [total, id]);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return { dictionary: name, language: lang, entries: total, inflected_forms: forms, skipped };
}

export interface InstalledDictionary {
  id: number;
  language: string;
  name: string;
  revision: string;
  entries: number;
  file: string;
  imported_at: string;
}

export function listDictionaries(db: LocalDb): InstalledDictionary[] {
  return db.all<InstalledDictionary>(
    "SELECT id, language_code AS language, name, revision, entry_count AS entries, source_path AS file, imported_at " +
      "FROM dictionaries ORDER BY language_code, priority, name",
  );
}

export function hasDictionaries(db: LocalDb, lang: string): boolean {
  return db.value("SELECT 1 FROM dictionaries WHERE language_code = ? AND enabled = 1", [lang]) !== null;
}

/** Remove a language's dictionaries (their entries go with them). */
export function removeDictionaries(db: LocalDb, lang: string): number {
  return db.run("DELETE FROM dictionaries WHERE language_code = ?", [lang]).changes;
}

// ------------------------------------------------------------------------------------------------ looking up

export interface DictEntry {
  dictionary: string;
  term: string;
  reading: string;
  pos: string[];
  glosses: string[];
  note: string | null;
  via_inflection: boolean;
}

export interface Inflection {
  form: string;
  lemma: string;
  rules: string[];
}

export interface LookupResult {
  entries: DictEntry[];
  inflections: Inflection[];
  missing_dictionary?: boolean;
  compound?: { part: string; gloss: string | null; term: string }[];
}

// Leading usage labels in Wiktionary glosses ('vt to make use of', 'lit to call on').
const LABEL_PREFIX = /^(?:(?:v[itr]+|vrvt|lit|fig|rare|obs|dated|archaic|colloq|informal|formal|slang)\b\.?\s+)+/i;

export function displayGloss(gloss: string, limit = 0): string {
  let out = strip(gloss.replace(LABEL_PREFIX, ""));
  if (limit && out.length > limit) {
    const cut = Math.max(out.lastIndexOf(";", limit - 1), out.lastIndexOf(",", limit - 1));
    const atPunctuation = cut > Math.floor(limit / 3);
    out = out.slice(0, atPunctuation ? cut : limit).replace(/[ ,;]+$/, "") + (atPunctuation ? "" : "…");
  }
  return out;
}

const CASED = new Map(LANGUAGE_CATALOG.map((s) => [s.code, s.cased]));

/** The first character upper case, as Python's s[:1].upper() + s[1:] */
function upperFirst(word: string): string {
  const first = word.codePointAt(0);
  if (first === undefined) return word;
  const char = String.fromCodePoint(first);
  return char.toUpperCase() + word.slice(char.length);
}

const isUpper = (char: string): boolean => char !== char.toLowerCase() && char === char.toUpperCase();

function variants(lang: string, forms: string[]): string[] {
  const out: string[] = [];
  for (const form of forms) {
    if (!form) continue;
    out.push(form);
    if (CASED.get(lang)) out.push(form.toLowerCase(), upperFirst(form)); // German nouns are capitalised, sentence starts are too
  }
  return unique(out);
}

interface TermRow {
  name: string;
  priority: number;
  term: string;
  reading: string;
  score: number;
  glossary_json: string;
}

function rows(db: LocalDb, lang: string, terms: string[]): TermRow[] {
  if (!terms.length) return [];
  return db.all<TermRow>(
    "SELECT d.name, d.priority, t.term, t.reading, t.score, t.glossary_json " +
      "FROM dict_terms t JOIN dictionaries d ON d.id = t.dictionary_id " +
      `WHERE d.language_code = ? AND d.enabled = 1 AND t.term IN (${terms.map(() => "?").join(", ")}) ` +
      "ORDER BY d.priority, t.score DESC, t.id LIMIT 60",
    [lang, ...terms],
  );
}

function entry(row: TermRow, data: Compact, via = false): DictEntry {
  return {
    dictionary: row.name, term: row.term, reading: row.reading, pos: data.p ?? [], glosses: data.g.map((g) => displayGloss(g)),
    note: data.n ?? null, via_inflection: via,
  };
}

function lookupTerms(db: LocalDb, lang: string, terms: string[], reading: string, limit: number): LookupResult {
  const entries: DictEntry[] = [];
  const inflections: Inflection[] = [];
  const follow: string[] = [];
  for (const row of rows(db, lang, terms)) {
    const data = JSON.parse(row.glossary_json) as Compact;
    if (data.g?.length) entries.push(entry(row, data));
    for (const form of data.f ?? []) {
      inflections.push({ form: row.term, lemma: form.lemma, rules: form.rules ?? [] });
      follow.push(form.lemma);
    }
  }
  const known = new Set(entries.map((e) => e.term));
  for (const row of rows(db, lang, unique(follow).filter((lemma) => !known.has(lemma)))) {
    const data = JSON.parse(row.glossary_json) as Compact;
    if (data.g?.length) entries.push(entry(row, data, true));
  }
  // Japanese: entries whose reading matches the token's reading come first.
  if (reading) entries.sort((a, b) => Number(!(a.reading === reading || a.reading === "")) - Number(!(b.reading === reading || b.reading === "")));
  // One entry per (term, reading, first gloss) to avoid duplicates across dictionaries.
  const once = new Map<string, DictEntry>();
  for (const e of entries) {
    const key = JSON.stringify([e.term, e.reading, e.glosses[0]]);
    if (!once.has(key)) once.set(key, e);
  }
  const seen = new Map<string, Inflection>();
  for (const i of inflections) seen.set(JSON.stringify([i.form, i.lemma]), i);
  return { entries: [...once.values()].slice(0, limit), inflections: [...seen.values()].slice(0, 4) };
}

/** Entries for the lemma (forms[0]); if it has none, for the other forms. Inflected forms are followed one hop. */
export function lookup(db: LocalDb, lang: string, forms: string[], reading = "", limit = 8): LookupResult {
  const lemma = forms[0] ?? "";
  const others = forms.slice(1).filter((f) => f && f !== lemma);
  const primary = lookupTerms(db, lang, variants(lang, [lemma]), reading, limit);
  if (!primary.entries.length && others.length) return lookupTerms(db, lang, variants(lang, forms), reading, limit);
  if (!primary.entries.some((e) => !e.via_inflection)) return primary; // the 'lemma' was itself an inflected form
  // The lemma has entries: describe only how the clicked form relates to it ('muss' → 'müssen').
  const clicked = others.length ? lookupTerms(db, lang, variants(lang, others), reading, limit) : { inflections: [] };
  primary.inflections = clicked.inflections.filter((i) => i.lemma.toLowerCase() === lemma.toLowerCase()).slice(0, 2);
  return primary;
}

/** A lookup as the computer's /api/nlp/lookup gives its dictionary part: no dictionary yet, or a German compound's parts. */
export function lookupWord(db: LocalDb, lang: string, forms: string[], reading = ""): LookupResult {
  const result = lookup(db, lang, forms, reading);
  if (!result.entries.length && !result.inflections.length && !hasDictionaries(db, lang)) result.missing_dictionary = true;
  if (!result.entries.length && lang === "de") {
    for (const form of forms) {
      const parts = compoundParts(db, lang, form);
      if (parts.length) {
        result.compound = parts;
        break;
      }
    }
  }
  return result;
}

// ------------------------------------------------------------------------------------------------ German compounds

const LINKS = ["", "s", "es", "n", "en", "er", "e"]; // Fugenelemente: Weihnacht-s-markt, Hund-e-hütte, Kind-er-garten
const MIN_PART = 3;

/** Python's s[:1].upper() + s[1:].lower() */
function capitalized(word: string): string {
  const first = word.codePointAt(0);
  if (first === undefined) return word;
  const char = String.fromCodePoint(first);
  return char.toUpperCase() + word.slice(char.length).toLowerCase();
}

/** Which of these spellings the dictionary knows: lower-case form → [form as listed, has its own meanings]. */
function headwords(db: LocalDb, lang: string, terms: string[]): Map<string, [string, boolean]> {
  const found = new Map<string, [string, boolean]>();
  for (const row of rows(db, lang, unique(terms))) {
    const data = JSON.parse(row.glossary_json) as Compact;
    if (!(data.g?.length || data.f?.length)) continue;
    const key = row.term.toLowerCase();
    const glossed = Boolean(data.g?.length);
    const old = found.get(key);
    // a capitalised listing wins (German nouns: Weg 'path' over weg 'away')
    if (old === undefined || (glossed && !old[1]) || (glossed === old[1] && isUpper(row.term.slice(0, 1)) && !isUpper(old[0].slice(0, 1)))) {
      found.set(key, [row.term, glossed]);
    }
  }
  return found;
}

/** 'Weihnachtsmarktbesucher' → ['Weihnachtsmarkt', 'Besucher'], or null if it isn't a compound we can read. */
export function splitCompound(db: LocalDb, lang: string, word: string, depth = 2): string[] | null {
  if (lang !== "de" || word.length < 2 * MIN_PART || depth === 0) return null;
  const cuts: number[] = [];
  for (let cut = word.length - MIN_PART; cut > MIN_PART - 1; cut--) cuts.push(cut);
  const heads: string[] = [];
  const tails: string[] = [];
  const basesOf = (head: string): string[] =>
    LINKS.filter((link) => !link || head.toLowerCase().endsWith(link)).map((link) => (link ? head.slice(0, head.length - link.length) : head));
  for (const cut of cuts) {
    const head = word.slice(0, cut);
    const tail = word.slice(cut);
    for (const base of basesOf(head)) if (base.length >= MIN_PART) heads.push(base, capitalized(base), base.toLowerCase());
    tails.push(capitalized(tail), tail.toLowerCase());
  }
  const known = headwords(db, lang, [...heads, ...tails]);
  for (const cut of cuts) {
    const head = word.slice(0, cut);
    const tail = word.slice(cut);
    const bases = basesOf(head).map((b) => b.toLowerCase()).filter((b) => b.length >= MIN_PART && known.has(b));
    if (!bases.length) continue;
    // a word with its own meanings (Hund) beats an inflected form (Hunde)
    const first = (bases.map((b) => known.get(b)!).find((k) => k[1]) ?? known.get(bases[0])!)[0];
    const whole = known.get(tail.toLowerCase());
    if (whole) return [first, whole[0]];
    const rest = splitCompound(db, lang, upperFirst(tail), depth - 1);
    if (rest) return [first, ...rest];
  }
  return null;
}

/** Each part of a compound with its first meaning, for the lookup panel. */
export function compoundParts(db: LocalDb, lang: string, word: string): { part: string; gloss: string | null; term: string }[] {
  const parts = splitCompound(db, lang, word);
  if (!parts) return [];
  return parts.map((part) => {
    const found = lookup(db, lang, [part], "", 1).entries[0];
    return { part, gloss: found ? found.glosses[0] : null, term: found ? found.term : part };
  });
}
