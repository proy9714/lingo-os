// How much of a line was said back (backend/app/services/sentence_match.py and shadowing.py word_diff): the same rules
// as the computer's, checked against its answers (tests/fixtures/speaking-cases.json). Case, accents and punctuation don't
// count. Japanese is compared by kana, from the phone's own table of readings, so its score can differ a little.
import { catalog, pyRound } from "./router.ts";
import { analyze } from "./words.ts";

/** Which elements of `a` are matched, as Python's difflib.SequenceMatcher(autojunk=False) matches them. */
export function matched(a: string[], b: string[]): boolean[] {
  const ok = new Array<boolean>(a.length).fill(false);
  const where = new Map<string, number[]>();
  b.forEach((x, j) => {
    const at = where.get(x);
    if (at) at.push(j);
    else where.set(x, [j]);
  });
  const todo: [number, number, number, number][] = [[0, a.length, 0, b.length]];
  while (todo.length) {
    const [alo, ahi, blo, bhi] = todo.pop()!;
    let [besti, bestj, size] = [alo, blo, 0];
    let lengths = new Map<number, number>();
    for (let i = alo; i < ahi; i++) {
      const next = new Map<number, number>();
      for (const j of where.get(a[i]) ?? []) {
        if (j < blo) continue;
        if (j >= bhi) break;
        const k = (lengths.get(j - 1) ?? 0) + 1;
        next.set(j, k);
        if (k > size) [besti, bestj, size] = [i - k + 1, j - k + 1, k];
      }
      lengths = next;
    }
    if (!size) continue;
    ok.fill(true, besti, besti + size);
    if (alo < besti && blo < bestj) todo.push([alo, besti, blo, bestj]);
    if (besti + size < ahi && bestj + size < bhi) todo.push([besti + size, ahi, bestj + size, bhi]);
  }
  return ok;
}

const spaced = (lang: string) => catalog.get(lang)?.spaced ?? true;
const words = (text: string) => text.split(/\s+/).filter(Boolean);
const letters = (word: string) => word.toLowerCase().normalize("NFKD").replace(/[^\p{L}\p{N}]/gu, "");

/** Each piece of the line, marked ok when it was heard; without spaces between words, character by character. */
export function wordDiff(lang: string, expected: string, heard: string): { text: string; ok: boolean }[] {
  const split = (text: string) => (spaced(lang) ? words(text) : [...text].filter((c) => c.trim()));
  const pieces = split(expected);
  const keys = pieces.map(letters);
  const ok = matched(keys, split(heard).map(letters).filter(Boolean));
  // pieces that are only punctuation never count as missed
  return pieces.map((text, i) => ({ text, ok: ok[i] || !keys[i] }));
}

const fold = (value: string) =>
  value
    .normalize("NFKC").toLowerCase().replaceAll("ß", "ss")
    .normalize("NFD").replace(/\p{Mn}/gu, "") // (vowel signs of Hindi and Bengali, Mc, stay part of their word)
    .replace(/[\p{P}\p{S}]/gu, " ");

const hiragana = (text: string) => text.replace(/[ァ-ヶ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60));
const KANJI = /[\p{Script=Han}々]/u;

/** A Japanese line in kana: the table has each word's dictionary form, whose ending is swapped for the one written. */
export function kana(text: string): string {
  const value = text.normalize("NFKC");
  return analyze("ja", value)
    .tokens.filter((t) => t.is_word || /[\p{L}\p{N}]/u.test(value.slice(t.start, t.end)))
    .map((t) => {
      const surface = value.slice(t.start, t.end);
      if (!KANJI.test(surface) || !t.reading) return hiragana(surface);
      const reading = hiragana(t.reading);
      if (surface === t.display) return reading;
      const ending = /[ぁ-ゖ]+$/.exec(t.display)?.[0] ?? "";
      const stem = t.display.slice(0, t.display.length - ending.length);
      if (ending && surface.startsWith(stem) && reading.endsWith(ending)) {
        return reading.slice(0, reading.length - ending.length) + hiragana(surface.slice(stem.length));
      }
      return reading;
    })
    .join("");
}

/** 0–1: how much of `expected` is in `heard`, in order. */
export function score(lang: string, expected: string, heard: string): number {
  const split = (text: string) =>
    lang === "ja" ? [...kana(text)] : spaced(lang) ? words(fold(text)) : [...fold(text).replaceAll(" ", "")];
  const want = split(expected);
  return want.length ? pyRound(matched(want, split(heard)).filter(Boolean).length / want.length, 3) : 0;
}

// ------------------------------------------------------------------------------------------------ timing

export interface Timing {
  /** from the first sound to the last */
  speech_ms: number;
  /** silences of at least 0.3 seconds in between, and how long they were together */
  pauses: number;
  pause_ms: number;
}

const FRAME_MS = 20;
const PAUSE_MS = 300;

/** When there was a voice in a recording, from its loudness alone. Null when nothing stands out from the background:
 * nothing is said about the timing then, rather than guessed. */
export function timing(samples: Float32Array, rate: number): Timing | null {
  const size = Math.max(1, Math.round((rate * FRAME_MS) / 1000));
  const loud: number[] = [];
  for (let i = 0; i + size <= samples.length; i += size) {
    let sum = 0;
    for (let k = i; k < i + size; k++) sum += samples[k] * samples[k];
    loud.push(Math.sqrt(sum / size));
  }
  if (loud.length < 5) return null;
  const sorted = [...loud].sort((x, y) => x - y);
  const background = sorted[Math.floor(sorted.length * 0.1)];
  const peak = sorted[Math.floor(sorted.length * 0.98)];
  if (peak < 0.01) return null;
  const line = Math.max(peak * 0.1, Math.min(background * 2.5, peak * 0.4));
  // a click is no voice: at least three frames in a row
  const voiced = loud.map((x, i) => x > line && [-2, -1, 0].some((from) => [0, 1, 2].every((n) => (loud[i + from + n] ?? 0) > line)));
  const first = voiced.indexOf(true);
  const last = voiced.lastIndexOf(true);
  if (first < 0) return null;
  let [pauses, pauseFrames, run] = [0, 0, 0];
  for (let i = first; i <= last; i++) {
    if (!voiced[i]) run++;
    else {
      if (run * FRAME_MS >= PAUSE_MS) [pauses, pauseFrames] = [pauses + 1, pauseFrames + run];
      run = 0;
    }
  }
  return { speech_ms: (last - first + 1) * FRAME_MS, pauses, pause_ms: pauseFrames * FRAME_MS };
}
