// The phone's own copy (docs/SYNC.md, phase 3): the computer's migrations run on it, its triggers record changes,
// and two copies that swap entries end up equal. backend/tests/test_phone_copy.py checks it against the computer.
import assert from "node:assert/strict";
import { test } from "node:test";

import { answer, NotHere, type Context } from "../src/local/api.ts";
import { entries, missing, receive, snapshot, versions } from "../src/local/changelog.ts";
import type { LocalDb } from "../src/local/db.ts";
import type { LookupResult } from "../src/local/dictionary.ts";
import { storePack } from "../src/local/packs.ts";
import { annotate } from "../src/local/words.ts";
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

test("used alone, the phone changes a language's variety and removes a language, keeping at least one", async () => {
  const alone = phone("PHONE");
  await call(alone, "POST", "/api/languages", { code: "es" });
  await assert.rejects(call(alone, "DELETE", "/api/languages/es"), /Keep at least one language/);
  await call(alone, "PATCH", "/api/languages/es", { variant: "mx" });
  await assert.rejects(call(alone, "PATCH", "/api/languages/es", { variant: "fr" }), /no variety 'fr'/);
  const spanish = ((await call(alone, "GET", "/api/languages")) as unknown as { code: string; variant: string }[]).find((l) => l.code === "es");
  assert.equal(spanish?.variant, "mx");

  await call(alone, "POST", "/api/languages", { code: "de" });
  await call(alone, "PATCH", "/api/settings", { active_language: "es" });
  await call(alone, "DELETE", "/api/languages/es");
  const left = (await call(alone, "GET", "/api/languages")) as unknown as { code: string }[];
  assert.deepEqual(left.map((l) => l.code), ["de"]);
  assert.equal((await call(alone, "GET", "/api/settings")).active_language, "de");
  await assert.rejects(call(alone, "DELETE", "/api/languages/es"), /isn't added/);
});

test("used alone, with no frequency list, a text claims no share known and highlights only the words you marked", async () => {
  const alone = phone("PHONE");
  await call(alone, "POST", "/api/languages", { code: "es" });
  await call(alone, "POST", "/api/vocab/status", { lang: "es", lemma: "casa", status: "learning", save: true });
  const read = () => annotate(alone, "es", "La casa es muy grande.");
  const statuses = (data: ReturnType<typeof read>) => Object.fromEntries(data.tokens.filter((t) => t.word).map((t) => [t.lemma, t.status]));
  const plain = read();
  assert.equal(plain.summary.known_share, null);
  assert.deepEqual(statuses(plain), { la: "none", casa: "learning", es: "none", muy: "none", grande: "none" });
  // with a frequency list from a computer the guesses come back: common words likely known, rare ones new
  storePack(alone, "ranks", "es", "1", { words: ["la", "es", "muy", "grande"] });
  const ranked = read();
  assert.equal(typeof ranked.summary.known_share, "number");
  assert.equal(statuses(ranked).casa, "learning");
  assert.ok(Object.values(statuses(ranked)).includes("likely"));
});

test("used alone, a text you add is suggested on Read and Today, with no level it can't measure", async () => {
  const alone = phone("PHONE");
  await call(alone, "POST", "/api/languages", { code: "de" });
  const added = await call(alone, "POST", "/api/content/text", { lang: "de", title: "Im Wald", text: "Die Bäume sind hoch. Pilze wachsen dort." });
  const feed = await call(alone, "GET", "/api/feed?lang=de&shelf=read");
  const items = feed.items as Record<string, unknown>[];
  assert.deepEqual(items.map((i) => i.id), [added.id]);
  assert.equal(items[0].band, null);
  assert.equal(items[0].coverage, null); // never "0% known"
  assert.deepEqual(items[0].reasons, ["you added it", "level not measured yet"]);
  const picks = (await call(alone, "GET", "/api/recommend?lang=de")).picks as Record<string, unknown>[];
  assert.deepEqual(picks.map((p) => p.id), [added.id]);
  // asked for a level, it isn't one of them
  assert.deepEqual((await call(alone, "GET", "/api/feed?lang=de&shelf=read&level=right")).items, []);
});

test("the phone looks words up in its own dictionary; without one it leaves the lookup to the computer, uncounted", async () => {
  const db = phone("PHONE");
  addGerman(db);
  const found: LookupResult = {
    entries: [{ dictionary: "wty-de-en", term: "gehen", reading: "", pos: ["v"], glosses: ["to go"], note: null, via_inflection: true }],
    inflections: [{ form: "ging", lemma: "gehen", rules: ["past"] }],
  };
  const asked: unknown[] = [];
  const ctx = (result: LookupResult, where: Partial<Context> = {}): Context => ({
    ...where,
    dictionary: (lang, forms, reading) => (asked.push([lang, forms, reading]), result),
  });
  const lookup = (context: Context, pos = "") =>
    answer(db, "POST", "/api/nlp/lookup", new URLSearchParams(), { lang: "de", lemma: "ging", pos, forms: ["gehen"] }, context) as Promise<Record<string, unknown>>;
  const lookups = (lemma: string) =>
    db.value("SELECT w.lookups FROM user_words w JOIN lexemes l ON l.id = w.lexeme_id WHERE l.lemma = ?", [lemma]);
  const looked = await lookup(ctx(found));
  assert.deepEqual(asked, [["de", ["ging", "gehen"], ""]]);
  assert.deepEqual(looked.entries, found.entries);
  assert.deepEqual(looked.inflections, found.inflections);
  // a word the phone split itself ("ging", no part of speech) is counted under the dictionary's word, as the computer would
  assert.equal(looked.lemma, "gehen");
  assert.equal(lookups("gehen"), 1);
  assert.equal(lookups("ging"), null);
  // a word the computer analysed keeps the lemma it came with
  assert.equal((await lookup(ctx(found), "VERB")).lemma, "ging");
  assert.equal(lookups("ging"), 1);

  // no dictionary for it on the phone: the computer answers while it's in reach, and nothing was counted here
  const none: LookupResult = { entries: [], inflections: [], missing_dictionary: true };
  await assert.rejects(lookup(ctx(none)), NotHere);
  assert.equal(db.value("SELECT SUM(lookups) FROM user_words"), 2);
  // alone, or out of reach: the phone says so itself
  for (const where of [{ alone: true }, { offline: true }]) {
    const answered = await lookup(ctx(none, where));
    assert.equal(answered.missing_dictionary, true);
    assert.deepEqual(answered.entries, []);
  }
  assert.equal(db.value("SELECT SUM(lookups) FROM user_words"), 4);
});

test("used alone, adding a language downloads its dictionary, and the catalog shows how far it got", async () => {
  const alone = phone("PHONE");
  const started: string[] = [];
  const states: Record<string, { has: boolean; install: { id: number; status: string; progress: number; message: string; error: string | null } | null }> = {
    de: { has: true, install: null },
    es: { has: false, install: null },
    ja: { has: false, install: null },
  };
  const ctx: Context = {
    alone: true,
    dictionaries: {
      states: async () => states,
      install: (code) => {
        started.push(code);
        states[code] = { has: false, install: { id: 1, status: "running", progress: 0.25, message: "Downloading the dictionary (9 of 39 MB)", error: null } };
      },
    },
  };
  const ask = (method: string, path: string, body: Record<string, unknown> | null = null) =>
    answer(alone, method, path, new URLSearchParams(), body, ctx) as Promise<unknown>;
  assert.deepEqual(await ask("POST", "/api/languages", { code: "de" }), { code: "de", added: true, installing: false });
  assert.deepEqual(started, []);
  assert.deepEqual(await ask("POST", "/api/languages", { code: "ja" }), { code: "ja", added: true, installing: true });
  assert.deepEqual(started, ["ja"]);
  const catalog = (await ask("GET", "/api/languages/catalog")) as Record<string, unknown>[];
  const of = (code: string) => catalog.find((c) => c.code === code)!;
  assert.deepEqual([of("de").has_dictionary, of("de").download_mb, of("de").installing], [true, 0, false]);
  assert.deepEqual([of("ja").has_dictionary, of("ja").download_mb, of("ja").installing], [false, 39, true]);
  assert.deepEqual(of("ja").install, { id: 1, status: "running", progress: 0.25, error: null, result: { message: "Downloading the dictionary (9 of 39 MB)" } });
  assert.deepEqual([of("es").has_dictionary, of("es").download_mb, of("es").installing, of("es").install], [false, 21, false, null]);
});
