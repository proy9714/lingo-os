// What the phone finds by itself on the open web, and its wider search for reading and podcasts.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test } from "node:test";

import { answer } from "../src/local/api.ts";
import type { LocalDb } from "../src/local/db.ts";
import { extractArticle } from "../src/local/documents.ts";
import { storePack } from "../src/local/packs.ts";
import { exploreShows, sources } from "../src/local/podcast-extras.ts";
import { namedFit } from "../src/local/ranking.ts";
import { parseQuery } from "../src/local/web-search.ts";
import { allowed, answered, followable, followed, hunt, inspect, isPublic, resting, tend, type Tally } from "../src/local/web-sources.ts";
import { addGerman, phone, ROOT } from "./helpers.ts";

const NOW = new Date("2026-12-22T10:00:00Z");
const DAY = 86_400_000;
const CASES = JSON.parse(readFileSync(join(ROOT, "frontend", "tests", "fixtures", "ranking-cases.json"), "utf-8")) as {
  named: { lang: string; title: string; yours: [string, string] | null; fit: number }[];
};
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const call = (db: LocalDb, method: string, path: string, body: Record<string, unknown> | null = null): Promise<any> => {
  const url = new URL(path, "http://phone");
  return answer(db, method, url.pathname, url.searchParams, body, { now: () => NOW, alone: true });
};
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  sources.directory = undefined;
});
function web(reply: (url: string) => string | null): string[] {
  const asked: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    asked.push(String(input));
    const page = reply(String(input));
    return page === null ? new Response("", { status: 404 }) : new Response(page);
  }) as typeof fetch;
  return asked;
}
function german(): LocalDb {
  const db = phone();
  addGerman(db);
  storePack(db, "ranks", "de", "app", { words: readFileSync(join(ROOT, "frontend", "public", "ranks", "de.txt"), "utf-8").trim().split("\n") });
  return db;
}
const TITLES = ["Der Wald ist im Winter ganz still und schön", "Warum die Bäume so alt werden können", "Ein Tag auf dem Markt mit der Familie", "Was wir über das Wetter noch nicht wissen"];
const rss = (daysOld = 1, titles = TITLES) =>
  `<rss><channel><title>Mein Blog</title>${titles.map((t, n) => `<item><title>${t}</title><link>https://blog.example.de/${n}</link><pubDate>${new Date(NOW.getTime() - daysOld * DAY).toUTCString()}</pubDate></item>`).join("")}</channel></rss>`;
const FRONT = '<link rel="alternate" type="application/rss+xml" title="Kommentare" href="/comments/feed"><link rel="alternate" type="application/rss+xml" href="/feed">';

test("robots.txt is kept to, and only public addresses are asked for", () => {
  const robots = "User-agent: *\nDisallow: /search\nAllow: /search/about\n\nUser-agent: BadBot\nDisallow: /";
  assert.deepEqual(["/a", "/search?q=1", "/search/about"].map((p) => allowed(robots, `https://x.example.de${p}`)), [true, false, true]);
  assert.equal(allowed("User-agent: LingoOS\nDisallow: /\n\nUser-agent: *\nDisallow:", "https://x.example.de/"), false);
  assert.deepEqual(["http://192.168.1.1/", "http://localhost:8787/", "http://nas.local/", "https://zeit.de/"].map(isPublic), [false, false, false, true]);
  assert.deepEqual(["https://m.youtube.com/a", "https://blog.example.de/a"].map(followable), [false, true]);
});

test("a site that came up is tried out, retired when it never fits, and given another chance later", async () => {
  const db = german();
  web((url) => ({ "https://blog.example.de/": FRONT, "https://blog.example.de/feed": rss() })[url] ?? null);
  assert.deepEqual(await hunt(db, "de", [], ["https://blog.example.de/artikel"], NOW, () => true), ["Mein Blog"]);
  assert.deepEqual(await hunt(db, "de", [], ["https://blog.example.de/anderer"], NOW, () => true), []);
  assert.deepEqual(followed(db, "de").map((f) => f.url), ["https://blog.example.de/feed"]);
  const listed = await call(db, "GET", "/api/sources?lang=de");
  assert.ok(listed.some((s: { name: string; origin: string }) => s.name === "Mein Blog" && s.origin === "discovered"));

  const tallies: Record<string, Tally> = { "https://blog.example.de/feed": { tried: 20, kept: 0 } };
  tend(db, "de", tallies, NOW);
  assert.equal(followed(db, "de").length, 0);
  tend(db, "de", tallies, new Date(NOW.getTime() + 61 * DAY));
  assert.equal(followed(db, "de").length, 1);

  web((url) => ({ "https://alt.example.de/": FRONT, "https://alt.example.de/feed": rss(200) })[url] ?? null);
  assert.equal(await inspect("de", "https://alt.example.de/x", NOW), null); // it has stopped
});

test("a site without a feed is followed by its front page, and dropped when you keep putting its articles away", async () => {
  const db = german();
  const page = `<html><body>${[...TITLES, ...TITLES].map((t, n) => `<a href="/${n}-ein-tag-im-wald.html">${t} und noch mehr davon</a>`).join("")}</body></html>`;
  web((url) => (url === "https://leicht.example.de/" ? page : null));
  assert.deepEqual(await hunt(db, "de", [], ["https://leicht.example.de/a"], NOW, () => true), ["leicht.example.de"]);
  tend(db, "de", {}, NOW);
  assert.equal(followed(db, "de").length, 1);
  for (let n = 0; n < 3; n++) {
    db.run("INSERT INTO content_items (language_code, type, title, origin, source, external_id, status, metadata_json) VALUES ('de', 'article', ?, 'scraper', 'web', ?, 'dismissed', ?)",
      [`Text ${n}`, `t${n}`, JSON.stringify({ discovered_via: "feed: leicht.example.de" })]);
  }
  tend(db, "de", {}, NOW);
  assert.equal(followed(db, "de").length, 0);
});

test("a story in three languages keeps its own", () => {
  const line = (de: string, en: string) => `<div class="level1-txt def"><h3>${de}</h3></div><div class="level1-txt l1"><h3>${en}</h3></div>`;
  const page = `<h1><span class="def">Gefühle</span><span class="l1">Feelings</span></h1>${line("Ich bin froh.", "I am happy.")}${line("Ich bin müde.", "I am tired.")}${line("Ich lache.", "I laugh.")}`;
  const story = extractArticle(page, "https://www.storybookscanada.ca/stories/de/0001/");
  assert.deepEqual([story.title, story.paragraphs], ["Gefühle", ["Ich bin froh.", "Ich bin müde.", "Ich lache."]]);
});

test("a feed that stops answering rests", () => {
  const tally: Tally = { tried: 0, kept: 0 };
  for (let n = 0; n < 3; n++) answered(tally, false, NOW);
  assert.equal(resting(tally, NOW), true);
  answered(tally, true, NOW);
  assert.equal(resting(tally, NOW), false);
});

test("a level named in a title counts as on the computer", () => {
  for (const c of CASES.named) assert.equal(namedFit(c.lang, c.title, null, c.yours), c.fit, `${c.title} ${c.yours}`);
});

test("what you type can hold phrases, exclusions and a site", () => {
  const ask = parseQuery('Reise "im Winter" -Ski site:https://www.zeit.de/');
  assert.deepEqual(ask, { words: "Reise im Winter", full: '"im winter" Reise -ski', exact: ["im winter"], without: ["ski"], site: "zeit.de" });
  assert.equal(parseQuery("Bus-Reise").words, "Bus-Reise");
});

const results = (feed: string) =>
  JSON.stringify({ results: [{ feedUrl: feed, episodeUrl: "https://cdn.example.de/1.mp3", episodeGuid: "g1", trackName: "Deutsch lernen B1: im Wald", collectionName: "Neue Show",
    artistName: "Team", releaseDate: new Date(NOW.getTime() - DAY).toISOString(), trackTimeMillis: 600_000 }] });
const SHOW = `<rss xmlns:itunes="x"><channel><title>Neue Show</title><language>de</language><description>Deutsch lernen B1</description><item><title>Deutsch lernen B1: im Wald</title><guid>g1</guid>
  <pubDate>${new Date(NOW.getTime() - DAY).toUTCString()}</pubDate><itunes:duration>600</itunes:duration><enclosure url="https://cdn.example.de/1.mp3" type="audio/mpeg" length="5"/></item></channel></rss>`;

test("podcast search gives episodes and shows, in the language's own word, and an episode opens without following", async () => {
  const db = german();
  const asked = web((url) =>
    url.includes("en.wikipedia.org") ? JSON.stringify({ query: { pages: [{ langlinks: [{ title: "Vulkan (Berg)" }] }] } })
      : url.includes("podcastEpisode") ? results("https://neu.example.de/f") : url === "https://neu.example.de/f" ? SHOW : null);
  sources.directory = async () => [{ collectionName: "Neue Show", feedUrl: "https://neu.example.de/f", artistName: "Team" }];
  let state = await call(db, "POST", "/api/search", { lang: "de", kind: "podcast", q: "volcano" });
  for (let n = 0; n < 100 && (state.running || state.pending); n++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    state = await call(db, "GET", `/api/search/${state.id}`);
  }
  assert.equal(state.also_searched, "Vulkan");
  assert.ok(asked.some((u) => u.includes("podcastEpisode") && u.includes("term=Vulkan")));
  const episode = state.results.find((r: { guid: string | null }) => r.guid);
  assert.deepEqual([state.results.length, episode.state, episode.level.named], [2, "ready", "B1"]);
  const item = await call(db, "POST", "/api/podcasts/episode", { lang: "de", feed_url: episode.feed_url, guid: "g1" });
  assert.equal(item.type, "podcast_episode");
  assert.equal(db.value("SELECT subscribed FROM collections"), 0);
});

test("new episodes of shows you don't follow turn up by themselves, once a day", async () => {
  const db = german();
  web((url) => (url.includes("podcastEpisode") ? results("https://neu.example.de/f") : url === "https://neu.example.de/f" ? SHOW : null));
  sources.directory = async () => [];
  const ctx = { now: () => NOW, alone: true };
  assert.equal(await exploreShows(db, "de", { ...ctx, mobileData: () => true }), 0); // not on a data plan
  assert.equal(await exploreShows(db, "de", ctx), 1);
  assert.equal(await exploreShows(db, "de", ctx), 0);
  assert.equal(db.value("SELECT status FROM content_items WHERE type = 'podcast_episode'"), "candidate");
});
