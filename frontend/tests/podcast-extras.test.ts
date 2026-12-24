// Podcasts on a phone used alone (docs/PEERS.md): levels from the publishers' transcripts, and new shows to try.
// Nothing is asked of the network: fetch answers from the made-up pages below.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test } from "node:test";

import { PODCAST_DIRECTORY } from "../src/generated/podcasts.ts";
import { answer } from "../src/local/api.ts";
import type { LocalDb } from "../src/local/db.ts";
import { parsePodcast } from "../src/local/documents.ts";
import { sources, textLevel } from "../src/local/podcast-extras.ts";
import { inOrder, parseTranscript } from "../src/local/podcast-transcripts.ts";
import { levelLabel, levelOffset, namedLevel } from "../src/local/podcasts.ts";
import { storePack } from "../src/local/packs.ts";
import { addGerman, phone, ROOT } from "./helpers.ts";

const call = (db: LocalDb, method: string, path: string, body: Record<string, unknown> | null = null, ctx = {}) => {
  const url = new URL(path, "http://phone");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return answer(db, method, url.pathname, url.searchParams, body, { alone: true, offline: true, ...ctx }) as Promise<any>;
};

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  sources.directory = undefined;
});
function pages(map: Record<string, string>): string[] {
  const asked: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    asked.push(url);
    return new Response(map[url] ?? "", { status: url in map ? 200 : 404 });
  }) as typeof fetch;
  return asked;
}

const LINE = "Das Wetter ist heute schön und die Kinder spielen im Park.";
const VTT = `WEBVTT\n\n${Array.from({ length: 10 }, (_, n) => `00:00:0${n}.000 --> 00:00:0${n}.900\n<v Anna>${LINE} ${n}`).join("\n\n")}`;
const ENGLISH = VTT.replaceAll(LINE, "This is what we are going to talk about for the next few minutes, and that is all.");

function feed(name: string, opts: { title?: string; about?: string; episodes?: number; transcript?: string; language?: string } = {}): string {
  const count = opts.episodes ?? 3;
  const items = Array.from({ length: count }, (_, i) => count - i).map((n) =>
    `<item><title>Folge ${n}</title><guid>https://${name}.example/${n}</guid><pubDate>Mon, 0${n} Nov 2026 06:00:00 +0000</pubDate>` +
    `<enclosure url="https://${name}.example/${n}.mp3" type="audio/mpeg" length="1000"/><itunes:duration>600</itunes:duration>` +
    (opts.transcript && n === count ? `<podcast:transcript url="${opts.transcript}" type="text/vtt" />` : "") + "</item>").join("");
  return `<rss><channel><title>${opts.title ?? name}</title><itunes:author>${name}</itunes:author><language>${opts.language ?? "de"}</language>` +
    `<description>${opts.about ?? ""}</description>${items}</channel></rss>`;
}

function german(level: string | null = "B1"): LocalDb {
  const db = phone();
  addGerman(db);
  storePack(db, "ranks", "de", "app", { words: readFileSync(join(ROOT, "frontend", "public", "ranks", "de.txt"), "utf-8").trim().split("\n") });
  if (level) {
    db.run("INSERT INTO proficiency_profiles (language_code, version, vocab_r50, vocab_k, est_vocab_size, est_level, level_confidence) VALUES ('de', 1, 3000, 1.5, 3000, ?, 0.5)", [level]);
  }
  return db;
}

test("the levels shows name are read as on the computer", () => {
  const cases = JSON.parse(readFileSync(join(ROOT, "frontend", "tests", "fixtures", "podcast-cases.json"), "utf-8")).levels;
  assert.ok(cases.length > 8);
  for (const c of cases) {
    const named = namedLevel(c.lang, c.title, c.author, c.description, c.episode);
    assert.equal(levelLabel(named), c.label, c.title);
    assert.deepEqual([null, "A1", "B1", "C2"].map((yours) => levelOffset(named, yours)), c.offsets, c.title);
  }
});

test("a transcript is read in each form publishers use", () => {
  const vtt = parseTranscript(VTT)!;
  assert.equal(vtt.cues.length, 10);
  assert.deepEqual(vtt.cues[1], { start_ms: 1000, end_ms: 1900, text: `${LINE} 1` });
  const srt = parseTranscript(Array.from({ length: 6 }, (_, n) => `${n + 1}\r\n00:01:0${n},500 --> 00:01:0${n},900\r\nZeile ${n}`).join("\r\n\r\n"))!;
  assert.equal(srt.cues.length, 6);
  assert.equal(srt.cues[0].start_ms, 60_500);

  const words = "Das ist gut. ".repeat(6).trim().split(" ").map((body, n) => ({ startTime: n / 2, endTime: n / 2 + 0.4, body }));
  assert.deepEqual(parseTranscript(JSON.stringify({ version: "1.0.0", segments: words }))!.cues.slice(0, 2), [
    { start_ms: 0, end_ms: 1400, text: "Das ist gut." }, { start_ms: 1500, end_ms: 2900, text: "Das ist gut." },
  ]);
  const plain = parseTranscript(Array.from({ length: 8 }, (_, n) => `00:0${n}:00 Speaker 1: ${LINE}`).join("\n"))!;
  assert.deepEqual([plain.cues.length, plain.lines[0]], [0, LINE]); // no timings to follow, enough for the level
  const html = parseTranscript(`<cite>Anna:</cite><time>0:01</time>${Array.from({ length: 8 }, () => `<p>${LINE}</p>`).join("")}<script>alert(1)</script>`)!;
  assert.deepEqual([html.lines.length, html.lines[7]], [8, LINE]);
  for (const nothing of ["", "Transcript coming soon", "{broken", "[]", "WEBVTT"]) assert.equal(parseTranscript(nothing), null);
  assert.deepEqual(inOrder([["https://x/a", "text/html"], ["https://x/b.vtt", ""], ["https://x/c", "application/json"]]), ["https://x/b.vtt", "https://x/c", "https://x/a"]);
});

test("only web addresses count as a feed's transcripts", () => {
  const xml = feed("a", { transcript: "https://a.example/t.vtt?x=1&amp;y=2" }).replace("</item>", '<podcast:transcript url="javascript:alert(1)" type="text/vtt"/></item>');
  assert.deepEqual(parsePodcast(xml).episodes[0].transcripts, [["https://a.example/t.vtt?x=1&y=2", "text/vtt"]]);
});

test("a followed show's transcript is measured, its other episodes estimated from it, all marked for what they are", async () => {
  const db = german();
  const asked = pages({ "https://gut.example/f": feed("gut", { transcript: "https://gut.example/t.vtt" }), "https://gut.example/t.vtt": VTT });
  const show = await call(db, "POST", "/api/podcasts/subscribe", { lang: "de", feed_url: "https://gut.example/f" });
  assert.equal(asked.length, 1); // following stays quick
  const listed = () => call(db, "GET", `/api/podcasts/${show.id}/episodes`).then((d) => d.items);
  assert.deepEqual((await listed()).map((i: { band: unknown }) => i.band), [null, null, null]); // nothing known, nothing shown

  assert.equal((await call(db, "POST", "/api/podcasts/refresh", { lang: "de" }, { mobileData: () => true })).measured, 0); // not on a data plan
  assert.equal((await call(db, "POST", "/api/podcasts/refresh", { lang: "de" })).measured, 1);
  const [first, second] = await listed();
  assert.equal(Boolean(first.estimated), false);
  assert.ok(first.coverage > 0.5 && first.band);
  assert.deepEqual([Boolean(second.estimated), second.metadata.level_from, second.metadata.level_basis], [true, "show", "channel1"]);
  assert.equal(db.value("SELECT COUNT(*) FROM transcript_cues"), 0); // the lines come when it's opened
  assert.equal((await call(db, "POST", "/api/podcasts/refresh", { lang: "de" })).measured, 0); // once

  const { items } = await call(db, "GET", "/api/feed?lang=de&shelf=listen");
  const estimate = items.find((i: { id: number }) => i.id === second.id);
  assert.ok(estimate.reasons.includes("level estimated from the show's other episodes"));

  const opened = await call(db, "GET", `/api/content/${first.id}/transcript`);
  assert.equal(opened.cues.length, 10);
  assert.ok(opened.cues[0].tokens.length);
  const kept = await call(db, "GET", `/api/podcasts/episode/${first.id}/pack`);
  assert.deepEqual([kept.url, kept.bytes, kept.mime], ["https://gut.example/3.mp3", 1000, "audio/mpeg"]);
});

test("a transcript that's missing or a translation gives no level and isn't fetched again", async () => {
  const db = german();
  const asked = pages({
    "https://a.example/f": feed("a", { transcript: "https://a.example/t.vtt" }), "https://a.example/t.vtt": ENGLISH,
    "https://b.example/f": feed("b", { transcript: "https://b.example/gone.vtt" }),
  });
  for (const name of ["a", "b"]) await call(db, "POST", "/api/podcasts/subscribe", { lang: "de", feed_url: `https://${name}.example/f` });
  assert.equal((await call(db, "POST", "/api/podcasts/refresh", { lang: "de" })).measured, 0);
  const before = asked.length;
  await call(db, "POST", "/api/podcasts/refresh", { lang: "de" });
  assert.equal(asked.length, before);
  assert.equal(db.value("SELECT COUNT(*) FROM content_scores"), 0);
  const { items } = await call(db, "GET", "/api/feed?lang=de&shelf=listen");
  assert.ok(items.length && items.every((i: { band: unknown; reasons: string[] }) => i.band === null && i.reasons.includes("level not measured yet")));
});

test("the level a show names stands in, measured against yours", async () => {
  const db = german("B1");
  pages({ "https://x.example/f": feed("x", { title: "Deutsch lernen B1" }), "https://y.example/f": feed("y", { title: "Deutsch lernen C2" }) });
  const bands: unknown[] = [];
  for (const name of ["x", "y"]) {
    const show = await call(db, "POST", "/api/podcasts/subscribe", { lang: "de", feed_url: `https://${name}.example/f` });
    const { items } = await call(db, "GET", `/api/podcasts/${show.id}/episodes`);
    bands.push(items[0].band, Boolean(items[0].estimated), items[0].metadata.level_named);
  }
  assert.deepEqual(bands, ["i_plus_1", true, "B1", "too_hard", true, "C2"]);
});

const NAMES = ["gut", "b1", "c2", "news", "franz", "gone"];
const SHOWS = {
  "https://gut.example/f": feed("gut", { transcript: "https://gut.example/t.vtt" }), "https://gut.example/t.vtt": VTT,
  "https://b1.example/f": feed("b1", { title: "Deutsch lernen B1" }), "https://c2.example/f": feed("c2", { title: "Deutsch lernen C2" }),
  "https://news.example/f": feed("news"), "https://franz.example/f": feed("franz", { language: "fr" }),
};
const directory = (names = NAMES) => {
  let asked = 0;
  sources.directory = async () => {
    asked += 1;
    return names.map((n) => ({ collectionName: n, artistName: n, feedUrl: `https://${n}.example/f`, primaryGenreName: n }));
  };
  return () => asked;
};

test("shows to try: at your level, each with an episode, kept for days, without what you turned down or heard", async () => {
  const db = german("B1");
  pages(SHOWS);
  const asked = directory();
  assert.ok((await call(db, "GET", "/api/podcasts/suggestions?lang=de")).due);
  assert.equal(asked(), 0); // looking at them asks nothing
  const waiting = await call(db, "POST", "/api/podcasts/suggestions", { lang: "de" }, { mobileData: () => true });
  assert.deepEqual([waiting.waiting_for_wifi, asked()], [true, 0]);

  const state = await call(db, "POST", "/api/podcasts/suggestions", { lang: "de" });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const by = Object.fromEntries(state.shows.map((s: any) => [s.feed_url.split("//")[1].split(".")[0], s]));
  assert.ok(!by.franz && !by.gone && !by.c2, "another language, no answer, far too hard");
  assert.deepEqual(by.b1.level, { coverage: null, band: "i_plus_1", basis: "label", named: "B1" });
  assert.equal(by.news.level, null); // not known, not invented
  assert.equal(by.news.episode.title, "Folge 3");
  const count = asked();
  await call(db, "POST", "/api/podcasts/suggestions", { lang: "de" });
  assert.equal(asked(), count);

  const left = await call(db, "POST", "/api/podcasts/dismiss", { lang: "de", feed_url: "https://news.example/f" });
  assert.ok(!left.shows.some((s: { title: string }) => s.title === "news"));
  const item = await call(db, "POST", "/api/podcasts/try", { lang: "de", feed_url: "https://b1.example/f", guid: "https://b1.example/3" });
  assert.equal(item.metadata.enclosure_url, "https://b1.example/3.mp3");
  assert.deepEqual((await call(db, "GET", "/api/podcasts?lang=de")).shows, []); // trying isn't following
  db.run("UPDATE content_items SET status = 'finished' WHERE id = ?", [item.id]);
  const now = await call(db, "GET", "/api/podcasts/suggestions?lang=de");
  assert.equal(now.shows.find((s: { feed_url: string }) => s.feed_url.includes("b1")).episode.title, "Folge 2");
  await assert.rejects(call(db, "POST", "/api/podcasts/try", { lang: "de", feed_url: "https://b1.example/f", guid: "nope" }), /changed/);
});

test("asked for while offline, or with the directory out of reach, it says so", async () => {
  const db = german();
  await assert.rejects(call(db, "POST", "/api/podcasts/suggestions", { lang: "de", force: true }, { internet: () => false }), /offline/);
  assert.deepEqual((await call(db, "POST", "/api/podcasts/suggestions", { lang: "de" }, { internet: () => false })).shows, []);
  directory([]);
  await assert.rejects(call(db, "POST", "/api/podcasts/suggestions", { lang: "de", force: true }), /directory/);
});

test("a beginner is only offered native shows known to fit; a text's level needs the frequency list", async () => {
  const db = german("A1");
  pages(SHOWS);
  sources.directory = async (term) =>
    term.startsWith(PODCAST_DIRECTORY.learner_queries.de) || PODCAST_DIRECTORY.learner_asks.de.some((ask) => term.startsWith(ask)) ? [] : [{ collectionName: "news", artistName: "news", feedUrl: "https://news.example/f" }];
  assert.deepEqual((await call(db, "POST", "/api/podcasts/suggestions", { lang: "de" })).shows, []);
  const bare = phone();
  addGerman(bare);
  assert.equal(textLevel(bare, "de", [LINE]), null);
});
