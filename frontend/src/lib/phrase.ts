// Several words looked up as one: held and dragged over on a phone, or grown a word at a time in the lookup.
import type { AnnotatedToken } from "../api/types";

/** The words from one token to another, whichever way they were dragged over, as one thing to look up. */
export function phraseOf(text: string, tokens: AnnotatedToken[], a: number, b: number): AnnotatedToken | null {
  let from = Math.min(a, b);
  let to = Math.max(a, b);
  while (from < to && !tokens[from].word) from++;
  while (to > from && !tokens[to].word) to--;
  if (!tokens[from]?.word || !tokens[to]?.word) return null;
  if (from === to) return tokens[from];
  const { start } = tokens[from];
  const { end } = tokens[to];
  const words = text.slice(start, end).replace(/\s+/g, " ");
  return { start, end, word: true, lemma: words, display: words, reading: "", pos: "", learnable: false, forms: [words], rank: null, status: "none", p: null };
}

/** Where a looked-up word or phrase sits among its line's tokens: the first and last it covers. */
export function spanOf(tokens: AnnotatedToken[], picked: { start: number; end: number }): [number, number] | null {
  const from = tokens.findIndex((t) => t.start >= picked.start && t.end <= picked.end);
  if (from < 0) return null;
  let to = from;
  while (to + 1 < tokens.length && tokens[to + 1].end <= picked.end) to++;
  return [from, to];
}

/** The nearest word before or after a token, or -1 at the end of the line. */
export function wordBeside(tokens: AnnotatedToken[], index: number, step: 1 | -1): number {
  for (let i = index + step; i >= 0 && i < tokens.length; i += step) if (tokens[i].word) return i;
  return -1;
}
