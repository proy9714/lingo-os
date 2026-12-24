// Is this text, or this title, in the language being learned? Ports of backend/app/languages/detect.py and of
// services/catalog.py (title_key, other_language_title), with the computer's word lists (generated/discovery.ts).
import { DISCOVERY } from "../generated/discovery.ts";

const SCRIPTS: Record<string, RegExp> = {
  hi: /[\u0900-\u097F]/,
  bn: /[\u0980-\u09FF]/,
  ar: /[\u0600-\u06FF\u0750-\u077F\uFB50-\uFDFF\uFE70-\uFEFF]/,
};
const KANA = /[\u3040-\u30FF]/;
const HAN = /[\u4E00-\u9FFF\u3400-\u4DBF]/;
const HANGUL = /[\uAC00-\uD7AF\u1100-\u11FF]/;
const CYRILLIC = /[\u0400-\u04FF]/;
const LATIN = /[A-Za-z\u00C0-\u024F]/;
const PUNCT = new Set(".,;:!?\"'()[]{}«»“”‘’…–—-।॥،؛؟·");
const LETTER = /\p{L}/u;

const lettersOf = (text: string) => [...text].filter((c) => LETTER.test(c));
const share = (letters: string[], pattern: RegExp) => (letters.length ? letters.filter((c) => pattern.test(c)).length / letters.length : 0);

const stopWords = new Map<string, Set<string>>();
function stopWordsOf(code: string): Set<string> {
  let words = stopWords.get(code);
  if (!words) stopWords.set(code, (words = new Set(DISCOVERY.stop_words[code] ?? [])));
  return words;
}

function strip(word: string): string {
  const chars = [...word];
  let [start, end] = [0, chars.length];
  while (start < end && PUNCT.has(chars[start])) start++;
  while (end > start && PUNCT.has(chars[end - 1])) end--;
  return chars.slice(start, end).join("");
}

/** `lang`'s common words make up at least `floor` of the text, and about as much as any rival language's. */
function mostLike(lang: string, sample: string, rivals: string[], floor: number): boolean {
  const words = sample.split(/\s+/).map((w) => strip(w).toLowerCase()).filter((w) => LETTER.test(w));
  if (words.length < 15 || rivals.length < 2) return true;
  const shares = new Map(rivals.map((code) => [code, words.filter((w) => stopWordsOf(code).has(w)).length / words.length]));
  const mine = shares.get(lang) ?? 0;
  return mine >= floor && mine >= 0.85 * Math.max(...shares.values());
}

const MARKS = /[\u064b-\u0652\u0670]/g; // Arabic vowel marks, as texts for learners have them: the common words are listed without

/** True when `text` reads as `lang`. Too little text to tell counts as yes. */
export function looksLike(lang: string, text: string): boolean {
  const sample = [...text.slice(0, 12_000)].slice(0, 6000).join("").replace(MARKS, "");
  const letters = lettersOf(sample);
  if (letters.length < 40) return true;
  if (lang === "ja") return share(letters, KANA) >= 0.08; // kana: only Japanese uses them
  if (lang === "zh") return share(letters, HAN) >= 0.5 && share(letters, KANA) < 0.03;
  if (lang === "ko") return share(letters, HANGUL) >= 0.4;
  if (lang === "ru") return share(letters, CYRILLIC) >= 0.5;
  if (SCRIPTS[lang]) return share(letters, SCRIPTS[lang]) >= 0.5 && mostLike(lang, sample, DISCOVERY.same_script[lang] ?? [lang], 0.08);
  if (!DISCOVERY.latin.includes(lang)) return true;
  return share(letters, LATIN) >= 0.6 && mostLike(lang, sample, DISCOVERY.latin, 0.12);
}

const LETTERS_OF: Record<string, string> = { es: "ñ¿¡", pt: "ãõ", de: "ß", ro: "șță" }; // letters (almost) only one of them has
const OWN: Record<string, RegExp> = { ja: /[぀-ヿ㐀-鿿]/, zh: /[㐀-鿿]/, ko: /[가-힯]/, ru: /[Ѐ-ӿ]/ };

/** A title that is clearly in another language (languages/detect.py title_in_another): for videos a search brought up. */
export function titleInAnother(lang: string, title: string): boolean {
  const low = title.toLowerCase();
  const letters = lettersOf(low);
  if (letters.length < 8) return false;
  const words = low.split(/\s+/).map(strip).filter(Boolean);
  const common = (code: string) => words.filter((w) => stopWordsOf(code).has(w)).length;
  const latin = share(letters, /[a-zà-ɏ]/);
  if (!DISCOVERY.latin.includes(lang)) {
    const own = OWN[lang] ?? SCRIPTS[lang];
    if (!own) return false;
    if (lang === "zh" && share(letters, KANA) > 0.05) return true;
    if ((lang === "hi" || lang === "bn") && latin > 0.8) return common("en") >= 2;
    return share(letters, own) < 0.25;
  }
  if (latin < 0.5) return true;
  if (Object.entries(LETTERS_OF).some(([code, own]) => code !== lang && [...own].some((c) => low.includes(c)))) return true;
  const mine = common(lang);
  const theirs = Math.max(...DISCOVERY.latin.filter((c) => c !== lang).map(common));
  return theirs >= 2 && theirs >= mine + 2;
}

const casefold = (text: string) => text.toLowerCase().replace(/ß/g, "ss").replace(/ς/g, "σ");

/** A title without its spaces and signs: the same video under small variations of its name. */
export const titleKey = (title: string) => [...casefold(title)].filter((c) => /[\p{L}\p{N}]/u.test(c)).join("");

/** A title about another language (such as "Japanese Basic II" from a channel that also teaches German). */
export function otherLanguageTitle(title: string, lang: string): boolean {
  const low = casefold(title);
  if ((DISCOVERY.language_words[lang] ?? []).some((w) => low.includes(w))) return false;
  const others = Object.entries(DISCOVERY.language_words).flatMap(([code, words]) => (code === lang ? [] : words));
  return [...others, ...DISCOVERY.other_words].some((w) => low.includes(w));
}
