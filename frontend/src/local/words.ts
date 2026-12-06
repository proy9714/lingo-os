// Splitting text into words on the phone (docs/SYNC.md, phase 5), for texts the phone adds itself: the browser's own
// word splitter (Intl.Segmenter, which knows Japanese and Chinese words too) instead of the computer's language
// tools. The phone has no lemmatiser, so a word's lemma is its form as written (lower-cased, except German nouns):
// "Häuser" and "Haus" are two words here. When the computer next analyses the text it finds the real lemmas.
//
// The annotation has the shape of the computer's (services/annotate.py), so the reader shows it the same way.
import { LANGUAGE_CATALOG } from "../generated/languages.ts";
import type { LocalDb } from "./db.ts";
import { DEFAULT_K, getProfile, knowledgeP, WATCHES } from "./engine.ts";
import { rankOf } from "./packs.ts";
import { pyRound } from "./router.ts";

export interface Token {
  start: number;
  end: number;
  is_word: boolean;
  lemma: string;
  display: string;
  reading: string;
  pos: string;
  learnable: boolean;
  forms: string[];
}

const LETTER = /\p{L}/u;
const DIGIT = /\p{N}/u;
const spec = (lang: string) => LANGUAGE_CATALOG.find((l) => l.code === lang);
const locale = (lang: string) => spec(lang)?.variants[0]?.locale ?? lang;

/** The words and sentences of a text, with offsets into it. */
export function analyze(lang: string, text: string): { tokens: Token[]; sentences: { start: number; end: number }[] } {
  const words = new Intl.Segmenter(locale(lang), { granularity: "word" });
  const sentenceSplitter = new Intl.Segmenter(locale(lang), { granularity: "sentence" });
  const sentences = [...sentenceSplitter.segment(text)].map((s) => ({ start: s.index, end: s.index + s.segment.trimEnd().length }));
  const starts = new Set(sentences.map((s) => s.start + (text.slice(s.start).length - text.slice(s.start).trimStart().length)));
  const cased = spec(lang)?.cased ?? true;
  const tokens: Token[] = [];
  for (const piece of words.segment(text)) {
    const surface = piece.segment;
    if (!surface.trim()) continue;
    const isWord = Boolean(piece.isWordLike) && LETTER.test(surface);
    const number = DIGIT.test(surface) && !LETTER.test(surface);
    let lemma = surface;
    if (isWord && cased) {
      // German nouns keep their capital (Haus); a capital at the start of a sentence isn't a noun's
      const keep = lang === "de" && surface[0] !== surface[0].toLowerCase() && !starts.has(piece.index);
      lemma = keep ? surface : surface.toLowerCase();
    }
    tokens.push({
      start: piece.index,
      end: piece.index + surface.length,
      is_word: isWord,
      lemma: isWord ? lemma : surface,
      display: isWord ? lemma : surface,
      reading: "",
      pos: number ? "NUM" : isWord ? "" : "PUNCT",
      learnable: isWord,
      forms: isWord && lemma !== surface ? [surface] : [],
    });
  }
  return { tokens, sentences };
}

/** Your statuses for these words: by lemma, and for a capitalised one its lower-case form too (and back). */
function states(db: LocalDb, lang: string, lemmas: string[]) {
  const out = new Map<string, { status: string; p_known: number | null }>();
  const all = [...new Set(lemmas.flatMap((l) => [l, l.toLowerCase(), l[0].toUpperCase() + l.slice(1)]))];
  for (let i = 0; i < all.length; i += 500) {
    const chunk = all.slice(i, i + 500);
    for (const row of db.all<{ lemma: string; status: string; p_known: number | null }>(
      `SELECT l.lemma, w.status, w.p_known FROM lexemes l JOIN user_words w ON w.lexeme_id = l.id WHERE l.language_code = ? AND l.lemma IN (${chunk.map(() => "?").join(", ")})`,
      [lang, ...chunk],
    )) {
      out.set(row.lemma, row);
    }
  }
  return (lemma: string) => out.get(lemma) ?? out.get(lemma.toLowerCase()) ?? out.get(lemma[0].toUpperCase() + lemma.slice(1));
}

/** How many times each word was heard in what you watched or read (engine/evidence.py heard_for). */
function heardFor(db: LocalDb, lang: string, lemmas: string[]): Map<string, number> {
  const out = new Map<string, number>();
  const unique = [...new Set(lemmas)];
  for (let i = 0; i < unique.length; i += 500) {
    const chunk = unique.slice(i, i + 500);
    for (const [lemma, heard] of db.rows(
      `WITH w AS (${WATCHES}) SELECT l.lemma, SUM(cl.count * w.watches) FROM lexemes l JOIN content_lemmas cl ON cl.lexeme_id = l.id ` +
        `JOIN w ON w.content_item_id = cl.content_item_id WHERE l.language_code = ? AND l.lemma IN (${chunk.map(() => "?").join(", ")}) GROUP BY l.id`,
      [lang, ...chunk],
    )) {
      out.set(String(lemma), Math.trunc(Number(heard)));
    }
  }
  return out;
}

/** Tokens annotated with your knowledge: what the reader colours and makes clickable (services/annotate.py). */
export function annotate(db: LocalDb, lang: string, text: string) {
  const { tokens, sentences } = analyze(lang, text);
  const profile = getProfile(db, lang) ?? { r50: 500, k: DEFAULT_K, measured: false };
  const words = tokens.filter((t) => t.is_word);
  const stateOf = states(db, lang, words.map((t) => t.lemma));
  const heard = heardFor(db, lang, words.map((t) => t.lemma));
  let learnable = 0;
  let pTotal = 0;
  const ranks = tokens.map((token) => (token.is_word ? rankOf(db, lang, token.lemma, ...token.forms) : null));
  // without a frequency list (a phone used alone) no word has a rank: what you likely know can't be told
  const ranked = ranks.some((rank) => rank !== null);
  const fresh = new Set<string>();
  const out = tokens.map((token, index) => {
    const rank = ranks[index];
    let status = "none";
    let p: number | null = null;
    if (token.is_word) {
      const state = stateOf(token.lemma);
      const timesHeard = heard.get(token.lemma) ?? 0;
      if (state) {
        p = knowledgeP(rank, state.status, state.p_known, timesHeard, profile.r50, profile.k);
        status = state.status === "seen" ? (p < 0.5 ? "new" : "likely") : state.status;
      } else {
        p = knowledgeP(rank, null, null, timesHeard, profile.r50, profile.k);
        // ...so a word you haven't marked isn't called new either (every word would be highlighted)
        status = !ranked ? "none" : p >= 0.5 ? "likely" : "new";
      }
      learnable += 1;
      pTotal += p;
      if (status === "new" || status === "learning") fresh.add(token.lemma);
    }
    return {
      start: token.start, end: token.end, word: token.is_word, lemma: token.lemma, display: token.display, reading: token.reading,
      pos: token.pos, learnable: token.learnable, forms: token.forms, rank, status, p: p === null ? null : pyRound(p, 3),
    };
  });
  const running = words.length;
  return {
    language: lang,
    tokens: out,
    sentences,
    summary: {
      words: learnable,
      running_words: running,
      // and how much is likely known neither: none rather than "0%"
      known_share: running && ranked ? pyRound((pTotal + (running - learnable)) / running, 3) : null,
      new_words: fresh.size,
      profile_measured: Boolean(profile.measured),
    },
  };
}

/** Several lines at once, each with its own tokens (offsets relative to the line). */
export function annotateSegments(db: LocalDb, lang: string, segments: string[]) {
  const data = annotate(db, lang, segments.join("\n"));
  const out: (typeof data.tokens)[] = [];
  let t = 0;
  let start = 0;
  for (const segment of segments) {
    const end = start + segment.length;
    const own: typeof data.tokens = [];
    while (t < data.tokens.length && data.tokens[t].start < end) {
      const token = data.tokens[t];
      if (token.start >= start) own.push({ ...token, start: token.start - start, end: Math.min(token.end, end) - start });
      t += 1;
    }
    out.push(own);
    start = end + 1;
  }
  return { tokens: out, summary: data.summary };
}
