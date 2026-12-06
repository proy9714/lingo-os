// The phone's own dictionaries (docs/PEERS.md, phase A) give the computer's answers: tests/fixtures/dictionary-cases.json
// is written by `lingo phone export` from the computer's own code (a backend test keeps it current).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import initSqlJs from "sql.js";

import { LocalDb, migrate } from "../src/local/db.ts";
import {
  compact, displayGloss, hasDictionaries, importDictionary, listDictionaries, lookupWord, NotAYomitanDictionary, removeDictionaries,
} from "../src/local/dictionary.ts";
import { entries, zip } from "../src/local/zip.ts";
import { ROOT } from "./helpers.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const CASES = JSON.parse(readFileSync(join(ROOT, "frontend", "tests", "fixtures", "dictionary-cases.json"), "utf-8")) as any;
const SCHEMA = readFileSync(join(ROOT, "backend", "app", "db", "migrations", "dict", "0001_initial.sql"), "utf-8");
const SQL = await initSqlJs();
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));

/** A dictionary's zip, as the phone downloads it. */
async function dictionaryZip(fixture: { index: unknown; banks: unknown[] }, extra: Record<string, Uint8Array> = {}) {
  const files: Record<string, Uint8Array> = { "index.json": encode(fixture.index), ...extra };
  fixture.banks.forEach((bank, n) => (files[`term_bank_${n + 1}.json`] = encode(bank)));
  return zip(files);
}

async function store(): Promise<LocalDb> {
  const db = new LocalDb(new SQL.Database());
  migrate(db, [{ version: "0001_initial", sql: SCHEMA }]);
  for (const [lang, fixture] of Object.entries(CASES.dictionaries) as [string, { index: unknown; banks: unknown[] }][]) {
    await importDictionary(db, entries(await dictionaryZip(fixture)), { source: `test-${lang}.zip` });
  }
  return db;
}

test("entries are compacted as the computer does", () => {
  for (const c of CASES.compact) assert.deepEqual(compact(c.tags, c.glossary), c.result, JSON.stringify(c.glossary).slice(0, 80));
});

test("long glosses are cut as the computer does", () => {
  for (const c of CASES.display_gloss) assert.equal(displayGloss(c.gloss, c.limit), c.result, `limit ${c.limit}`);
});

test("a dictionary's zip is imported as the computer does, and replaced by a newer copy", async () => {
  const db = new LocalDb(new SQL.Database());
  migrate(db, [{ version: "0001_initial", sql: SCHEMA }]);
  const progress: [number, number][] = [];
  const results = [];
  for (const [lang, fixture] of Object.entries(CASES.dictionaries) as [string, { index: unknown; banks: unknown[] }][]) {
    results.push(await importDictionary(db, entries(await dictionaryZip(fixture)), { source: `test-${lang}.zip`, progress: (d, t) => progress.push([d, t]) }));
  }
  assert.deepEqual(results, CASES.imports);
  assert.deepEqual(progress, [[1, 2], [2, 2], [1, 1]]);
  // the same dictionary again (any revision): one copy
  await importDictionary(db, entries(await dictionaryZip(CASES.dictionaries.de)), { source: "again.zip" });
  assert.deepEqual(listDictionaries(db).map((d) => [d.language, d.name, d.entries, d.file]), [
    ["de", "Test Wiktionary", 12, "again.zip"],
    ["ja", "Test Jitendex", 4, "test-ja.zip"],
  ]);
  assert.equal(db.value("SELECT COUNT(*) FROM dict_terms"), 16);
  // removing a language's dictionaries takes their entries with them
  assert.equal(removeDictionaries(db, "ja"), 1);
  assert.equal(hasDictionaries(db, "ja"), false);
  assert.equal(db.value("SELECT COUNT(*) FROM dict_terms"), 12);
});

test("a damaged or foreign zip is refused, and nothing of it is kept", async () => {
  const db = await store();
  const before = db.value("SELECT COUNT(*) FROM dict_terms");
  await assert.rejects(importDictionary(db, entries(await zip({ "readme.txt": encode("hi") })), { source: "x.zip" }), NotAYomitanDictionary);
  await assert.rejects(
    importDictionary(db, entries(await dictionaryZip({ index: { title: "No language", format: 3 }, banks: [] })), { source: "x.zip" }),
    /no sourceLanguage/,
  );
  // a bank that isn't JSON, after a good one: the whole import is rolled back (the old copy stays)
  const broken = await dictionaryZip(CASES.dictionaries.de, { "term_bank_3.json": new TextEncoder().encode("[[") });
  await assert.rejects(importDictionary(db, entries(broken), { source: "broken.zip" }), SyntaxError);
  assert.equal(db.value("SELECT COUNT(*) FROM dict_terms"), before);
  assert.deepEqual(listDictionaries(db).map((d) => d.file), ["test-de.zip", "test-ja.zip"]);
  assert.throws(() => entries(new Uint8Array(100)), /not a zip/);
});

test("words are looked up as the computer does: forms, inflections, readings, compounds, no dictionary", async () => {
  const db = await store();
  for (const c of CASES.lookups) {
    assert.deepEqual(lookupWord(db, c.lang, c.forms, c.reading), c.result, `${c.lang} ${c.forms.join("/")} ${c.reading}`);
  }
});

test("the language store's own SQLite build (the phone's worker runs it on the device's disk) gives the same answers", async () => {
  const { default: sqlite3InitModule } = await import("@sqlite.org/sqlite-wasm");
  const { fromOo1 } = await import("../src/local/sqlite.ts");
  const sqlite3 = await sqlite3InitModule();
  const db = new LocalDb(fromOo1(sqlite3, new sqlite3.oo1.DB(":memory:")));
  migrate(db, [{ version: "0001_initial", sql: SCHEMA }]);
  migrate(db, [{ version: "0001_initial", sql: SCHEMA }]); // once only
  const results = [];
  for (const [lang, fixture] of Object.entries(CASES.dictionaries) as [string, { index: unknown; banks: unknown[] }][]) {
    results.push(await importDictionary(db, entries(await dictionaryZip(fixture)), { source: `test-${lang}.zip` }));
  }
  assert.deepEqual(results, CASES.imports);
  for (const c of CASES.lookups) {
    assert.deepEqual(lookupWord(db, c.lang, c.forms, c.reading), c.result, `${c.lang} ${c.forms.join("/")} ${c.reading}`);
  }
  assert.equal(db.run("UPDATE dictionaries SET priority = priority + 1").changes, 2);
  assert.ok(db.export().length > 4096);
  db.close();
});
