// Korean dictionary forms from a word as written: a noun without the particles after it (공원에 → 공원), a verb or
// adjective without its endings (갔어요 → 가다). A port of backend/app/languages/ko.py's rules for words its model leaves
// whole; the endings themselves come from there (generated/korean.ts).
import { ENDINGS, PARTICLES } from "../generated/korean.ts";

const HANGUL = /[가-힣]/;
const BASE = 0xac00;
const [T_NONE, T_N, T_L, T_B, T_SS] = [0, 4, 8, 17, 20]; // final consonants
const [V_A, V_AE, V_YEO, V_O, V_WA, V_WAE, V_OE, V_U, V_WO, V_I] = [0, 1, 6, 8, 9, 10, 11, 13, 14, 20]; // vowels
const L_H = 18; // ㅎ

function parts(ch: string | undefined): [number, number, number] | null {
  const index = (ch?.charCodeAt(0) ?? 0) - BASE;
  return index < 0 || index > 0xd7a3 - BASE ? null : [Math.trunc(index / 588), Math.trunc((index % 588) / 28), index % 28];
}

const join = (lead: number, vowel: number, tail: number) => String.fromCharCode(BASE + lead * 588 + vowel * 28 + tail);
const unique = (words: string[]) => [...new Set(words)];

/** The stem before a past tense or a contracted 아/어 ending: 갔→가, 왔→오, 했→하, 마셨→마시, 됐→되, 좋았→좋. */
function uncontract(stem: string): string[] {
  if (!stem) return [];
  const out: string[] = [];
  const last = stem[stem.length - 1];
  const before = stem.slice(0, -1);
  if ("았었였".includes(last) && before) {
    out.push(before);
    if (last === "였" && before.endsWith("하")) return out;
  }
  const found = parts(last);
  if (!found) return out;
  const [lead, vowel, tail] = found;
  if (tail !== T_NONE && tail !== T_SS) return out;
  let mapped: number | undefined = ({ [V_WA]: V_O, [V_WO]: V_U, [V_YEO]: V_I, [V_WAE]: V_OE } as Record<number, number>)[vowel];
  if (vowel === V_AE && lead === L_H) mapped = V_A; // 했, 해 → 하
  if (mapped !== undefined) out.push(before + join(lead, mapped, T_NONE));
  if (tail === T_SS) out.push(before + join(lead, vowel, T_NONE)); // 갔 → 가, 냈 → 내
  return out;
}

/** Possible verb or adjective stems of a word as written, most likely first. */
function stems(word: string): string[] {
  const bases = ENDINGS.filter((e) => word.endsWith(e) && word.length > e.length).map((e) => word.slice(0, -e.length));
  for (const ending of ["니다", "니까"]) {
    // 합니다 → 하, 갑니다 → 가: the ㅂ of ㅂ니다 sits on the stem's last syllable
    if (word.endsWith(ending) && word.length > ending.length && !word.endsWith(`습${ending}`)) {
      const found = parts(word[word.length - ending.length - 1]);
      if (found?.[2] === T_B) bases.unshift(word.slice(0, -ending.length - 1) + join(found[0], found[1], T_NONE));
    }
  }
  const last = parts(word[word.length - 1]); // 한, 갈 (before a noun): ㄴ or ㄹ on the stem's last syllable
  if (last && (last[2] === T_N || last[2] === T_L)) bases.push(word.slice(0, -1) + join(last[0], last[1], T_NONE));
  const out: string[] = [];
  for (const base of bases) {
    for (const stem of [...uncontract(base), base]) {
      if (stem.endsWith("겠") && stem.length > 1) out.push(stem.slice(0, -1)); // future: 가겠 → 가
      out.push(stem);
      if (stem.endsWith("시") && stem.length > 1) out.push(stem.slice(0, -1)); // honorific: 하시 → 하
    }
  }
  return unique(out).filter((s) => s && HANGUL.test(s[s.length - 1]));
}

/** The word without the particles after it: 공원에 → 공원, 사람들이 → 사람. */
function nouns(word: string): string[] {
  const out = PARTICLES.filter((p) => word.endsWith(p) && word.length > p.length).map((p) => word.slice(0, -p.length));
  return unique([...out, ...out.filter((n) => n.endsWith("들") && n.length > 1).map((n) => n.slice(0, -1))]);
}

/** Likely dictionary forms of a word, in order: the first one the dictionary knows is it. */
export function koreanForms(word: string): string[] {
  const out = nouns(word);
  for (const stem of stems(word)) {
    out.push(`${stem}다`);
    if (stem.endsWith("하") && stem.length > 1) out.push(stem.slice(0, -1));
  }
  return unique(out).filter((form) => form !== word && HANGUL.test(form));
}
