// The phone finds new videos and articles, and searches, by itself (docs/PEERS.md, phase C). What the computer also
// works out is checked against its answers: tests/fixtures/discovery-cases.json, written by `lingo phone export`.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test } from "node:test";

import { DISCOVERY } from "../src/generated/discovery.ts";
import { answer } from "../src/local/api.ts";
import { analyseItem, applyRanks } from "../src/local/content-routes.ts";
import type { LocalDb } from "../src/local/db.ts";
import { looksLike, otherLanguageTitle, titleInAnother, titleKey } from "../src/local/detect.ts";
import { pace, POOL_TARGET, prune, queriesFor, searchOver } from "../src/local/discover.ts";
import { pageEntries, parseFeed } from "../src/local/documents.ts";
import { siteName } from "../src/local/web-sources.ts";
import { storePack } from "../src/local/packs.ts";
import { handles, putSetting, setting, type Context } from "../src/local/router.ts";
import { normalizeUrl, parseNews } from "../src/local/web-search.ts";
import { addGerman, phone, ROOT } from "./helpers.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const CASES = JSON.parse(readFileSync(join(ROOT, "frontend", "tests", "fixtures", "discovery-cases.json"), "utf-8")) as any;
const NOW = new Date("2026-12-22T10:00:00Z");
pace.ms = 0;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const call = (db: LocalDb, method: string, path: string, body: Record<string, unknown> | null = null, ctx: Context = {}): Promise<any> => {
  const url = new URL(path, "http://phone");
  return answer(db, method, url.pathname, url.searchParams, body, { now: () => NOW, alone: true, ...ctx });
};

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

test("titles in another language, the articles a page links to and site names come out as on the computer", () => {
  for (const c of CASES.another_language) assert.deepEqual(Object.keys(DISCOVERY.languages).filter((l) => titleInAnother(l, c.title)).sort(), [...c.for].sort(), c.title);
  for (const p of CASES.pages) assert.deepEqual(pageEntries(p.html, p.url, p.links), p.entries, p.url);
  for (const s of CASES.site_names) assert.equal(siteName(s.title, "site.example"), s.name, s.title);
});

type Reply = string | { status: number } | null;
/** The web as these tests see it (null: unreachable); returns what was asked for. */
function web(reply: (url: string, body: string) => Reply): string[] {
  const asked: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    asked.push(String(input));
    const page = reply(String(input), String(init?.body ?? ""));
    if (page === null) throw new TypeError("Failed to fetch");
    return typeof page === "string" ? new Response(page) : new Response("", { status: page.status });
  }) as typeof fetch;
  return asked;
}

const GERMAN = "Der Wald ist groß und die Bäume sind sehr alt. Wir gehen am Morgen mit den Kindern in den Wald, weil es dort ruhig ist.";
const ENGLISH = "The forest is large and the trees are very old. We go there in the morning with the children because it is quiet and you can hear birds.";
const page = (title: string, text = GERMAN) => `<title>${title}</title><article>${`<p>${text}</p>`.repeat(4)}</article>`;
const feed = (host: string, n: number) =>
  `<rss><channel>${Array.from({ length: n }, (_, i) => `<item><title>Artikel ${i}</title><link>https://${host}/${i}</link></item>`).join("")}</channel></rss>`;
const videoIds = (n: number, from = 0) => Array.from({ length: n }, (_, i) => `video${String(i + from).padStart(6, "0")}`);
const results = (ids: string[], length = "10:00") =>
  JSON.stringify({
    contents: ids.map((videoId, i) => ({
      videoWithContextRenderer: {
        videoId, headline: { runs: [{ text: `Ein Video ${videoId}` }] }, lengthText: { runs: [{ text: length }] },
        shortBylineText: { runs: [{ text: `Kanal ${i}`, navigationEndpoint: { browseEndpoint: { browseId: `UC${i}` } } }] },
      },
    })),
    more: { continuationCommand: { token: "NEXT" } },
  });
const player = (body: string) => {
  const id = (JSON.parse(body) as { videoId: string }).videoId;
  return JSON.stringify({
    playabilityStatus: { status: "OK" }, videoDetails: { title: `Ein Video ${id}`, author: `Kanal von ${id}`, lengthSeconds: "600" },
    captions: { playerCaptionsTracklistRenderer: { captionTracks: [{ baseUrl: `https://www.youtube.com/api/timedtext?v=${id}&lang=de`, languageCode: "de" }] } },
  });
};
const captions = (text: string) => JSON.stringify({ events: [{ tStartMs: 0, dDurationMs: 5000, segs: [{ utf8: text }] }] });

function german(): LocalDb {
  const db = phone();
  addGerman(db);
  const words = readFileSync(join(ROOT, "frontend", "public", "ranks", "de.txt"), "utf-8").trim().split("\n");
  storePack(db, "ranks", "de", "app", { words });
  return db;
}

test("searches, feeds, languages and titles come out as on the computer", () => {
  for (const c of CASES.queries) assert.deepEqual(queriesFor(c.lang, c.level, c.run, c.count), c.result, `${c.lang} run ${c.run}`);
  for (const c of CASES.feeds) assert.deepEqual(parseFeed(c.xml), c.entries);
  const codes = Object.keys(DISCOVERY.languages);
  for (const c of CASES.looks_like) assert.deepEqual(codes.filter((l) => looksLike(l, c.text)).sort(), [...c.in].sort(), c.text.slice(0, 40));
  for (const c of CASES.other_language) assert.deepEqual(codes.filter((l) => otherLanguageTitle(c.title, l)).sort(), [...c.for].sort(), c.title);
  for (const c of CASES.title_keys) assert.equal(titleKey(c.title), c.key);
  assert.throws(() => parseFeed("<html><body>Not found</body></html>"));
});

test("a search fills both lists: measured, in the language, once each, and not repeated", async () => {
  const db = german();
  const feeds = DISCOVERY.languages.de.feeds.filter((f) => !f.links); // feeds proper, not pages with a list of links
  const answers = (url: string, body: string): Reply => {
    if (url.includes("/search?")) return results(videoIds(12, body.includes("continuation") ? 12 : 0));
    if (url.includes("/player")) return player(body);
    if (url.includes("timedtext")) return captions(url.includes("video000001") ? ENGLISH : GERMAN);
    if (url === feeds[0].url) return feed("a.example", 5);
    if (url === feeds[1].url) return feed("b.example", 5);
    if (url === "https://a.example/1") return page("English", ENGLISH);
    return /https:\/\/[ab]\.example/.test(url) ? page("Im Wald") : { status: 404 };
  };
  web(answers);
  const started = await call(db, "POST", "/api/discover/top-up", { lang: "de" });
  assert.equal(started.queued, true);
  assert.equal(started.searching, true);
  assert.equal((await call(db, "POST", "/api/discover/top-up", { lang: "de", force: true })).reason, "already searching");
  await searchOver(db);
  const pool = await call(db, "GET", "/api/discover/pool?lang=de");
  assert.equal(pool.searching, false);
  assert.equal(pool.job.status, "done");
  const items = db.all<{ type: string; origin: string; status: string; band: string | null; meta: string; external_id: string }>(
    "SELECT ci.type, ci.origin, ci.status, cs.band, ci.metadata_json AS meta, ci.external_id FROM content_items ci LEFT JOIN content_scores cs ON cs.content_item_id = ci.id",
  );
  const videos = items.filter((i) => i.type === "youtube");
  assert.equal(videos.length, DISCOVERY.defaults.per_run - 1); // one was in English
  assert.ok(!videos.some((v) => v.external_id === "video000001"));
  assert.ok(items.filter((i) => i.type === "article").length >= 4);
  assert.ok(items.every((i) => i.origin === "scraper" && i.status === "candidate" && i.band !== null && JSON.parse(i.meta).found_on === "phone"));
  // subtitles aren't kept until you open the video
  assert.equal(db.value("SELECT COUNT(*) FROM transcripts"), 0);
  const run = (await call(db, "GET", "/api/discover/status")).runs[0];
  assert.equal(run.status, "partial"); // the feeds that answered 404 are named
  assert.ok(run.errors.length > 0);
  // shown as found, not as added by you
  const shown = await call(db, "GET", "/api/feed?lang=de&shelf=watch");
  assert.equal(shown.total, videos.length);
  assert.ok(shown.items.every((i: { reasons: string[] }) => i.reasons.every((r) => !r.includes("you added"))));
  // asked again at once: it waits; pressed: it runs, and what's known or was left out isn't fetched again
  assert.equal((await call(db, "POST", "/api/discover/top-up", { lang: "de" })).reason, "searched recently");
  const asked = web(answers);
  await call(db, "POST", "/api/discover/top-up", { lang: "de", force: true });
  await searchOver(db);
  assert.ok(!asked.includes("https://a.example/0") && !asked.includes("https://a.example/1"));
  assert.equal(db.value("SELECT COUNT(*) - COUNT(DISTINCT external_id) FROM content_items"), 0);
});

test("no internet, mobile data and the switch: what the phone does and says", async () => {
  const db = german();
  let asked = web(() => null);
  const offline = { internet: () => false };
  assert.equal((await call(db, "POST", "/api/discover/top-up", { lang: "de" }, offline)).reason, "no internet connection");
  await assert.rejects(call(db, "POST", "/api/discover/top-up", { lang: "de", force: true }, offline), /No internet connection/);
  const mobile = { mobileData: () => true };
  const waiting = await call(db, "POST", "/api/discover/top-up", { lang: "de" }, mobile);
  assert.deepEqual([waiting.reason, waiting.waiting_for_wifi], ["waiting for Wi-Fi", true]);
  await call(db, "PUT", "/api/discover/auto", { enabled: false });
  assert.equal((await call(db, "POST", "/api/discover/top-up", { lang: "de" })).reason, "automatic search is off");
  assert.deepEqual(asked, []);
  // Android thought there was a connection, and nothing could be reached: said, not passed off as "nothing found"
  asked = web(() => null);
  assert.equal((await call(db, "POST", "/api/discover/top-up", { lang: "de", force: true }, mobile)).queued, true);
  await searchOver(db);
  const { job } = await call(db, "GET", "/api/discover/status");
  assert.equal(job.status, "failed");
  assert.match(job.error, /No internet connection/);
  assert.ok(asked.length > 0);
});

test("YouTube asking for a pause gets one, longer each time; articles carry on", async () => {
  const db = german();
  const asked = web((url) => (url.includes("youtubei") ? { status: 429 } : url === DISCOVERY.languages.de.feeds.find((f) => !f.links)?.url ? feed("a.example", 3) : page("Im Wald")));
  await call(db, "POST", "/api/discover/run", { lang: "de" });
  await searchOver(db);
  assert.equal(asked.filter((u) => u.includes("youtubei")).length, 1);
  assert.equal(setting(db, "youtube.refusals", 0), 1);
  const pool = await call(db, "GET", "/api/discover/pool?lang=de");
  assert.equal(pool.youtube_refused, true);
  assert.ok(pool.pools.read > 0 || Number(db.value("SELECT COUNT(*) FROM content_items WHERE type = 'article'")) > 0);
  assert.equal((await call(db, "POST", "/api/discover/top-up", { lang: "de", force: true, shelf: "watch" })).queued ?? false, false);
  const later = { now: () => new Date(NOW.getTime() + 61 * 60_000) };
  assert.equal((await call(db, "GET", "/api/discover/pool?lang=de", null, later)).youtube_refused, false);
});

test("a site switched off isn't read, and an interrupted search doesn't block the next", async () => {
  const db = german();
  const sources = await call(db, "GET", "/api/sources?lang=de");
  assert.equal(sources.length, DISCOVERY.languages.de.feeds.length);
  await call(db, "PATCH", `/api/sources/${sources[0].id}`, { enabled: false });
  assert.equal((await call(db, "GET", "/api/sources?lang=de"))[0].enabled, false);
  db.run("INSERT INTO scrape_runs (language_code, status) VALUES ('de', 'running')");
  const asked = web(() => ({ status: 404 }));
  await call(db, "POST", "/api/discover/top-up", { lang: "de", force: true, shelf: "read" });
  await searchOver(db);
  assert.ok(!asked.includes(sources[0].target) && asked.includes(sources[1].target));
  assert.equal(db.value("SELECT COUNT(*) FROM scrape_runs WHERE status = 'running'"), 0);
});

test("the day's first opening refreshes once, and only when the computer isn't there to do it", async () => {
  const db = german();
  web(() => null);
  assert.equal((await call(db, "POST", "/api/discover/daily", { lang: "de" })).ran, true);
  await searchOver(db);
  assert.equal((await call(db, "POST", "/api/discover/daily", { lang: "de" })).ran, false);
  for (const [method, path] of [["GET", "/api/discover/pool"], ["POST", "/api/discover/top-up"], ["POST", "/api/search"], ["GET", "/api/sources"]]) {
    assert.equal(handles(method, path), false);
    assert.equal(handles(method, path, { offline: true }), true);
    assert.equal(handles(method, path, { alone: true }), true);
  }
});

test("old finds nobody opened go; saved, opened and other devices' stay", () => {
  const db = german();
  const add = (name: string, days: number, meta: Record<string, unknown>, opened = false) =>
    db.run(
      "INSERT INTO content_items (language_code, type, title, origin, source, external_id, status, metadata_json, added_at, last_opened_at) " +
        "VALUES ('de', 'article', ?, 'scraper', 'web', ?, 'candidate', ?, ?, ?)",
      [name, name, JSON.stringify(meta), new Date(NOW.getTime() - days * 86_400_000).toISOString(), opened ? NOW.toISOString() : null],
    );
  add("old", 31, { found_on: "phone" });
  add("new", 29, { found_on: "phone" });
  add("saved", 200, { found_on: "phone", saved_at: "2026-01-01" });
  add("opened", 200, { found_on: "phone" }, true);
  add("computer's", 200, {});
  assert.equal(prune(db, "de", NOW), 1);
  assert.equal(db.value("SELECT COUNT(*) FROM content_items WHERE title = 'old'"), 0);
});

test("a text added before the frequency list was there gets its level once it is", () => {
  const db = phone();
  addGerman(db);
  const id = db.run("INSERT INTO content_items (language_code, type, title, origin, source) VALUES ('de', 'text', 'Wald', 'user_added', 'paste')").lastId;
  analyseItem(db, id, [GERMAN]);
  assert.equal(db.value("SELECT COUNT(*) FROM content_scores"), 0);
  storePack(db, "ranks", "de", "app", { words: readFileSync(join(ROOT, "frontend", "public", "ranks", "de.txt"), "utf-8").trim().split("\n") });
  applyRanks(db, "de");
  const coverage = Number(db.value("SELECT coverage FROM content_scores WHERE content_item_id = ?", [id]));
  assert.ok(coverage > 0 && coverage <= 1);
});

const settle = async (db: LocalDb, id: string) => {
  for (let i = 0; i < 200; i++) {
    const state = await call(db, "GET", `/api/search/${id}`);
    if (!state.running && !state.pending) return state;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("the search never settled");
};

test("searching for videos: every result stays, the first ones get their level, more come on scrolling", async () => {
  const db = german();
  web((url, body) => {
    if (url.includes("/search?")) return results(videoIds(12, body.includes("continuation") ? 12 : 0));
    if (url.includes("/player")) return player(body);
    return captions(url.includes("video000002") ? ENGLISH : GERMAN);
  });
  const first = await call(db, "POST", "/api/search", { lang: "de", kind: "video", q: "  der   Wald " });
  assert.equal(first.query, "der Wald");
  const state = await settle(db, first.id);
  assert.equal(state.results.length, 12);
  assert.equal(state.results.filter((r: { state: string }) => r.state === "ready").length, 7);
  assert.equal(state.results[2].state, "other_language");
  assert.equal(state.results[11].state, "unchecked");
  assert.equal(state.results[11].item, null); // nothing added until you open it
  assert.ok(state.results[0].item.coverage > 0);
  assert.equal((await call(db, "POST", "/api/search", { lang: "de", kind: "video", q: "der wald" })).id, first.id);
  await call(db, "POST", `/api/search/${first.id}/more`);
  assert.equal((await settle(db, first.id)).results.length, 24);
  await assert.rejects(call(db, "GET", "/api/search/gone"), /expired/);
});

const NEWS = `<rss><channel><item><title>Wald &amp;amp; Wiese</title><link>http://www.bing.com/news/apiclick.aspx?ref=x&amp;url=https%3a%2f%2fwww.zeitung.example%2fwald%3futm_source%3dbing&amp;c=1</link><description>Ein Bericht</description><News:Source>Zeitung</News:Source></item></channel></rss>`;

test("searching for articles: one place failing leaves the others, the same address shows once", async () => {
  const db = german();
  web((url) => (url.includes("bing.com") ? NEWS : url.includes("wikipedia.org") || url.includes("klexikon") ? null : page("Wald")));
  const { id } = await call(db, "POST", "/api/search", { lang: "de", kind: "article", q: "Wald" });
  const state = await settle(db, id);
  const by = Object.fromEntries(state.providers.map((p: { name: string }) => [p.name, p]));
  assert.equal(by.wikipedia.state, "failed");
  assert.match(by.wikipedia.error, /internet connection/);
  assert.equal(state.results.length, 1);
  assert.deepEqual([state.results[0].title, state.results[0].site, state.results[0].state], ["Wald & Wiese", "Zeitung", "ready"]);
  assert.equal(state.results[0].item.site, "Zeitung");
  assert.equal(normalizeUrl("https://www.zeitung.example/wald/?utm_source=bing"), normalizeUrl("http://zeitung.example/wald"));
  assert.throws(() => parseNews("<!DOCTYPE html><html></html>"));
});

test("the phone's lists aim for fewer than the computer's, and a full one is left alone", async () => {
  const db = german();
  assert.ok(POOL_TARGET.watch < 150);
  const asked = web(() => null);
  for (const [type, n] of [["youtube", POOL_TARGET.watch], ["article", POOL_TARGET.read]] as const) {
    for (let i = 0; i < n; i++) {
      const id = db.run(
        "INSERT INTO content_items (language_code, type, title, origin, source, external_id, status) VALUES ('de', ?, ?, 'scraper', 'x', ?, 'candidate')",
        [type, `${type} ${i}`, `${type}${i}`],
      ).lastId;
      db.run("INSERT INTO content_scores (content_item_id, profile_version, coverage, expected_unknown, i1_score, band) VALUES (?, 1, 0.95, 5, 0.9, 'i_plus_1')", [id]);
    }
  }
  putSetting(db, "discover.auto", true);
  assert.equal((await call(db, "POST", "/api/discover/top-up", { lang: "de" })).reason, "enough suggestions");
  assert.deepEqual(asked, []);
});
