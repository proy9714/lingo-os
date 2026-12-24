import type { DictEntry } from "../api/types";

// A word's part of speech in its sentence (Universal Dependencies) and what the dictionaries call it.
const TAGS: Record<string, RegExp> = {
  VERB: /^v/, AUX: /^v/, NOUN: /^n($|[-\d])/, PROPN: /^name$/, ADJ: /^adj/, ADV: /^adv/, ADP: /^(prep|postp)/, DET: /^(det|artic)/,
  PRON: /^pron/, CCONJ: /^conj/, SCONJ: /^conj/, PART: /^ptcl/, NUM: /^num/, INTJ: /^int/,
};

const fits = (entry: DictEntry, pos: string) => {
  const tag = TAGS[pos];
  return Boolean(tag && !entry.via_inflection && entry.pos.some((p) => tag.test(p)));
};

/** Entries that are what the word is here come first: "ihr" before a noun is "her", not "you". */
export function byPartOfSpeech(entries: DictEntry[], pos: string, reading = ""): DictEntry[] {
  if (reading) return entries; // Japanese: its reading has already put them in order
  const first = entries.filter((e) => fits(e, pos));
  return first.length ? [...first, ...entries.filter((e) => !first.includes(e))] : entries;
}

const short = (gloss: string) => {
  const text = gloss.replace(/\s*\([^)]{25,}\)/g, "").trim() || gloss;
  return text.length > 48 ? `${text.slice(0, 46).replace(/[\s,;(]+\S*$/, "")}…` : text;
};

/** What a word can mean, on one line: up to three meanings, as many as it takes when nothing says which one it is. */
export function shortMeaning(entries: DictEntry[], pos: string, reading = ""): string | null {
  const ordered = byPartOfSpeech(entries, pos, reading);
  const top = ordered[0];
  if (!top) return null;
  const known = fits(top, pos);
  const alike = ordered.filter((e) => e.term === top.term && e.reading === top.reading && !e.via_inflection && (known ? fits(e, pos) : true));
  const glosses = alike.length > 1 ? alike.map((e) => e.glosses[0]) : top.glosses.slice(0, 2);
  return [...new Set(glosses.filter(Boolean).map(short))].slice(0, 3).join(" · ") || null;
}
