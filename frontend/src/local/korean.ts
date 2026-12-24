// Korean dictionary forms from a word as written: a noun without the particles after it (공원에 → 공원), a verb or
// adjective without its endings (갔어요 → 가다, 추워요 → 춥다). A port of backend/app/languages/ko.py's rules for words its
// model leaves whole, function by function; the endings themselves come from there (generated/korean.ts).
import { A_ENDINGS, B_ENDINGS, COMMON, D_STEMS, ENDINGS, EU_ENDINGS, L_ENDINGS, N_ENDINGS, PARTICLES } from "../generated/korean.ts";

const HANGUL = /[가-힣]/;
const BASE = 0xac00;
const [T_NONE, T_N, T_D, T_L, T_B, T_S, T_SS, T_H] = [0, 4, 7, 8, 17, 19, 20, 27]; // final consonants
const [V_A, V_AE, V_YA, V_EO, V_YEO, V_O, V_WA, V_WAE, V_OE, V_U, V_WO, V_EU, V_I] = [0, 1, 2, 4, 6, 8, 9, 10, 11, 13, 14, 18, 20]; // vowels
const [L_R, L_NG, L_H] = [5, 11, 18]; // ㄹ ㅇ ㅎ
const PARTICLES_IN_A_ROW = 3;

type Parts = [number, number, number];
function parts(ch: string | undefined): Parts | null {
  const index = (ch?.charCodeAt(0) ?? 0) - BASE;
  return index < 0 || index > 0xd7a3 - BASE ? null : [Math.trunc(index / 588), Math.trunc((index % 588) / 28), index % 28];
}

const join = (lead: number, vowel: number, tail: number) => String.fromCharCode(BASE + lead * 588 + vowel * 28 + tail);
const unique = (words: string[]) => [...new Set(words)];
const lastOf = (word: string, back = 1) => word[word.length - back];
const cut = (word: string, ending: string) => word.slice(0, word.length - ending.length);

/** The stem with another final consonant: 추 + ㅂ → 춥. */
function tailed(stem: string, tail: number): string {
  const [lead, vowel] = parts(lastOf(stem)) ?? [0, 0];
  return stem.slice(0, -1) + join(lead, vowel, tail);
}

/** Stems that look like this one before a vowel: 들 → 듣, 들; 지 → 짓, 지; 추우 → 춥, 추우. */
function beforeVowel(stem: string): string[] {
  const found = parts(lastOf(stem));
  if (!found) return [];
  const [lead, vowel, tail] = found;
  if (tail === T_L && D_STEMS.some((d) => stem.endsWith(d))) return [tailed(stem, T_D), stem];
  if (tail !== T_NONE) return [stem];
  const before = parts(lastOf(stem, 2));
  if (lead === L_NG && (vowel === V_U || vowel === V_O) && before?.[2] === T_NONE) return [tailed(stem.slice(0, -1), T_B), stem];
  return [stem, tailed(stem, T_S)];
}

/** The stems whose 아/어 form this is: 먹어 → 먹, 가 → 가, 마셔 → 마시, 추워 → 춥, 몰라 → 모르, 써 → 쓰, 해 → 하. */
function ofInfinitive(form: string): string[] {
  const found = parts(lastOf(form));
  if (!found || found[2] !== T_NONE) return [];
  const [lead, vowel] = found;
  const rest = form.slice(0, -1);
  const before = parts(lastOf(rest));
  if (lead === L_NG && vowel === V_YEO && rest.endsWith("하")) return [rest]; // 하여
  const out: string[] = [];
  const open = vowel === V_A || vowel === V_EO;
  if (lead === L_NG && open && before) {
    if (before[2] !== T_NONE) out.push(...beforeVowel(rest));
    else if ((before[1] !== V_OE && before[1] !== V_I) || "지이".includes(lastOf(rest)!)) out.push(tailed(rest, T_S), rest); // 지어 → 짓
    else out.push(rest); // 되어 → 되
  }
  if (before?.[2] === T_L && lead === L_R && open) out.push(`${tailed(rest, T_NONE)}르`); // 몰라 → 모르, 불러 → 부르
  if (before?.[2] === T_NONE && lead === L_NG && (vowel === V_WO || vowel === V_WA)) out.push(tailed(rest, T_B)); // 추워 → 춥
  let contracted: number | undefined = ({ [V_WA]: V_O, [V_WO]: V_U, [V_YEO]: V_I, [V_WAE]: V_OE } as Record<number, number>)[vowel];
  if (vowel === V_AE && lead === L_H) contracted = V_A; // 해 → 하
  if (contracted !== undefined) out.push(rest + join(lead, contracted, T_NONE));
  if (vowel === V_YEO) out.push(form); // 켜, 펴
  if (open || vowel === V_AE) {
    out.push(form); // 가, 서, 내
    if (open) out.push(rest + join(lead, V_EU, T_NONE)); // 써 → 쓰, 바빠 → 바쁘
    else if ((lead !== L_H && rest) || lead === 0 || lead === 3) out.push(rest + join(lead, V_EO, T_H), rest + join(lead, V_A, T_H)); // 그래 → 그렇
  } else if (contracted === undefined && ![V_EU, V_I, V_U, V_O].includes(vowel)) out.push(form); // 세
  return out;
}

/** The stem before a past tense or a contracted 아/어 ending: 갔→가, 왔→오, 했→하, 마셨→마시, 됐→되, 좋았→좋. */
function uncontract(stem: string): string[] {
  const found = parts(lastOf(stem));
  if (!found) return [];
  if (found[2] === T_SS) return ofInfinitive(tailed(stem, T_NONE));
  return found[2] === T_NONE && found[1] !== V_A && found[1] !== V_EO ? ofInfinitive(stem) : [];
}

/** What a stem before an ending that leaves it alone can be: a past or future tense undone, an honorific, itself. */
function plain(stem: string): string[] {
  const found = parts(lastOf(stem));
  if (!found) return [];
  if (stem.endsWith("겠") && stem.length > 1) return plain(stem.slice(0, -1));
  if (found[2] === T_SS && !"있겠".includes(lastOf(stem)!)) return uncontract(stem).flatMap(honorific);
  return honorific(stem);
}

/** 하시 → 하시, 하; 읽으시 → 읽; 가 → 가. */
function honorific(stem: string): string[] {
  if (stem.endsWith("으시") && stem.length > 2) return beforeVowel(stem.slice(0, -2));
  if (stem.endsWith("시") && stem.length > 1) return [stem, ...opened(stem.slice(0, -1))];
  return [stem];
}

/** A stem before an ending of the 으 kind that shows none: 가(면) → 가, and 추우(면) → 춥, 만드(세요) → 만들. */
function opened(stem: string): string[] {
  const found = parts(lastOf(stem));
  if (!found) return [];
  if (found[2] !== T_NONE) return found[2] === T_L ? [stem] : []; // 만들면
  return [...(found[0] === L_NG && (found[1] === V_U || found[1] === V_O) ? beforeVowel(stem) : [stem]), tailed(stem, T_L)];
}

/** Possible verb or adjective stems of a word as written, most likely first. */
function stems(word: string): string[] {
  const out: string[] = [];
  // an ending joined to the last syllable: 갑+니다, 간+다, 갈+게요, 추운, 만든, 그런
  for (const [tail, endings] of [[T_B, B_ENDINGS], [T_N, N_ENDINGS], [T_L, L_ENDINGS]] as [number, string[]][]) {
    for (const ending of endings) {
      const base = word.endsWith(ending) ? cut(word, ending) : "";
      const found = parts(lastOf(base));
      if (!found || found[2] !== tail || base.endsWith("습")) continue;
      const bare = tailed(base, T_NONE);
      const last = lastOf(base)!;
      const before = parts(lastOf(base, 2));
      if ("은을읍".includes(last) && before && before[2] !== T_NONE) {
        out.push(...(before[2] === T_SS ? plain(base.slice(0, -1)) : beforeVowel(base.slice(0, -1)))); // 먹은, 들을, 먹었을
        continue;
      }
      if ("은을".includes(last) && base.length > 1 && !ending) out.push(tailed(base.slice(0, -1), T_S)); // 지은 → 짓
      if (bare.endsWith("시") && bare.length > 1) {
        out.push(...honorific(bare));
        continue;
      }
      if (tail === T_L && !ending) out.push(base); // 만들, 살
      out.push(...opened(bare));
      if (tail === T_N && [V_A, V_EO, V_YA].includes(found[1]) && base.length > 1) out.push(tailed(base, T_H)); // 그런 → 그렇
    }
  }
  for (const ending of ENDINGS) {
    if (!word.endsWith(ending) || word.length <= ending.length) continue;
    const base = cut(word, ending);
    out.push(...plain(base));
    if ("는네니나느".includes(ending[0]) && parts(lastOf(base))?.[2] === T_NONE) out.push(tailed(base, T_L)); // 아는 → 알
  }
  for (const ending of EU_ENDINGS) {
    if (!word.endsWith(ending) || word.length <= ending.length) continue;
    const base = cut(word, ending);
    if (base.endsWith("으") && base.length > 1) {
      const stem = base.slice(0, -1);
      out.push(...(parts(lastOf(stem))?.[2] === T_SS ? plain(stem) : beforeVowel(stem)));
    } else {
      out.push(...opened(base));
      if (ending === "세요") out.push(`${base}시`); // 계세요 → 계시
    }
  }
  for (const ending of A_ENDINGS) {
    if (!word.endsWith(ending) || word.length <= ending.length) continue;
    const form = cut(word, ending);
    if (["요", "", "서", "서도", "도", "야"].includes(ending) && parts(lastOf(form))?.[2] === T_SS) continue;
    for (const stem of pastOrInfinitive(form)) out.push(...(ending ? honorific(stem) : [stem]));
  }
  return unique(out).filter((s) => s && HANGUL.test(lastOf(s)!));
}

/** 먹어 → 먹; and with a past tense before 어: 먹었어 → 먹, 갔어 → 가. */
function pastOrInfinitive(form: string): string[] {
  const before = lastOf(form, 2);
  if (form.length > 1 && form.endsWith("어") && parts(before)?.[2] === T_SS && before !== "있") {
    return before === "겠" ? plain(form.slice(0, -1)) : uncontract(form.slice(0, -1));
  }
  return ofInfinitive(form);
}

/** The word without the particles after it: 공원에 → 공원, 사람들이 → 사람, 학교에서는 → 학교. */
function nouns(word: string): string[] {
  const out: string[] = [];
  let left = [word];
  for (let n = 0; n < PARTICLES_IN_A_ROW; n++) {
    left = left.flatMap((w) => PARTICLES.filter((p) => w.endsWith(p) && w.length > p.length).map((p) => cut(w, p)));
    out.push(...left);
  }
  return unique(out);
}

/** Likely dictionary forms of a word, in order: the first one the dictionary knows is it. */
export function koreanForms(word: string): string[] {
  const out = Object.hasOwn(COMMON, word) ? [COMMON[word]] : [];
  out.push(...nouns(word));
  for (const stem of stems(word)) {
    out.push(`${stem}다`);
    if (stem.endsWith("하") && stem.length > 1) out.push(stem.slice(0, -1));
  }
  return unique(out).filter((form) => form !== word && HANGUL.test(form));
}
