// The phone's own copy (docs/SYNC.md, phase 3): the computer's migrations run on it, its triggers record changes,
// and two copies that swap entries end up equal. backend/tests/test_phone_copy.py checks it against the computer.
import assert from "node:assert/strict";
import { test } from "node:test";

import { answer } from "../src/local/api.ts";
import { entries, missing, receive, snapshot, versions } from "../src/local/changelog.ts";
import type { LocalDb } from "../src/local/db.ts";
import { addGerman, MIGRATIONS, phone } from "./helpers.ts";

const call = (db: LocalDb, method: string, path: string, body: Record<string, unknown> | null = null) => {
  const url = new URL(path, "http://phone");
  return answer(db, method, url.pathname, url.searchParams, body) as Promise<Record<string, unknown>>;
};

function syncPair(a: LocalDb, b: LocalDb) {
  for (const [from, to] of [[a, b], [b, a]] as const) {
    for (;;) {
      const page = missing(from, versions(to), 5);
      receive(to, page.entries);
      if (!page.more) break;
    }
  }
}

test("the computer's migrations run on the phone and record changes", () => {
  const db = phone("PHONE");
  assert.ok(MIGRATIONS.length >= 9);
  addGerman(db);
  const log = entries(db);
  assert.equal(log.length, 1);
  assert.deepEqual([log[0].entity, log[0].op, log[0].key], ["languages", "insert", ["de"]]);
  assert.match(log[0].hlc, /^\d{16}-\d{4}-PHONE$/);
});

test("the local API answers from the phone's copy and its changes are logged", async () => {
  const db = phone("PHONE");
  addGerman(db);
  await call(db, "PATCH", "/api/settings", { active_language: "de", goals: { de: 25 } });
  assert.deepEqual(await call(db, "GET", "/api/settings"), { active_language: "de", goals: { de: 25 }, tracker_path: null });
  await call(db, "POST", "/api/vocab/status", { lang: "de", lemma: "Haus", status: "learning", save: true });
  await call(db, "POST", "/api/nlp/lookup", { lang: "de", lemma: "Haus" });
  const words = (await call(db, "GET", "/api/vocab/words?lang=de")) as { total: number; items: { lemma: string; lookups: number; saved: boolean }[] };
  assert.equal(words.total, 1);
  assert.deepEqual([words.items[0].lemma, words.items[0].lookups, words.items[0].saved], ["Haus", 1, true]);
  await call(db, "POST", "/api/activity/manual", { language: "de", activity: "podcast", minutes: 20 });
  const today = await call(db, "GET", "/api/stats/today?lang=de");
  assert.equal(today.today_minutes, 20);
  assert.equal(today.goal_minutes, 25);
  const kinds = new Set(entries(db).map((e) => e.entity));
  for (const kind of ["app_settings", "user_words", "word_events", "activity_sessions"]) assert.ok(kinds.has(kind), kind);
});

test("two phones that changed things apart end up equal", async () => {
  const a = phone("PHONEA");
  const b = phone("PHONEB");
  addGerman(a);
  addGerman(b);
  await call(a, "POST", "/api/vocab/status", { lang: "de", lemma: "gehen", status: "learning", save: true });
  await call(b, "POST", "/api/nlp/lookup", { lang: "de", lemma: "gehen" });
  await call(b, "POST", "/api/nlp/lookup", { lang: "de", lemma: "gehen" });
  await call(b, "POST", "/api/vocab/status", { lang: "de", lemma: "gehen", status: "known" });
  a.run(
    "INSERT INTO content_items (language_code, type, title, origin, source, external_id) VALUES ('de', 'youtube', 'Video', 'user_added', 'youtube', 'abc')",
  );
  syncPair(a, b);
  assert.deepEqual(snapshot(a), snapshot(b));
  const word = (await call(a, "GET", "/api/vocab/words?lang=de")) as { items: { status: string; lookups: number; saved: boolean }[] };
  assert.deepEqual([word.items[0].status, word.items[0].lookups, word.items[0].saved], ["known", 2, true]);
  // the video kept its row number on the other phone
  assert.equal(b.value("SELECT id FROM content_items WHERE external_id = 'abc'"), a.value("SELECT id FROM content_items WHERE external_id = 'abc'"));
});

test("progress never goes backwards, unless you start again", async () => {
  const a = phone("PHONEA");
  const b = phone("PHONEB");
  addGerman(a);
  const id = a.run(
    "INSERT INTO content_items (language_code, type, title, origin, source, external_id) VALUES ('de', 'text', 'Buch', 'user_added', 'web', 'b1')",
  ).lastId;
  syncPair(a, b);
  await call(a, "POST", `/api/content/${id}/read-progress`, { page: 50, total: 100 });
  await call(b, "POST", `/api/content/${id}/read-progress`, { page: 30, total: 100 });
  syncPair(a, b);
  for (const db of [a, b]) assert.deepEqual(db.rows("SELECT progress, position_ref FROM content_items"), [[0.5, "page:50"]]);
  a.run("UPDATE content_items SET progress = 0, position_ref = NULL");
  syncPair(a, b);
  assert.equal(b.value("SELECT progress FROM content_items"), 0);
  assert.deepEqual(snapshot(a), snapshot(b));
});

test("a copy saved and opened again carries on", () => {
  const a = phone("PHONEA");
  addGerman(a);
  const again = phone("PHONEA", a.export());
  assert.deepEqual(snapshot(again), snapshot(a));
  assert.deepEqual(versions(again), versions(a));
  again.run("UPDATE languages SET enabled = 0");
  assert.equal(entries(again).length, 2);
});

test("used alone, the phone sets up a language itself, and a computer it pairs with later gets it", async () => {
  const alone = phone("PHONE");
  const catalog = (await call(alone, "GET", "/api/languages/catalog")) as unknown as { code: string; added: boolean }[];
  assert.ok(catalog.some((l) => l.code === "es" && !l.added));
  await call(alone, "POST", "/api/languages", { code: "es" });
  assert.deepEqual(await call(alone, "GET", "/api/settings"), { active_language: "es", goals: { es: 60 }, tracker_path: null });
  await call(alone, "POST", "/api/vocab/status", { lang: "es", lemma: "casa", status: "known" });

  const laptop = phone("LAPTOP");
  addGerman(laptop);
  syncPair(alone, laptop);
  assert.deepEqual(snapshot(alone), snapshot(laptop));
  const codes = (await call(laptop, "GET", "/api/languages")) as unknown as { code: string }[];
  assert.deepEqual(codes.map((l) => l.code).sort(), ["de", "es"]);
});
