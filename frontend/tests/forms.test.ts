// The phone's word forms (src/local/forms.ts, words.ts) with the tables the app really carries (public/forms).
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test } from "node:test";

import { LANGUAGE_CATALOG } from "../src/generated/languages.ts";
import { ensureLexeme } from "../src/local/changelog.ts";
import { importDocument, PHONE_ANALYZER, recount } from "../src/local/content-routes.ts";
import { parseText } from "../src/local/documents.ts";
import { setForms } from "../src/local/forms.ts";
import { koreanForms } from "../src/local/korean.ts";
import { rankOf, storePack } from "../src/local/packs.ts";
import { analyze, annotate } from "../src/local/words.ts";
import { addGerman, phone, ROOT } from "./helpers.ts";

const FOLDER = join(ROOT, "frontend", "public", "forms");
const load = (lang: string) => setForms(lang, readFileSync(join(FOLDER, `${lang}.txt`), "utf-8"));
const words = (lang: string, text: string) => analyze(lang, text).tokens.filter((t) => t.is_word);
const lemmas = (lang: string, text: string) => words(lang, text).map((t) => t.lemma);
const learnable = (lang: string, text: string) => words(lang, text).filter((t) => t.learnable).map((t) => t.lemma);

afterEach(() => LANGUAGE_CATALOG.forEach((l) => setForms(l.code, null)));

test("every language has its table", () => {
  const files = new Set(readdirSync(FOLDER));
  for (const { code } of LANGUAGE_CATALOG) assert.ok(files.has(`${code}.txt`), code);
});

test("German forms are one word, nouns and verbs told apart, and a verb gets its particle back", () => {
  load("de");
  assert.deepEqual(learnable("de", "Er ging nach Hause. Sie geht oft, wir sind gegangen."), ["gehen", "Haus", "gehen", "oft", "gehen"]);
  assert.deepEqual(learnable("de", "Wir essen. Das Essen schmeckt."), ["essen", "Essen", "schmecken"]);
  assert.ok(lemmas("de", "Ich rufe dich morgen an.").filter((l) => l === "anrufen").length === 2);
  assert.ok(!lemmas("de", "Ich denke an dich.").includes("andenken"));
  assert.deepEqual(learnable("de", "Die großen Straßen"), ["groß", "Straße"]);
});

test("the offsets still match the text, in every language", () => {
  const texts: Record<string, string> = {
    fr: "L’ami qu'il a vu aujourd'hui.", it: "C'è l'amico dell'uomo.", ja: "昨日は、友達とコーヒーを飲みました！\nThe ABC 123。", zh: "我昨天和朋友一起去图书馆。",
    ko: "어제 친구와 공원에 갔어요.", ar: "والناس يقرؤون الكتب.", ru: "Я иду в Москву.",
  };
  for (const [lang, text] of Object.entries(texts)) {
    load(lang);
    let end = 0;
    for (const t of analyze(lang, text).tokens) {
      assert.ok(t.start >= end && t.end > t.start && t.end <= text.length, `${lang} ${t.lemma}`);
      assert.equal(text.slice(end, t.start).trim(), "", lang);
      end = t.end;
    }
  }
});

test("words written together, endings and names", () => {
  for (const lang of ["fr", "it", "es", "ru", "ar", "ko"]) load(lang);
  assert.deepEqual(learnable("fr", "J'ai vu l'homme."), ["voir", "homme"]);
  assert.ok(learnable("it", "Vorrei vedere l'amico e farlo.").includes("amico"));
  assert.ok(lemmas("it", "Vorrei farlo.").includes("fare"));
  assert.ok(learnable("es", "Tenemos muchas cosas en esta parte.").includes("tener"));
  assert.ok(learnable("es", "Tenemos muchas cosas en esta parte.").includes("parte"));
  assert.equal(words("es", "Vivo en Granada.").at(-1)!.learnable, false);
  assert.ok(lemmas("ru", "Я читал книги").includes("книга"));
  assert.ok(lemmas("ko", "공원에 갔어요").includes("공원"));
  assert.ok(lemmas("ko", "공원에 갔어요").includes("가다"));
  assert.ok(!lemmas("ar", "وَالنَّاسُ").includes("وَالنَّاسُ"));
});

test("Japanese is split into words, a verb with its endings is one", () => {
  load("ja");
  const tokens = words("ja", "昨日は友達とコーヒーを飲みました。");
  const verb = tokens.at(-1)!;
  assert.equal(verb.lemma, "飲む");
  assert.equal(verb.reading, "のむ");
  assert.equal(verb.end - verb.start, 5);
  assert.ok(tokens.some((t) => t.lemma === "友達" && t.learnable));
  assert.ok(words("ja", "私は").some((t) => t.lemma === "は" && !t.learnable));
  assert.deepEqual(analyze("ja", "").tokens, []);
});

test("Korean forms as the computer guesses them", () => {
  const cases = JSON.parse(readFileSync(join(ROOT, "frontend", "tests", "fixtures", "engine-cases.json"), "utf-8")).korean_forms as [string, string[]][];
  assert.ok(cases.length > 10);
  for (const [word, forms] of cases) assert.deepEqual(koreanForms(word), forms, word);
});

test("German ß is found in the frequency list, which writes ss", () => {
  const db = phone();
  storePack(db, "ranks", "de", "r1", { words: ["der", "gross", "strasse"] });
  storePack(db, "ranks", "ko", "r1", { words: ["이", "먹"] });
  assert.equal(rankOf(db, "de", "Straße"), 3);
  assert.equal(rankOf(db, "ko", "먹다"), 2);
});

test("texts an earlier version counted form by form are counted again as words", async () => {
  const db = phone();
  addGerman(db);
  storePack(db, "ranks", "de", "r1", { words: ["der", "gehen", "haus"] });
  const kept = importDocument(db, "de", parseText("Haus", "Er ging. Sie geht nach Hause."), "article", "manual");
  const video = importDocument(db, "de", parseText("Video", "Wir gehen. Er geht."), "article", "manual");
  db.run("DELETE FROM content_chunks WHERE content_item_id = ?", [video]);
  assert.ok(db.value("SELECT 1 FROM lexemes WHERE lemma = 'geht'"));
  db.run("UPDATE content_analysis SET analyzer_version = 'phone-1'");
  assert.equal(await recount(db, "de"), 0); // no table yet: nothing is touched
  load("de");
  assert.equal(await recount(db, "de"), 2);
  const count = (id: number) => db.value("SELECT cl.count FROM content_lemmas cl JOIN lexemes l ON l.id = cl.lexeme_id WHERE l.lemma = 'gehen' AND cl.content_item_id = ?", [id]);
  assert.equal(count(kept), 2);
  assert.equal(count(video), 2);
  assert.equal(db.value("SELECT COUNT(*) FROM content_analysis WHERE analyzer_version = ?", [PHONE_ANALYZER]), 2);
  assert.ok(Number(db.value("SELECT coverage FROM content_scores WHERE content_item_id = ?", [video])) > 0);
  assert.equal(await recount(db, "de"), 0); // once
  ensureLexeme(db, "de", "Haus", "");
  const page = annotate(db, "de", "Sie ist im Haus.");
  assert.equal(page.tokens[1].status, "none"); // "ist" is a function word: known, never highlighted
});
