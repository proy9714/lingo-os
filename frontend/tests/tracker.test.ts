// A history CSV read by the phone itself (src/local/tracker.ts): the same rows, rules and names as the computer's importer
// (backend/tests/test_tracker_import.py, test_starting_point.py). Nothing here uses the network.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, test } from "node:test";

import { answer } from "../src/local/api.ts";
import { countMissing, missing, receive, versions } from "../src/local/changelog.ts";
import type { LocalDb } from "../src/local/db.ts";
import { pace } from "../src/local/discover.ts";
import type { Context } from "../src/local/router.ts";
import { analysisOver, parseCsv } from "../src/local/tracker.ts";
import { addGerman, phone } from "./helpers.ts";

const TRACKER = readFileSync(new URL("../../backend/tests/fixtures/tracker/immersion_log_de.csv", import.meta.url), "utf-8");
const SIMPLE =
  "date,title,minutes,url,channel,category\n" +
  "2026-03-01,Street interviews,18,https://www.youtube.com/watch?v=abcdefghijk,Easy German,video\n" +
  "2026-03-02,Podcast episode 12,35,,,podcast\n" +
  "02.03.2026,A chapter of a book,1h 10m,,,reading\n" +
  "not a date,Broken row,10,,,video\n";
pace.ms = 0;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const call = (db: LocalDb, method: string, path: string, body: Record<string, unknown> | null = null, ctx: Context = {}): Promise<any> => {
  const url = new URL(path, "http://phone");
  return answer(db, method, url.pathname, url.searchParams, body, { now: () => new Date("2026-12-22T10:00:00Z"), alone: true, mobileData: () => true, ...ctx });
};
const send = (db: LocalDb, text: string, name = "log.csv", ctx: Context = {}) => call(db, "POST", "/api/languages/de/history", { name, text }, ctx);
const german = () => {
  const db = phone();
  addGerman(db);
  return db;
};
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

test("the tracker's own file: rows, dates and a double entry as on the computer", async () => {
  const db = german();
  const report = await send(db, TRACKER);
  assert.deepEqual(
    [report.format, report.status, report.rows, report.imported, report.duplicates, report.errors, report.videos, report.analysis_job],
    ["immersion-tracker", "imported", 7, 6, 1, [], 2, null],
  );
  const sessions = new Map(db.rows("SELECT external_ref, title, notes, started_at, active_seconds, is_baseline, client_uuid FROM activity_sessions").map((r) => [r[0], r]));
  assert.equal(sessions.get("a1")![5], 1);
  assert.deepEqual(sessions.get("a5")!.slice(1, 3), ["Listening session", "https://www.youtube.com/watch_videos?video_ids=abc%2Cdef"]);
  assert.equal(sessions.get("a6")![3], new Date(2026, 7, 24, 0, 0, 0).toISOString()); // began before midnight: counted on its day
  assert.equal(sessions.get("a7")![3], new Date(2026, 7, 26, 12, 0, 0).toISOString()); // logged days later: noon
  assert.equal(sessions.get("a2")![6], "import:a2");
  assert.deepEqual(db.rows("SELECT status, origin FROM content_items WHERE external_id = 'vid00000002'"), [["finished", "csv_import"]]);

  // the same file, then the file grown by a row
  assert.equal((await send(db, TRACKER)).status, "unchanged");
  const grown = await send(db, `${TRACKER.trimEnd()}\na8,session,reading,2026-09-01,,,Book,,900,15m,2026-09-01 20:00:00\n`);
  assert.deepEqual([grown.imported, grown.already_present, grown.duplicates], [1, 5 + 1, 1]);

  // the double entry is asked about once, and counted when you say so
  assert.deepEqual((await call(db, "GET", "/api/imports/tracker/flags")).map((f: { entry_id: string }) => f.entry_id), ["a3"]);
  await call(db, "POST", "/api/imports/tracker/flags/a3/count");
  assert.deepEqual(await call(db, "GET", "/api/imports/tracker/flags"), []);
  assert.equal(db.value("SELECT COUNT(*) FROM activity_sessions"), 8);
  await assert.rejects(call(db, "POST", "/api/imports/tracker/flags/nope/count"), { status: 404 });
});

test("a simple list: dates and times as people write them", async () => {
  const db = german();
  const report = await send(db, SIMPLE, "my-history.csv");
  assert.deepEqual([report.format, report.rows, report.imported, report.videos, report.time_only_rows], ["simple", 4, 3, 1, 2]);
  assert.match(report.errors.join(), /^row 5: can't read the date 'not a date'/);
  assert.equal(db.value("SELECT SUM(active_seconds) FROM activity_sessions"), (18 + 35 + 70) * 60);
  // sha1("2026-03-01|Street interviews|https://www.youtube.com/watch?v=abcdefghijk|1080|2"), as Python names it
  assert.ok(db.value("SELECT 1 FROM activity_sessions WHERE external_ref = 'csv-b3b55492d44aa90c'"));
  const history = await call(db, "GET", "/api/languages/de/history");
  assert.deepEqual([history.imports[0].file, history.imports[0].imported, history.videos.watched, history.videos.waiting], ["my-history.csv", 3, 1, 1]);
});

test("a file that can't be read says why", async () => {
  const db = german();
  await assert.rejects(send(db, ""), { status: 422, message: "The file has no rows." });
  await assert.rejects(send(db, "a,b\n1,2\n"), { status: 422, message: /at least a date column/ });
  await assert.rejects(send(db, "date,title,minutes\nsoon,x,5\n"), { status: 422, message: /No row could be read. row 2/ });
  await assert.rejects(call(db, "POST", "/api/languages/xx/history", { text: SIMPLE }), { status: 404 });
  assert.equal(db.value("SELECT COUNT(*) FROM activity_sessions"), 0);
});

test("quotes, semicolons, a byte order mark and Windows line ends", () => {
  assert.deepEqual(parseCsv('\ufeffdate;title;minutes\r\n2026-01-01;"One; ""two""\nthree";5\r\n\r\n'), [
    { date: "2026-01-01", title: 'One; "two"\nthree', minutes: "5" },
  ]);
});

test("imported on two devices: counted once after they sync, also beside an older import", async () => {
  const [a, b] = [german(), german()];
  await send(a, TRACKER);
  await send(b, TRACKER);
  // b's first row came from an older version, under a random name
  b.run("UPDATE activity_sessions SET client_uuid = 'old-random-name' WHERE external_ref = 'a4'");
  const sync = (from: LocalDb, to: LocalDb) => {
    const known = versions(to);
    if (countMissing(from, known)) receive(to, missing(from, known, 10_000).entries);
  };
  sync(a, b);
  sync(b, a);
  for (const db of [a, b]) {
    assert.equal(db.value("SELECT COUNT(*) FROM activity_sessions"), 6);
    assert.equal(db.value("SELECT COUNT(*) FROM content_items"), 2);
  }
});

test("the words of the imported videos: a refusal stops it with a message, not an endless wait", async () => {
  const db = german();
  let asked = 0;
  globalThis.fetch = (async () => {
    asked += 1;
    return new Response("{}", { status: 429 });
  }) as typeof fetch;
  const report = await send(db, TRACKER, "log.csv", { mobileData: () => false });
  assert.equal(typeof report.analysis_job, "number");
  await analysisOver(db);
  const { job, videos } = await call(db, "GET", "/api/languages/de/history");
  assert.equal(job.status, "failed");
  assert.ok(job.error);
  assert.equal(videos.waiting, 2);
  assert.ok(asked <= 3);
  await assert.rejects(call(db, "POST", "/api/content/history/fetch", { lang: "de" }), { status: 503 });
});
