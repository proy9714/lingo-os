// Which word each form belongs to ("ging" → gehen), and what kind of word it is, from the table the app carries for each
// language (public/forms, made by backend/app/languages/word_forms.py). The phone has no language model: this is how its
// levels count "geht", "ging" and "gegangen" as one word, as the computer does. Japanese and Chinese, written without
// spaces, are split with their table too.

import { koreanForms } from "./korean.ts";

export interface Reading {
  lemma: string;
  pos: string; // the computer's names for parts of speech; "" for a function word
  learnable: boolean;
  reading?: string;
  base?: string; // the dictionary's spelling, where the word's identity is written another way (いる, 居る)
}

const POS: Record<string, string> = { N: "NOUN", V: "VERB", W: "VERB", A: "ADJ", D: "ADV", I: "INTJ", P: "PROPN" };
const LEARNABLE = "NVWADI";

const readingOf = (kind: string, lemma: string, base?: string, reading?: string): Reading =>
  ({ lemma, pos: POS[kind] ?? "", learnable: kind !== "" && LEARNABLE.includes(kind), base, reading });

/** One way to read a written piece, and how unlikely it is. */
interface Piece extends Reading { kind: string; cost: number }

export interface Table {
  forms: Map<string, Reading>;
  /** for splitting text without spaces: each piece's readings, and the cost of one kind of word following another */
  pieces: Map<string, Piece[]> | null;
  follows: Map<string, number>;
  longest: number;
}

const tables = new Map<string, Table>();
export const formsOf = (lang: string): Table | undefined => tables.get(lang);

export function setForms(lang: string, text: string | null): void {
  if (text === null) {
    tables.delete(lang);
    return;
  }
  const table: Table = { forms: new Map(), pieces: null, follows: new Map(), longest: 1 };
  const lines = text.split("\n");
  if (text.startsWith("#")) readPieces(table, lines);
  else {
    for (const line of lines) {
      if (!line) continue;
      const [kind, lemma, ...others] = line.split("\t");
      const reading = readingOf(kind.toUpperCase(), lemma);
      if (kind === kind.toUpperCase()) table.forms.set(lang === "de" ? lemma : lemma.toLowerCase(), reading);
      for (const form of others) table.forms.set(form, reading);
    }
  }
  tables.set(lang, table);
}

const KINDS = ["", "N", "V", "A", "D", "I", "F", "P", "U", "W", "T", "S"]; // word_forms.py CLASSES

function readPieces(table: Table, lines: string[]): void {
  table.pieces = new Map();
  for (const line of lines) {
    if (!line) continue;
    const cells = line.split("\t");
    if (cells[0] === "#" && cells.length === KINDS.length + 2) {
      KINDS.forEach((kind, i) => table.follows.set(`${cells[1]}>${kind}`, Number(cells[i + 2])));
      continue;
    }
    const [surface, kind, cost, lemma = "", base = "", reading = ""] = cells;
    const piece: Piece = { ...readingOf(kind, lemma || surface, base || surface, reading), kind, cost: Number(cost) };
    const known = table.pieces.get(surface);
    if (known) known.push(piece);
    else table.pieces.set(surface, [piece]);
    table.longest = Math.max(table.longest, surface.length);
  }
}

export interface Split { start: number; end: number; reading: Reading; word: boolean }

const RUN = /[\p{Script=Katakana}ー]+|[\p{Script=Latin}\p{M}'’-]+|\p{N}+/uy; // written together: one piece, known or not
const LETTER = /\p{L}/u;
const UNKNOWN = 115; // a character no piece explains: about one in 100,000

interface Step { cost: number; from: number; kind: string; piece: Piece | null; before: string }

/** The likeliest way to read a line written without spaces (a word model over kinds of words, as MeCab's is). */
function bestPath(table: Table, text: string): { start: number; end: number; piece: Piece }[] {
  const at: Map<string, Step>[] = Array.from({ length: text.length + 1 }, () => new Map());
  at[0].set("", { cost: 0, from: -1, kind: "", piece: null, before: "" });
  const reach = (start: number, end: number, piece: Piece) => {
    let best: Step | null = null;
    for (const [before, step] of at[start]) {
      const cost = step.cost + (table.follows.get(`${before}>${piece.kind}`) ?? 60) + piece.cost;
      if (!best || cost < best.cost) best = { cost, from: start, kind: piece.kind, piece, before };
    }
    const known = at[end].get(piece.kind);
    if (best && (!known || best.cost < known.cost)) at[end].set(piece.kind, best);
  };
  for (let i = 0; i < text.length; i += 1) {
    if (!at[i].size) continue;
    for (let end = i + 1; end <= Math.min(text.length, i + table.longest); end += 1) {
      for (const piece of table.pieces!.get(text.slice(i, end)) ?? []) reach(i, end, piece);
    }
    RUN.lastIndex = i;
    const width = text.codePointAt(i)! > 0xffff ? 2 : 1;
    const surface = RUN.exec(text)?.[0] ?? text.slice(i, i + width);
    const letters = LETTER.test(surface);
    reach(i, i + surface.length, { ...readingOf(letters ? "N" : "", surface, surface, ""), kind: letters ? "N" : "", cost: letters ? UNKNOWN : 20 });
  }
  const out: { start: number; end: number; piece: Piece }[] = [];
  let end = text.length;
  let step = [...at[end].values()].reduce((a, b) => (b.cost < a.cost ? b : a));
  while (step.piece) {
    out.push({ start: step.from, end, piece: step.piece });
    end = step.from;
    step = at[end].get(step.before)!;
  }
  return out.reverse();
}

/** A text without spaces as words. A Japanese verb or adjective takes the endings after it (食べている is one word,
 * 食べる), as on the computer (backend/app/languages/ja.py). */
export function splitText(table: Table, text: string): Split[] {
  const out: Split[] = [];
  let offset = 0;
  for (const line of text.split(/(?<=[\n。！？!?])/)) {
    const pieces = bestPath(table, line);
    for (let i = 0; i < pieces.length; ) {
      const head = pieces[i];
      let j = i + 1;
      if ("VWA".includes(head.piece.kind || "-")) {
        for (; j < pieces.length; j += 1) {
          const kind = pieces[j].piece.kind;
          if (kind === "T" && pieces[j + 1]?.piece.kind === "W") j += 1; // て joins only when いる, しまう … follows
          else if (kind !== "U" && kind !== "W") break;
        }
      } else if (head.piece.kind === "N") {
        while (pieces[j]?.piece.kind === "S") j += 1;
      }
      const word = head.piece.kind !== "";
      if (word || line.slice(head.start, head.end).trim()) {
        out.push({ start: offset + head.start, end: offset + pieces[j - 1].end, reading: head.piece, word });
      }
      i = j;
    }
    offset += line.length;
  }
  return out;
}

// ------------------------------------------------------------------ words written together with others

const ARABIC_MARKS = /[\u0610-\u061a\u064b-\u065f\u0670\u06d6-\u06ed\u0640]/g; // backend/app/languages/script_pack.py
const ARABIC_FRONT = ["وبال", "وكال", "وال", "فال", "بال", "كال", "لل", "ال", "و", "ف", "ب", "ل", "ك"];
const ARABIC_END = ["هما", "كما", "ها", "هم", "هن", "كم", "كن", "نا", "ني", "ه", "ك", "ي"];

/** A word as a dictionary lists it: Arabic without its vowel marks, Russian without the stress. */
export const withoutMarks = (lang: string, word: string) =>
  lang === "ar" ? word.replace(ARABIC_MARKS, "") : lang === "ru" ? word.replaceAll("\u0301", "") : word;

// pronouns written onto an Italian verb: farlo → fare, mettersi → mettere, dirmelo → dire
const ITALIAN_END = /(?:mi|ti|si|ci|vi|ne|lo|la|li|le|gli|(?:me|te|se|ce|ve|glie)(?:lo|la|li|le|ne))$/;

function italian(forms: Map<string, Reading>, word: string): Reading | undefined {
  const stem = word.replace(ITALIAN_END, "");
  if (stem === word || stem.length < 2) return undefined;
  return [`${stem}e`, `${stem}re`, stem].map((form) => forms.get(form)).find((r) => r?.pos === "VERB"); // far-lo, por-lo, facendo-lo
}

function arabic(forms: Map<string, Reading>, word: string): Reading | undefined {
  const bare = withoutMarks("ar", word);
  const stems = [bare, ...ARABIC_FRONT.filter((p) => bare.startsWith(p) && bare.length - p.length >= 2).map((p) => bare.slice(p.length))];
  for (const stem of stems) if (forms.has(stem)) return forms.get(stem);
  for (const stem of stems) {
    const end = ARABIC_END.find((e) => stem.endsWith(e) && stem.length - e.length >= 2);
    if (!end) continue;
    const base = stem.slice(0, -end.length);
    for (const form of [base, base.replace(/ت$/, "ة"), base.replace(/[ئؤ]$/, "ء")]) if (forms.has(form)) return forms.get(form);
  }
  return undefined;
}

/** A form's reading, also when it's written together with a short word before or after it. */
export function readForm(lang: string, forms: Map<string, Reading>, form: string): Reading | undefined {
  const found = forms.get(form);
  if (found) return found;
  if (lang === "ar") return arabic(forms, form);
  if (lang === "it") return italian(forms, form);
  if (lang === "ru") return form.includes("\u0301") ? forms.get(withoutMarks(lang, form)) : undefined;
  if (lang === "ko") {
    const known = koreanForms(form).find((f) => forms.has(f));
    return known === undefined ? undefined : forms.get(known);
  }
  if (lang === "de" && /['’]s$/.test(form)) return forms.get(form.slice(0, -2)); // gibt's, geht's
  return undefined;
}

// French and Italian drop a vowel before another and write the two words together: l'ami, qu'il, dell'uomo
const ELIDED: Record<string, RegExp> = {
  fr: /^(?:l|d|j|m|t|s|n|c|qu|jusqu|lorsqu|puisqu|quoiqu)['’](?=\p{L})/iu,
  it: /^\p{L}{1,8}['’](?=\p{L})/iu,
};

/** The pieces of a word as the browser splits it: "l'ami" is two. */
export function unjoined(lang: string, surface: string): string[] {
  const out: string[] = [];
  let rest = surface;
  for (let cut = ELIDED[lang]?.exec(rest); cut; cut = ELIDED[lang].exec(rest)) {
    out.push(cut[0]);
    rest = rest.slice(cut[0].length);
  }
  return [...out, rest];
}
