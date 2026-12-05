// The phone's light engine (docs/SYNC.md, phase 4) gives the computer's answers: tests/fixtures/engine-cases.json is
// written by `lingo phone export` from the computer's own engine (a backend test keeps it current).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { answer } from "../src/local/api.ts";
import {
  bandAndFit, bandForSize, examWeight, expectedVocabulary, hoursEstimate, knowledgeP, pKnown, solveR50,
} from "../src/local/engine.ts";
import { CANDIDATES, information, posterior, slowAfter, summarise, type Answer } from "../src/local/leveltest.ts";
import { storePack } from "../src/local/packs.ts";
import type { LocalDb } from "../src/local/db.ts";
import { addGerman, phone, ROOT } from "./helpers.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const CASES = JSON.parse(readFileSync(join(ROOT, "frontend", "tests", "fixtures", "engine-cases.json"), "utf-8")) as any;

const close = (actual: number, expected: number, tolerance = 1e-9, what = "") =>
  assert.ok(Math.abs(actual - expected) <= tolerance * Math.max(1, Math.abs(expected)), `${what}: ${actual} ≠ ${expected}`);

function deepClose(actual: unknown, expected: unknown, tolerance: number, path = "") {
  if (typeof expected === "number" && typeof actual === "number") return close(actual, expected, tolerance, path);
  if (Array.isArray(expected)) {
    assert.ok(Array.isArray(actual), path);
    assert.equal(actual.length, expected.length, path);
    expected.forEach((e, i) => deepClose(actual[i], e, tolerance, `${path}[${i}]`));
    return;
  }
  if (expected && typeof expected === "object") {
    assert.deepEqual(Object.keys(actual as object).sort(), Object.keys(expected).sort(), path);
    for (const [k, v] of Object.entries(expected)) deepClose((actual as Record<string, unknown>)[k], v, tolerance, `${path}.${k}`);
    return;
  }
  assert.equal(actual, expected, path);
}

test("the vocabulary model matches the computer's", () => {
  for (const [rank, r50, k, p] of CASES.p_known) close(pKnown(rank, r50, k), p, 1e-12, `p_known ${rank}`);
  for (const [rank, status, pUser, heard, r50, k, p] of CASES.knowledge_p) close(knowledgeP(rank, status, pUser, heard, r50, k), p, 1e-12, "knowledge_p");
  for (const [r50, k, total] of CASES.expected_vocabulary) close(expectedVocabulary(r50, k), total, 1e-10, `expected ${r50}`);
  for (const [words, k, r50] of CASES.solve_r50) assert.equal(solveR50(words, k), r50, `solve_r50(${words}, ${k})`);
});

test("hours, bands, the difficulty window and exams match the computer's", () => {
  for (const [lang, hours, words, label, expected] of CASES.hours_estimate) {
    assert.deepEqual(hoursEstimate(lang, hours, { startWords: words, startLabel: label }), expected, `${lang} ${hours}h`);
  }
  for (const [lang, size, expected] of CASES.band_for_size) assert.deepEqual(bandForSize(lang, size), expected, `${lang} ${size}`);
  for (const [coverage, lo, hi, expected] of CASES.band_and_fit) assert.deepEqual(bandAndFit(coverage, lo, hi), expected, `${coverage}`);
  for (const [passed, today, weight] of CASES.exam_weight) close(examWeight(passed, today), weight, 1e-12, `exam ${passed}`);
});

test("the Level Lab's model and result match the computer's: a range, never one number", () => {
  for (const [n, c] of CASES.level_test.entries()) {
    const answers: Answer[] = c.answers;
    close(slowAfter(answers), c.slow_after, 1e-12, `slow ${n}`);
    const { w, guess } = posterior(answers, c.prior_mu);
    close(guess, c.guess, 1e-12, `guess ${n}`);
    information(w, guess, CANDIDATES).forEach((g, i) => close(g, c.information[i], 1e-6, `information ${n}.${i}`));
    const { result } = summarise(answers, c.prior_mu, c.lang);
    deepClose(result, c.result, 1e-6, `result ${n}`);
    assert.ok(Number(result.low) <= Number(result.vocabulary) && Number(result.vocabulary) <= Number(result.high));
  }
});

const call = (db: LocalDb, method: string, path: string, body: Record<string, unknown> | null = null, ctx = {}) => {
  const url = new URL(path, "http://phone");
  return answer(db, method, url.pathname, url.searchParams, body, ctx) as Promise<Record<string, unknown>>;
};

function pool() {
  const words = Array.from({ length: 120 }, (_, i) => {
    const rank = Math.round(20 * 1500 ** (i / 119));
    return { word: `wort${i}`, reading: "", rank, gloss: `meaning ${i}`, pos: "n", options: [`meaning ${i}`, `x${i}`, `y${i}`, `z${i}`], correct: 0 };
  });
  const pseudo = Array.from({ length: 10 }, (_, i) => ({ word: `fake${i}`, options: ["a", "b", "c", "d"] }));
  return { pack: 1, language: "de", words, pseudo };
}

test("the phone runs a whole Level Lab test from the computer's word pool, and keeps its result as a range", async () => {
  const db = phone("PHONE");
  addGerman(db);
  storePack(db, "level", "de", "v1", pool());
  let step = await call(db, "POST", "/api/level/de/vocab/start");
  const id = Number(step.assessment_id);
  const knows = (rank: number) => rank < 2500;
  let rounds = 0;
  while (!step.done) {
    const item = step.item as { id: number; word: string; options: string[] };
    const prompt = JSON.parse(String(db.value("SELECT prompt_json FROM assessment_items WHERE id = ?", [item.id])));
    const choice = prompt.pseudo ? null : knows(prompt.rank) ? prompt.correct : null;
    step = await call(db, "POST", `/api/level/vocab/${id}/answer`, { item_id: item.id, choice, ms: 2000 });
    assert.ok(++rounds < 80);
  }
  const result = step.result as Record<string, number | string>;
  assert.ok(Number(result.low) < Number(result.high), "a range");
  assert.ok(Number(result.low) <= 3000 && Number(result.high) >= 1200, `${result.low}–${result.high}`);
  const overview = await call(db, "GET", "/api/level/de/overview");
  const profile = overview.profile as Record<string, unknown>;
  assert.equal(profile.measured, true);
  assert.equal((overview.history as unknown[]).length, 1);
  // words recognised at once are known now, the ones you didn't know are noted as met
  assert.ok(Number(db.value("SELECT COUNT(*) FROM user_words WHERE status = 'known'")) > 5);
  assert.ok(Number(db.value("SELECT COUNT(*) FROM user_words WHERE status = 'seen'")) > 5);
});

test("without the word pool, a paired phone leaves the test to the computer and a phone alone says why", async () => {
  const db = phone("PHONE");
  addGerman(db);
  const { NotHere, LocalApiError } = await import("../src/local/router.ts");
  await assert.rejects(call(db, "POST", "/api/level/de/vocab/start"), NotHere);
  await assert.rejects(call(db, "POST", "/api/level/de/vocab/start", null, { alone: true }), LocalApiError);
});

test("choosing a level on the phone moves the starting estimate, and suggestions come from the computer's ranking", async () => {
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
  assert.deepEqual((feed.items as { id: number }[]).map((i) => i.id), [id("xb"), id("xa")]);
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
