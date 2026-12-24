// Splitting text into words on the phone (docs/SYNC.md, phase 5), for texts the phone adds itself: the browser's own
// word splitter (Intl.Segmenter, which knows Japanese and Chinese words too) instead of the computer's language
// tools. The phone has no language model: which word a form belongs to ("Häuser" → Haus) comes from the table the app
// carries for each language (forms.ts). Until that's read, a word's lemma is its form as written.
//
// The annotation has the shape of the computer's (services/annotate.py), so the reader shows it the same way.
import { LANGUAGE_CATALOG } from "../generated/languages.ts";
import type { LocalDb } from "./db.ts";
import { DEFAULT_K, getProfile, knowledgeP, WATCHES } from "./engine.ts";
import { formsOf, readForm, splitText, unjoined, withoutMarks, type Reading } from "./forms.ts";
import { guessedRank, rankOf } from "./packs.ts";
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
const OPENS = /[¿¡"«»„“”(\[—–:-]\s*$/; // what stands before a word here also gives it a capital
const spec = (lang: string) => LANGUAGE_CATALOG.find((l) => l.code === lang);
const locale = (lang: string) => spec(lang)?.variants[0]?.locale ?? lang;

/** German verbs whose first part stands at the end of the clause: "Ich rufe dich an" is anrufen. */
const PARTICLES = new Set(
  "ab an auf aus bei durch ein fest her hin los mit nach statt teil um vor vorbei weg weiter wieder zu zurück zusammen heraus herein hinaus hinein kennen fern".split(" "),
);
const CLAUSE_END = /[.!?;:,…\n]/;

/** Verbs joined with the particle at their clause's end, when the language has such a verb. */
function joinParticles(tokens: Token[], text: string, forms: Map<string, Reading>): void {
  let verb: Token | null = null; // the clause's finite verb: the first one in it
  tokens.forEach((token, i) => {
    const next = tokens[i + 1];
    const ends = !next || !next.is_word || CLAUSE_END.test(text.slice(token.end, next.start));
    if (token.is_word) {
      const written = text.slice(token.start, token.end).toLowerCase();
      if (ends && verb && PARTICLES.has(written)) {
        const joined = written + verb.lemma;
        if (forms.get(joined)?.pos === "VERB") {
          Object.assign(verb, { lemma: joined, display: joined, forms: [joined] });
          Object.assign(token, { lemma: joined, display: joined, pos: "VERB", learnable: true, forms: [joined] });
        }
      } else if (!verb && token.pos === "VERB") verb = token;
    }
    if (ends) verb = null;
  });
}

/** What a word is, from the language's table of forms; without one (or for a word it lacks), as it's written. */
function read(lang: string, written: string, first: boolean, cased: boolean, forms: Map<string, Reading> | undefined): Reading {
  const surface = written.normalize("NFC"); // Hindi ढ़ can be stored as one letter or two
  const lower = cased ? surface.toLowerCase() : surface;
  const capital = cased && surface[0] !== lower[0];
  if (!forms) {
    // German nouns keep their capital (Haus); a capital at the start of a sentence isn't a noun's
    return { lemma: lang === "de" && capital && !first ? surface : lower, pos: "", learnable: true };
  }
  const shouted = cased && surface.length > 1 && surface === surface.toUpperCase();
  const title = lower.slice(0, 1).toUpperCase() + lower.slice(1);
  const known = (form: string) => readForm(lang, forms, form);
  let found: Reading | undefined;
  if (lang === "de") {
    // a capital means a noun, except where every word has one: that's how "essen" and "Essen" are told apart
    found = capital && !first && !shouted ? (known(title) ?? known(lower)) : (known(lower) ?? known(title));
  } else {
    if (capital && !first && !shouted) return { lemma: surface, pos: "PROPN", learnable: false }; // a name
    found = known(lower);
  }
  return found ?? { lemma: lang === "de" && capital ? (shouted ? title : surface) : withoutMarks(lang, lower), pos: "", learnable: true };
}

/** A word on its own, as an earlier version of the app counted it (in lower case, German nouns with their capital). */
export function readWord(lang: string, written: string): Reading {
  return read(lang, written, lang !== "de", spec(lang)?.cased ?? true, formsOf(lang)?.forms);
}

/** The words and sentences of a text, with offsets into it. */
export function analyze(lang: string, text: string): { tokens: Token[]; sentences: { start: number; end: number }[] } {
  const words = new Intl.Segmenter(locale(lang), { granularity: "word" });
  const sentenceSplitter = new Intl.Segmenter(locale(lang), { granularity: "sentence" });
  const sentences = [...sentenceSplitter.segment(text)].map((s) => ({ start: s.index, end: s.index + s.segment.trimEnd().length }));
  const starts = new Set(sentences.map((s) => s.start + (text.slice(s.start).length - text.slice(s.start).trimStart().length)));
  const cased = spec(lang)?.cased ?? true;
  const table = formsOf(lang);
  const tokens: Token[] = [];
  if (table?.pieces) {
    for (const { start, end, reading, word } of splitText(table, text)) {
      const surface = text.slice(start, end);
      const display = word ? (reading.base ?? reading.lemma) : surface;
      const lemma = word ? reading.lemma : surface;
      tokens.push({
        start, end, is_word: word, lemma, display, reading: word ? (reading.reading ?? "") : "",
        pos: word ? reading.pos : DIGIT.test(surface) ? "NUM" : "PUNCT", learnable: word && reading.learnable,
        forms: word ? [...new Set([display, surface])].filter((f) => f !== lemma) : [],
      });
    }
    return { tokens, sentences };
  }
  const forms = table?.forms;
  for (const piece of words.segment(text)) {
    if (!piece.segment.trim()) continue;
    let start = piece.index;
    const joined = forms ? unjoined(lang, piece.segment) : [piece.segment];
    for (const [n, surface] of joined.entries()) {
      const isWord = Boolean(piece.isWordLike) && LETTER.test(surface);
      const number = DIGIT.test(surface) && !LETTER.test(surface);
      const first = starts.has(piece.index) || (forms !== undefined && OPENS.test(text.slice(Math.max(0, start - 3), start)));
      const word = !isWord ? null
        : n < joined.length - 1 ? { lemma: surface.toLowerCase(), pos: "", learnable: false } // the l' of l'ami
        : read(lang, surface, first, cased, forms);
      tokens.push({
        start,
        end: start + surface.length,
        is_word: isWord,
        lemma: word?.lemma ?? surface,
        display: word?.lemma ?? surface,
        reading: "",
        pos: number ? "NUM" : word ? word.pos : "PUNCT",
        learnable: word?.learnable ?? false,
        forms: word && word.lemma !== surface ? [surface] : [],
      });
      start += surface.length;
    }
  }
  if (lang === "de" && forms) joinParticles(tokens, text, forms);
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
  const profile = getProfile(db, lang) ?? { r50: 500, k: DEFAULT_K };
  const words = tokens.filter((t) => t.is_word);
  const stateOf = states(db, lang, words.map((t) => t.lemma));
  const heard = heardFor(db, lang, words.map((t) => t.lemma));
  let learnable = 0;
  let pTotal = 0;
  const ranks = tokens.map((token) => (token.is_word ? rankOf(db, lang, token.lemma, ...token.forms) ?? guessedRank(db, lang, token.lemma) : null));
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
      } else if (!token.learnable) {
        p = 1; // function words and names: never highlighted, and counted as known
      } else {
        p = knowledgeP(rank, null, null, timesHeard, profile.r50, profile.k);
        // ...so a word you haven't marked isn't called new either (every word would be highlighted)
        status = !ranked ? "none" : p >= 0.5 ? "likely" : "new";
      }
      if (token.learnable) {
        learnable += 1;
        pTotal += p;
        if (status === "new" || status === "learning") fresh.add(token.lemma);
      }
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
