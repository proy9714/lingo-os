// The suggestions ranked on the phone (src/local/ranking.ts and beside it): each building block gives what the computer's
// gives (fixtures/ranking-cases.json, written by `lingo phone export`), and the rules you'd notice if they broke.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { answer } from "../src/local/api.ts";
import type { LocalDb } from "../src/local/db.ts";
import { DISCOVERY } from "../src/generated/discovery.ts";
import { classify, label, onePerSeries, subjectOfText, type Labelled } from "../src/local/labels.ts";
import { compose, fitWeights, kindQuotas, mixTargets, place } from "../src/local/ranking.ts";
import { dailyDraw, engagement, type Signal } from "../src/local/taste.ts";
import { addGerman, phone } from "./helpers.ts";

type Case = Labelled & { value: number; origin: string; estimated: boolean; kind: string; duration_sec: number | null; word_count: number | null };
interface Cases {
  items: Case[];
  labels: { audience: string; format: string | null; subject: string | null; reach: string | null; series: [string | null, boolean, number | null] }[];
  mix: Record<"format" | "subject", Record<string, number>>;
  stay: number[]; held: number[]; placed: number[]; composed: number[];
  draws: { key: string; day: string; a: number; b: number; value: number }[];
  signals: { item: Signal; engagement: number | null }[];
  fit: { rows: [Record<string, number>, number, number][]; weights: Record<string, number> };
  quotas: { minutes: Record<string, number>; present: string[]; n: number; result: Record<string, number> }[];
}
const CASES = JSON.parse(readFileSync(new URL("./fixtures/ranking-cases.json", import.meta.url), "utf-8")) as Cases;
const near = (a: number | null, b: number | null, what: unknown) => assert.ok(a === b || Math.abs(a! - b!) < 1e-6, `${JSON.stringify(what)}: ${a} is not ${b}`);
const ids = (items: { id: number }[]) => items.map((i) => i.id);
const map = (values: Record<string, number>) => new Map(Object.entries(values));

test("labels, series, the mix, the order of a list and the learned weights come out as on the computer", () => {
  const items = CASES.items.map((i) => ({ ...i }));
  label(items, new Set(["easygerman"]));
  for (const item of items) item.subject = subjectOfText(item);
  items.forEach((item, n) => assert.deepEqual(
    { audience: item.audience, format: item.format, subject: item.subject, reach: item.reach, series: [item._series, item._dated, item._number] }, CASES.labels[n], item.title ?? "",
  ));
  const mix = mixTargets({ format: map({ news: 300, vlog: 40 }), subject: map({ cooking: 90 }) }, { format: map({ news: -0.5 }), subject: map({ history: 1 }) });
  for (const trait of ["format", "subject"] as const) {
    assert.deepEqual([...mix[trait].keys()].sort(), Object.keys(CASES.mix[trait]).sort());
    for (const [name, share] of mix[trait]) near(share, CASES.mix[trait][name], name);
  }
  const value = (i: Case) => i.value;
  const [stay, held] = onePerSeries([...items].sort((a, b) => b.value - a.value || a.id - b.id), new Map());
  assert.deepEqual([ids(stay), ids(held)], [CASES.stay, CASES.held]);
  const shape = { tried: new Set(["easygerman", "terradoku"]), nativeShare: 0.6, exploreEvery: 5, variety: 0.7, mix, learning: new Map() };
  assert.deepEqual(ids(place(stay, value, new Map(), shape, true)), CASES.placed);
  assert.deepEqual(ids(compose(stay, value, new Map(), shape)), CASES.composed);
  for (const d of CASES.draws) near(dailyDraw("de", d.key, d.day, d.a, d.b), d.value, d);
  for (const s of CASES.signals) near(engagement(s.item), s.engagement, s.item);
  const weights = fitWeights(CASES.fit.rows)!;
  for (const [name, weight] of Object.entries(CASES.fit.weights)) assert.ok(Math.abs(weights[name] - weight) < 2e-4, `${name}: ${weights[name]} is not ${weight}`);
  for (const q of CASES.quotas) assert.deepEqual(kindQuotas(map(q.minutes), q.present, q.n), q.result);
});

const now = () => new Date("2026-12-23T12:00:00Z");
const call = async (db: LocalDb, method: string, path: string, body: Record<string, unknown> | null = null) => {
  const url = new URL(path, "http://phone");
  return (await answer(db, method, url.pathname, url.searchParams, body, { now })) as Record<string, never>;
};
function video(db: LocalDb, title: string, creator = title, more: Record<string, unknown> = {}): number {
  const { lastId } = db.run(
    "INSERT INTO content_items (language_code, type, title, creator, origin, source, external_id, status, analysis_status, duration_sec) VALUES ('de', ?, ?, ?, 'scraper', 'youtube', ?, 'candidate', 'done', 600)",
    [more.type ?? "youtube", title, creator, `${title}|${creator}`],
  );
  db.run("INSERT INTO content_scores (content_item_id, profile_version, coverage, expected_unknown, i1_score, band) VALUES (?, 1, 0.93, 20, 0.9, 'i_plus_1')", [lastId]);
  return lastId;
}
const shown = async (db: LocalDb, shelf = "watch") => ids((await call(db, "GET", `/api/feed?lang=de&shelf=${shelf}`)).items as { id: number }[]);
const watched = (db: LocalDb, id: number, seconds: number, at = "2026-12-22T18:00:00.000Z") =>
  db.run("INSERT INTO activity_sessions (language_code, activity, modality, tracking, started_at, active_seconds, content_item_id) VALUES ('de', 'video', 'listening', 'auto', ?, ?, ?)", [at, seconds, id]);

test("nothing you've watched, read or heard is suggested again, nor another copy of it; what you began is under Continue", async () => {
  const db = phone("PHONE");
  addGerman(db);
  const [minute, glance, fresh] = [video(db, "Eine Minute davon"), video(db, "Nur kurz geöffnet"), video(db, "Etwas ganz Neues")];
  const part = video(db, "Zu einem Teil gehört", "Show", { type: "podcast_episode" });
  const long = video(db, "Die lange Geschichte der Alpen");
  const copy = video(db, "Die lange Geschichte der Alpen!", "Another channel");
  assert.equal((await shown(db)).length, 4); // the two copies count as one from the start
  watched(db, minute, 90);
  watched(db, glance, 10);
  watched(db, long, 600);
  db.run("UPDATE content_items SET progress = 0.4, last_opened_at = '2026-12-22T19:00:00.000Z' WHERE id = ?", [part]);
  const list = await shown(db);
  assert.deepEqual([...list].sort(), [glance, fresh].sort());
  assert.ok(!list.includes(copy));
  assert.deepEqual(await shown(db, "listen"), []);
  assert.ok(!ids((await call(db, "GET", "/api/recommend?lang=de")).picks as { id: number }[]).some((id) => [minute, part, long, copy].includes(id)));
  const begun = ids((await call(db, "GET", "/api/continue?lang=de")).items as { id: number }[]);
  assert.deepEqual(begun, [part, long, minute]);
});

test("× with a reason: a channel is gone for good, a subject sinks, and taking it back undoes both", async () => {
  const db = phone("PHONE");
  addGerman(db);
  const [one, two] = [video(db, "Erstes", "Kanal A"), video(db, "Zweites", "Kanal A")];
  const other = video(db, "Drittes", "Kanal B");
  const answered = await call(db, "POST", `/api/content/${one}/dismiss`);
  assert.deepEqual(answered, { ok: true, about: { channel: "Kanal A", subject: null, format: null } });
  assert.deepEqual((await shown(db)).sort(), [two, other].sort());
  await call(db, "POST", `/api/content/${one}/dismiss`, { reason: "channel" });
  assert.deepEqual(await shown(db), [other]);
  assert.deepEqual((await call(db, "GET", "/api/interests?lang=de")).interests, [{ kind: "channel", name: "Kanal A", wish: "never" }]);
  await call(db, "POST", `/api/content/${one}/dismiss`, { dismissed: false });
  assert.equal((await shown(db)).length, 3);
  assert.deepEqual((await call(db, "GET", "/api/interests?lang=de")).interests, []);
  // "already watched" joins your history
  await call(db, "POST", `/api/content/${two}/dismiss`, { reason: "seen" });
  assert.equal(db.value("SELECT status FROM content_items WHERE id = ?", [two]), "finished");
});

test("saying you want more of a subject brings it up, and what you were shown is kept to learn from", async () => {
  const db = phone("PHONE");
  addGerman(db);
  for (let n = 0; n < 12; n++) video(db, `Irgendwas ${"abcdefghijkl"[n]}`, `Kanal ${n}`);
  const travel = video(db, "Reise nach Island", "Unterwegs");
  await call(db, "PUT", "/api/interests", { lang: "de", kind: "subject", name: "travel", wish: "more" });
  assert.equal((await shown(db))[0], travel);
  assert.deepEqual(await call(db, "POST", "/api/recommend/seen", { ids: [travel], surface: "watch" }), { counted: 1 });
  assert.deepEqual(await call(db, "POST", "/api/recommend/seen", { ids: [travel], surface: "watch" }), { counted: 0 }); // once per six hours
  const [row] = db.all<Record<string, unknown>>("SELECT surface, place, offered_json FROM suggestion_log");
  assert.deepEqual([row.surface, row.place], ["watch", 0]);
  const offered = JSON.parse(String(row.offered_json)) as Record<string, unknown>;
  assert.equal(offered.subject, "travel");
  assert.ok(Number(offered.taste) > 0);
  assert.equal((await call(db, "GET", "/api/taste?lang=de")).language, "de");
});

test("every newspaper the app reads is known as one, in any script; magazines and sites for learners aren't", () => {
  for (const [lang, { feeds }] of Object.entries(DISCOVERY.languages)) {
    for (const feed of feeds) {
      const item = { id: 1, type: "article", title: "", site: feed.name, creator: null };
      if (feed.about === "news" && !feed.learner) assert.equal(classify(item, new Set())[1], "news", `${lang} ${feed.name}`);
      else if (!/news|nachrichten|ニュース/i.test(feed.name)) assert.notEqual(classify(item, new Set())[1], "news", `${lang} ${feed.name}`);
    }
  }
});
