// The phone opens what it hasn't downloaded straight from the web, with its computer off or none paired
// (docs/PEERS.md): suggested articles, YouTube videos and their subtitles.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import { answer } from "../src/local/api.ts";
import type { LocalDb } from "../src/local/db.ts";
import { fetchWithin } from "../src/local/documents.ts";
import { handles, NotHere } from "../src/local/router.ts";
import { chooseTrack, parseJson3, parseVideoId } from "../src/local/youtube.ts";
import { addGerman, phone } from "./helpers.ts";

const call = (db: LocalDb, method: string, path: string, body: Record<string, unknown> | null = null, ctx = {}) => {
  const url = new URL(path, "http://phone");
  return answer(db, method, url.pathname, url.searchParams, body, ctx) as Promise<Record<string, never>>;
};

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});
/** The web as these tests see it; returns what was asked for. */
function web(pages: (url: string) => string | null): string[] {
  const asked: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    asked.push(String(input));
    const page = pages(String(input));
    if (page === null) throw new TypeError("Failed to fetch");
    return new Response(page);
  }) as typeof fetch;
  return asked;
}

const ARTICLE = `<title>Am Meer</title><article>${Array.from({ length: 4 }, (_, i) => `<p>Absatz ${i}: Wir liefen stundenlang am Strand entlang und sammelten Muscheln.</p>`).join("")}</article>`;

function suggested(db: LocalDb, type: "article" | "youtube", externalId: string, url: string): number {
  return db.run(
    "INSERT INTO content_items (language_code, type, title, origin, source, source_url, external_id, status) VALUES ('de', ?, 'Titel', 'scraper', ?, ?, ?, 'candidate')",
    [type, type === "youtube" ? "youtube" : "web", url, externalId],
  ).lastId;
}

const PLAYER = JSON.stringify({
  playabilityStatus: { status: "OK" },
  videoDetails: { title: "Ein Tag in Berlin", author: "Easy German", lengthSeconds: "61" },
  captions: { playerCaptionsTracklistRenderer: { captionTracks: [
    { baseUrl: "https://www.youtube.com/api/timedtext?lang=de&kind=asr", languageCode: "de", kind: "asr" },
    { baseUrl: "https://www.youtube.com/api/timedtext?lang=de-DE", languageCode: "de-DE" },
    { baseUrl: "https://www.youtube.com/api/timedtext?lang=en", languageCode: "en" },
  ] } },
});
const captions = (...lines: string[]) =>
  JSON.stringify({ events: lines.map((line, i) => ({ tStartMs: i * 2000, dDurationMs: 1800, segs: [{ utf8: line }] })) });
const youtube = (url: string) =>
  url.includes("/player") ? PLAYER : url.includes("lang=en") ? captions("The house is big.") : url.includes("lang=de-DE") ? captions("Das Haus ist groß.", "[Musik]", "Wir gehen.") : null;

test("a suggested article opens from its site with the computer off, fetched once and not sent to other devices", async () => {
  const db = phone();
  addGerman(db);
  const id = suggested(db, "article", "https://example.org/a", "https://example.org/a");
  const asked = web(() => ARTICLE);
  const logged = db.value("SELECT COUNT(*) FROM change_log WHERE entity = 'content_chunks'");
  const [page, pages] = await Promise.all([
    call(db, "GET", `/api/content/${id}/page/1`, null, { offline: true }),
    call(db, "GET", `/api/content/${id}/pages`, null, { offline: true }),
  ]);
  assert.equal((page.paragraphs as unknown[]).length, 4);
  assert.equal(pages.total, 1);
  assert.deepEqual(asked, ["https://example.org/a"]);
  assert.equal(db.value("SELECT COUNT(*) FROM change_log WHERE entity = 'content_chunks'"), logged);
  web(() => null); // read before: opens with no internet too
  assert.equal(((await call(db, "GET", `/api/content/${id}/page/1`, null, { alone: true })).paragraphs as unknown[]).length, 4);
});

test("the computer answers while it's in reach, a saved copy is used when there is one, and no internet is said", async () => {
  const db = phone();
  addGerman(db);
  const id = suggested(db, "article", "https://example.org/b", "https://example.org/b");
  const asked = web(() => null);
  await assert.rejects(call(db, "GET", `/api/content/${id}/page/1`), NotHere);
  await assert.rejects(call(db, "GET", `/api/content/${id}/page/1`, null, { offline: true, saved: async () => true }), NotHere);
  assert.deepEqual(asked, []);
  await assert.rejects(call(db, "GET", `/api/content/${id}/page/1`, null, { offline: true }), /Check your internet connection/);
});

test("a suggested video gets its subtitles from YouTube, uploaded ones first, and English under them", async () => {
  const db = phone();
  addGerman(db);
  const id = suggested(db, "youtube", "abcdefghijk", "https://www.youtube.com/watch?v=abcdefghijk");
  await assert.rejects(call(db, "GET", `/api/content/${id}/transcript`, null, { offline: true }), NotHere);
  web(youtube);
  const item = await call(db, "POST", `/api/content/${id}/captions`, null, { offline: true });
  assert.equal(item.transcript_kind, "manual");
  const transcript = await call(db, "GET", `/api/content/${id}/transcript`, null, { offline: true });
  const cues = transcript.cues as { text: string; tokens: { lemma: string }[] }[];
  assert.deepEqual(cues.map((c) => c.text), ["Das Haus ist groß.", "Wir gehen."]);
  assert.ok(cues[0].tokens.some((t) => t.lemma === "Haus"));
  const english = await call(db, "GET", `/api/content/${id}/translation`, null, { offline: true });
  assert.equal(english.available, true);
  await call(db, "POST", `/api/content/${id}/captions`, null, { offline: true }); // again: replaced, not doubled
  assert.equal(db.value("SELECT COUNT(*) FROM transcript_cues"), 2);
});

test("a video is added from its link, once, and stays added when its subtitles don't come", async () => {
  const db = phone();
  addGerman(db);
  web((url) => (url.includes("/player") ? PLAYER : null));
  const link = { lang: "de", url: "https://youtu.be/abcdefghijk?t=3" };
  const first = await call(db, "POST", "/api/content/youtube", link, { alone: true });
  assert.deepEqual([first.title, first.creator, first.duration_sec, first.transcript_kind], ["Ein Tag in Berlin", "Easy German", 61, null]);
  web(youtube);
  const second = await call(db, "POST", "/api/content/youtube", link, { alone: true });
  assert.deepEqual([second.id, second.transcript_kind], [first.id, "manual"]);
  await assert.rejects(call(db, "POST", "/api/content/youtube", { lang: "de", url: "https://example.org" }), /doesn't look like a YouTube link/);
  web(() => JSON.stringify({ playabilityStatus: { status: "ERROR", reason: "Video unavailable" } }));
  await assert.rejects(call(db, "POST", "/api/content/youtube", { lang: "de", url: "https://youtu.be/zzzzzzzzzzz" }), /YouTube: Video unavailable/);
});

test("automatic captions, word by word, become lines at sentence ends, pauses and changes of speaker", () => {
  const raw = JSON.stringify({ events: [
    { tStartMs: 0, dDurationMs: 2000, segs: [{ utf8: "Das" }, { utf8: " ist", tOffsetMs: 300 }, { utf8: " gut.", tOffsetMs: 600 }] },
    { tStartMs: 1000, dDurationMs: 10, segs: [{ utf8: "\n" }] },
    { tStartMs: 2100, dDurationMs: 600, segs: [{ utf8: "Ja", tOffsetMs: 0 }] },
    { tStartMs: 9000, dDurationMs: 600, segs: [{ utf8: "später", tOffsetMs: 0 }, { utf8: "nein", tOffsetMs: 300, isSpeakerChange: 1 }] },
  ] });
  assert.deepEqual(parseJson3(raw).map((c) => [c.start_ms, c.text]), [[0, "Das ist gut."], [2100, "Ja"], [9000, "später"], [9300, "nein"]]);
  assert.equal(chooseTrack([{ url: "x", lang: "en", auto: false }], "de"), null);
  assert.equal(parseVideoId("https://www.youtube.com/shorts/abcdefghijk"), "abcdefghijk");
});

test("a paired phone manages its languages with the computer off, and leaves it to the computer in reach", () => {
  for (const [method, path] of [["POST", "/api/languages"], ["GET", "/api/languages/catalog"], ["DELETE", "/api/languages/de"], ["PATCH", "/api/languages/de"]]) {
    assert.equal(handles(method, path, { offline: true }), true, path);
    assert.equal(handles(method, path, {}), false, path);
  }
});

test("a site that never answers is given up on, also when the platform ignores the abort", async () => {
  globalThis.fetch = (() => new Promise(() => undefined)) as typeof fetch;
  await assert.rejects(fetchWithin("https://example.org", 30), /timed out/);
});
