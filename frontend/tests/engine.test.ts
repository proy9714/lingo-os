// The phone's light engine (docs/SYNC.md, phase 4) gives the computer's answers: tests/fixtures/engine-cases.json is
// written by `lingo phone export` from the computer's own engine (a backend test keeps it current).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { answer } from "../src/local/api.ts";
import {
  bandAndFit, bandForSize, blendWithStart, comfortableVocabulary, examWeight, expectedVocabulary, hoursEstimate, knowledgeP, pKnown, roundWords,
  solveR50, wordsRange,
} from "../src/local/engine.ts";
import { refreshAfterUpdate } from "../src/local/engine-routes.ts";
import { putSetting } from "../src/local/router.ts";
import { bestRank, storePack } from "../src/local/packs.ts";
import type { LocalDb } from "../src/local/db.ts";
import { addGerman, phone, ROOT } from "./helpers.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const CASES = JSON.parse(readFileSync(join(ROOT, "frontend", "tests", "fixtures", "engine-cases.json"), "utf-8")) as any;

const close = (actual: number, expected: number, tolerance = 1e-9, what = "") =>
  assert.ok(Math.abs(actual - expected) <= tolerance * Math.max(1, Math.abs(expected)), `${what}: ${actual} ≠ ${expected}`);

test("the vocabulary model matches the computer's", () => {
  const ranked = phone();
  for (const lang of new Set(CASES.ranks.map(([l]) => l))) {
    storePack(ranked, "ranks", lang, "app", { words: readFileSync(join(ROOT, "frontend", "public", "ranks", `${lang}.txt`), "utf-8").trim().split("\n") });
  }
  for (const [lang, word, rank] of CASES.ranks) assert.equal(bestRank(ranked, lang, word, []), rank, `${lang} ${word}`);
  for (const [rank, r50, k, p] of CASES.p_known) close(pKnown(rank, r50, k), p, 1e-12, `p_known ${rank}`);
  for (const [rank, status, pUser, heard, r50, k, p] of CASES.knowledge_p) close(knowledgeP(rank, status, pUser, heard, r50, k), p, 1e-12, "knowledge_p");
  for (const [r50, k, total] of CASES.expected_vocabulary) close(expectedVocabulary(r50, k), total, 1e-10, `expected ${r50}`);
  for (const [words, k, r50] of CASES.solve_r50) assert.equal(solveR50(words, k), r50, `solve_r50(${words}, ${k})`);
});

test("hours, bands, the difficulty window and exams match the computer's", () => {
  for (const [lang, hours, words, label, since, expected] of CASES.hours_estimate) {
    assert.deepEqual(hoursEstimate(lang, hours, { startWords: words, startLabel: label, hoursSince: since }), expected, `${lang} ${hours}h`);
  }
  for (const [lang, size, expected] of CASES.band_for_size) assert.deepEqual(bandForSize(lang, size), expected, `${lang} ${size}`);
  for (const [coverage, lo, hi, expected] of CASES.band_and_fit) assert.deepEqual(bandAndFit(coverage, lo, hi), expected, `${coverage}`);
  for (const [passed, today, weight] of CASES.exam_weight) close(examWeight(passed, today), weight, 1e-12, `exam ${passed}`);
});

const call = (db: LocalDb, method: string, path: string, body: Record<string, unknown> | null = null, ctx = {}) => {
  const url = new URL(path, "http://phone");
  return answer(db, method, url.pathname, url.searchParams, body, ctx) as Promise<Record<string, unknown>>;
};

test("what you watched and how it felt move the estimate as on the computer", () => {
  for (const [items, expected] of CASES.comfortable_vocabulary) assert.equal(comfortableVocabulary(items), expected);
  for (const [start, need, used, rated, [words, confidence]] of CASES.blend_with_start) {
    const got = blendWithStart(start, { vocabulary_needed: need, items_used: used, items_rated: rated });
    close(got[0], words, 1e-12, `blend ${need}`);
    assert.equal(got[1], confidence);
  }
  for (const [size, confidence, expected] of CASES.words_range) assert.deepEqual(wordsRange(size, confidence).map(roundWords), expected);
});

test("a vocabulary test of an older version doesn't count, and an update puts the level right", async () => {
  const db = phone("PHONE");
  addGerman(db);
  putSetting(db, "self_level.de", "A2");
  db.run("INSERT INTO assessments (language_code, skill, method, status, result_json, finished_at, client_uuid) VALUES " +
    "('de', 'vocabulary', 'vocab_adaptive', 'done', '{\"vocabulary\": 29520}', '2026-12-02T23:01:39.218Z', 'old')");
  db.run("INSERT INTO proficiency_profiles (language_code, version, vocab_r50, vocab_k, est_vocab_size, est_level, level_confidence, profile_json) " +
    "VALUES ('de', 3, 7000, 2.5, 7000, 'C1', 0.45, '{}') ON CONFLICT(language_code) DO UPDATE SET est_vocab_size = 7000, est_level = 'C1'");
  refreshAfterUpdate(db, {});
  assert.deepEqual(db.rows("SELECT est_level, est_vocab_size FROM proficiency_profiles WHERE language_code = 'de'")[0], ["A2", 1500]);
});

test("a level is chosen once on the phone too", async () => {
  const db = phone("PHONE");
  addGerman(db);
  const { LocalApiError } = await import("../src/local/router.ts");
  assert.equal((await call(db, "PUT", "/api/languages/de/level", { level: "A2" })).can_choose_level, false);
  assert.equal((await call(db, "PUT", "/api/languages/de/level", { level: "A2" })).self_level, "A2");
  await assert.rejects(call(db, "PUT", "/api/languages/de/level", { level: "C1" }), LocalApiError);
  await assert.rejects(call(db, "PUT", "/api/languages/de/level", { level: null }), LocalApiError);
});

test("rating things on a phone used alone moves the best guess of your level", async () => {
  const db = phone("PHONE");
  addGerman(db);
  await call(db, "PUT", "/api/languages/de/level", { level: "A2" }, { alone: true });
  db.run("INSERT INTO lexemes (language_code, lemma, reading, freq_rank) VALUES ('de', 'wort', '', 2000)");
  const word = db.value("SELECT id FROM lexemes WHERE lemma = 'wort'");
  const ids = [1, 2, 3, 4].map((n) => {
    const id = Number(db.run(
      "INSERT INTO content_items (language_code, type, title, origin, source, external_id, gid, word_count, duration_sec) VALUES ('de', 'youtube', 'x', 'user_added', 'youtube', ?, ?, 100, 900)",
      [`e${n}`, `g${n}`],
    ).lastId);
    db.run("INSERT INTO content_analysis (content_item_id, token_count, unique_lemmas, text_source, analyzer_version) VALUES (?, 100, 1, 'captions', 'test')", [id]);
    db.run("INSERT INTO content_lemmas (content_item_id, lexeme_id, count) VALUES (?, ?, 100)", [id, word]);
    return id;
  });
  const size = async () => ((await call(db, "GET", "/api/level/de/overview")).profile as { vocab_size: number }).vocab_size;
  const before = await size();
  for (const id of ids) await call(db, "PUT", `/api/content/${id}/difficulty`, { value: 1 }, { alone: true });
  const easy = await size();
  assert.ok(easy > before, `${easy} > ${before}`);
  for (const id of ids) await call(db, "PUT", `/api/content/${id}/difficulty`, { value: 5 }, { alone: true });
  assert.ok((await size()) < before);
  assert.equal((await call(db, "GET", `/api/content/${ids[0]}?peek=true`)).difficulty, 5);
});

test("choosing a level on the phone moves the starting estimate, and suggestions are ranked with the levels the computer measured", async () => {
  const db = phone("PHONE");
  addGerman(db);
  const start = await call(db, "PUT", "/api/languages/de/level", { level: "B1" });
  assert.equal(start.self_level, "B1");
  const overview = await call(db, "GET", "/api/level/de/overview");
  assert.equal((overview.hours_estimate as Record<string, unknown>).basis, "chosen level");
  assert.equal((overview.profile as Record<string, unknown>).vocab_size, 2700);

  for (const [gid, title] of [["xa", "Eins"], ["xb", "Zwei"], ["xc", "Drei"]]) {
    db.run("INSERT INTO content_items (language_code, type, title, origin, source, external_id, gid) VALUES ('de', 'youtube', ?, 'scraper', 'youtube', ?, ?)", [title, gid, gid]);
  }
  const card = (gid: string, band: string) => ({ id: 999, title: gid, type: "youtube", band, score: 0.5, reasons: ["≈ 90% known"], estimated: false });
  storePack(db, "suggestions", "de", "s1", {
    columns: ["gid", "coverage", "expected_unknown", "unknown_density", "i1_score", "band", "estimated", "profile_version"],
    scores: [["xa", 0.9, 30, 1.2, 0.9, "i_plus_1", 0, 1], ["xb", 0.99, 2, 0.1, 0.3, "too_easy", 0, 1], ["xc", 0.95, 9, 0.5, 0.8, "comfortable", 0, 1]],
    shelves: { watch: ["xb", "xa", "xc"], listen: [], read: [] },
    up_next: ["xa"],
    items: { xa: card("xa", "i_plus_1"), xb: card("xb", "too_easy"), xc: card("xc", "comfortable") },
  });
  const id = (gid: string) => db.value<number>("SELECT id FROM content_items WHERE gid = ?", [gid]);
  db.run("UPDATE content_items SET status = 'dismissed' WHERE gid = 'xc'");
  const feed = await call(db, "GET", "/api/feed?lang=de&shelf=watch");
  assert.deepEqual((feed.items as { id: number }[]).map((i) => i.id), [id("xa"), id("xb")]); // ranked here: what fits first, then the easy one
  const right = await call(db, "GET", "/api/feed?lang=de&shelf=watch&level=right");
  assert.deepEqual((right.items as { id: number }[]).map((i) => i.id), [id("xa")]);
  const next = await call(db, "GET", "/api/recommend?lang=de&n=2");
  assert.deepEqual((next.picks as { id: number }[]).map((i) => i.id), [id("xa"), id("xb")]);
  const item = await call(db, "GET", `/api/content/${id("xa")}?peek=true`);
  assert.equal(item.band, "i_plus_1");
  assert.deepEqual(await call(db, "POST", "/api/recommend/seen", { ids: [id("xa"), id("xa"), id("xb")] }), { counted: 2 });
});

test("a lookup gives the word's rank from the frequency list and how likely you know it", async () => {
  const db = phone("PHONE");
  addGerman(db);
  storePack(db, "ranks", "de", "r1", { words: ["der", "die", "und", "haus"] });
  const found = await call(db, "POST", "/api/nlp/lookup", { lang: "de", lemma: "Haus" });
  assert.equal(found.rank, 4);
  close(Number(found.model_p), 1, 1e-3, "model_p");
});
