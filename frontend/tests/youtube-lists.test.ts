// Whole playlists and channels on the phone (src/local/youtube-lists.ts): read from YouTube a page at a time, saved the
// way services/playlists.py saves them, and drawn on for suggestions. YouTube is made up: nothing here uses the network.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";

import { answer } from "../src/local/api.ts";
import type { LocalDb } from "../src/local/db.ts";
import { pace, searchOver } from "../src/local/discover.ts";
import type { Context } from "../src/local/router.ts";
import { forgetWalks, measured } from "../src/local/youtube-lists.ts";
import { openPlaylist, parseChannel, parsePlaylistId, searchPlaylists } from "../src/local/youtube.ts";
import { addGerman, phone } from "./helpers.ts";

const PID = "PLtest0000000000000000000000000001";
const CHANNEL = "UCabcdefghijklmnopqrstuv";
const NOW = new Date("2026-12-22T10:00:00Z");
pace.ms = 0;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const call = (db: LocalDb, method: string, path: string, body: Record<string, unknown> | null = null, ctx: Context = {}): Promise<any> => {
  const url = new URL(path, "http://phone");
  return answer(db, method, url.pathname, url.searchParams, body, { now: () => NOW, alone: true, ...ctx });
};

interface Asked {
  what: string;
  body: { browseId?: string; continuation?: string; params?: string; videoId?: string; url?: string; context: { client: { hl: string; gl?: string } } };
}
const realFetch = globalThis.fetch;
beforeEach(forgetWalks);
afterEach(() => {
  globalThis.fetch = realFetch;
});
/** YouTube as these tests see it: an answer, a status, or null (unreachable). */
function youtube(reply: (asked: Asked) => unknown): Asked[] {
  const all: Asked[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const asked = { what: new URL(String(input)).pathname.replace("/youtubei/v1/", ""), body: JSON.parse(String(init?.body ?? "{}")) as Asked["body"] };
    all.push(asked);
    const got = reply(asked);
    if (got === null || got === undefined) throw new TypeError("Failed to fetch");
    return typeof got === "number" ? new Response("{}", { status: got }) : new Response(JSON.stringify(got));
  }) as typeof fetch;
  return all;
}

const vid = (n: number) => `pl${String(n).padStart(9, "0")}`;
/** A video as playlists list it now; without a length it is private or deleted. */
const lockup = (n: number, length: string | null = "10:00") => ({
  lockupViewModel: {
    contentId: vid(n), contentType: "LOCKUP_CONTENT_TYPE_VIDEO",
    contentImage: { thumbnailViewModel: { overlays: length ? [{ thumbnailBottomOverlayViewModel: { badges: [{ thumbnailBadgeViewModel: { text: length } }] } }] : [] } },
    metadata: { lockupMetadataViewModel: {
      title: { content: length ? `Folge ${n}` : "Privates Video" },
      metadata: { contentMetadataViewModel: { metadataRows: [{ metadataParts: [{ text: { content: "Kanal" } }] }] } },
    } },
  },
});
const more = (token: string) => ({ continuationItemViewModel: { continuationCommand: { innertubeCommand: { continuationCommand: { token } } } } });
const list = (entries: unknown[], count: number, title = "Deutsch lernen", next: string | null = null) => ({
  metadata: { playlistMetadataRenderer: { title } }, contents: { items: [...entries, ...(next ? [more(next)] : [])] },
  sidebar: { items: [
    { playlistSidebarPrimaryInfoRenderer: { stats: [{ runs: [{ text: `${count}` }, { text: " Videos" }] }] } },
    { videoOwnerRenderer: { title: { runs: [{ text: "Kanal", navigationEndpoint: { browseEndpoint: { browseId: CHANNEL } } }] } } },
  ] },
});
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

function german(): LocalDb {
  const db = phone();
  addGerman(db);
  return db;
}
const quiet: Context = { mobileData: () => true }; // levels aren't checked over mobile data

test("links to playlists and channels are told apart, and mixes are refused", () => {
  assert.equal(parsePlaylistId(`https://youtu.be/abcdefghijk?list=${PID}&t=4`), PID);
  assert.equal(parsePlaylistId("https://www.youtube.com/watch?v=abcdefghijk&list=RDabcdefghijk"), null);
  assert.equal(parsePlaylistId("deutsch lernen"), null);
  assert.equal(parseChannel("https://www.youtube.com/@EasyGerman/videos"), "@EasyGerman");
  assert.equal(parseChannel(`m.youtube.com/channel/${CHANNEL}?x=1`), `channel/${CHANNEL}`);
  assert.equal(parseChannel("https://www.youtube.com/watch?v=abcdefghijk"), null);
  assert.equal(parseChannel("me@example.com"), null);
});

test("a long playlist comes a hundred at a time, in order, with the places of the private videos kept", async () => {
  const db = german();
  const asked = youtube(({ body }) =>
    body.continuation ? { onResponseReceivedActions: range(101, 130).map((n) => lockup(n)) } : list(range(1, 100).map((n) => lockup(n, n === 3 ? null : "10:00")), 130, undefined, "NEXT"));
  const first = await call(db, "GET", `/api/playlists/${PID}?lang=de`);
  assert.deepEqual([first.title, first.channel, first.count, first.saved, first.more, first.entries.length], ["Deutsch lernen", "Kanal", 130, false, true, 49]);
  assert.deepEqual(first.entries.slice(0, 3).map((e: { index: number }) => e.index), [1, 2, 4]);
  assert.equal((await call(db, "GET", `/api/playlists/${PID}?lang=de&offset=50`)).entries.at(-1).index, 100);
  assert.equal(asked.length, 1, "the second fifty came with the first");
  const last = await call(db, "GET", `/api/playlists/${PID}?lang=de&offset=100`);
  assert.deepEqual([last.entries.length, last.more, asked.length], [30, false, 2]);
  assert.equal((await call(db, "GET", `/api/playlists/${PID}?lang=de&after=4&limit=2`)).entries[0].index, 5);
  assert.equal(db.value("SELECT COUNT(*) FROM content_items"), 0, "looking adds nothing");
});

test("what goes wrong is said plainly", async () => {
  const db = german();
  const fails = (reply: () => unknown, message: RegExp, id = PID) => {
    youtube(reply);
    return assert.rejects(call(db, "GET", `/api/playlists/${id}?lang=de`), message);
  };
  await fails(() => 400, /isn't available/);
  await fails(() => null, /internet connection/);
  await fails(() => ({ something: "else" }), /may have changed/);
  await fails(() => 500, /answered 500/);
  await fails(() => 200, /can be opened here/, "RDabcdefghijk");
  await fails(() => 429, /429/);
  assert.notEqual(db.value("SELECT value_json FROM app_settings WHERE key = 'youtube.refused_at'"), null, "and YouTube gets its pause");
});

test("saving keeps every video in order, once; watching moves on; taking it off gives the untouched ones back", async () => {
  const db = german();
  let videos = range(1, 7);
  const asked = youtube(() => list([...videos, videos[0]].map((n) => lockup(n)), 7));
  const saved = await call(db, "POST", `/api/playlists/${PID}/save`, { lang: "de" }, quiet);
  assert.deepEqual([saved.saved, saved.added, saved.lists, saved.measuring], [true, 7, ["later"], false]);
  assert.deepEqual(saved.entries.map((e: { index: number }) => e.index), videos);
  const calls = asked.length;
  assert.deepEqual((await call(db, "GET", `/api/playlists/${PID}?lang=de&after=3&limit=2`, null, quiet)).entries.map((e: { index: number }) => e.index), [4, 5]);
  assert.equal(asked.length, calls, "a saved playlist opens without the network");

  const id = saved.entries[0].item.id;
  db.run("UPDATE content_items SET status = 'finished' WHERE id = ?", [id]);
  const [shown] = (await call(db, "GET", "/api/playlists?lang=de")).playlists;
  assert.deepEqual([shown.summary.videos, shown.summary.watched, shown.summary.next.index], [7, 1, 2]);

  // again, onto the other list: brought up to date (one video is gone, one is new), kept once
  videos = [2, 1, 4, 5, 6, 7, 8];
  forgetWalks();
  const again = await call(db, "POST", `/api/playlists/${PID}/save`, { lang: "de", list: "favourites" }, quiet);
  assert.deepEqual([again.added, again.lists, again.entries[0].video_id, again.entries.length], [1, ["later", "favourites"], vid(2), 7]);
  assert.equal(db.value("SELECT COUNT(*) FROM collections WHERE kind = 'youtube_playlist'"), 1);

  assert.deepEqual((await call(db, "POST", `/api/playlists/${PID}/save`, { lang: "de", saved: false, list: "later" })).lists, ["favourites"]);
  assert.equal((await call(db, "POST", `/api/playlists/${PID}/save`, { lang: "de", saved: false, list: "favourites" })).saved, false);
  assert.deepEqual((await call(db, "GET", "/api/playlists?lang=de")).playlists, []);
  assert.equal(db.value("SELECT status FROM content_items WHERE id = ?", [id]), "finished");
  assert.equal(db.value("SELECT COUNT(*) FROM content_items WHERE status = 'candidate' AND origin = 'scraper'"), 6, "all but the watched one and the one that had left");
});

const GERMAN = "Der Wald ist groß und die Bäume sind sehr alt. Wir gehen am Morgen mit den Kindern in den Wald, weil es dort ruhig ist.";
const player = ({ videoId }: Asked["body"], spoken = "de") => ({
  playabilityStatus: { status: "OK" }, videoDetails: { title: `Folge ${videoId}`, author: "Kanal", lengthSeconds: "600", channelId: CHANNEL },
  captions: { playerCaptionsTracklistRenderer: { captionTracks: [{ baseUrl: "https://www.youtube.com/api/timedtext?x=1", languageCode: spoken }] } },
});
const captions = { events: [{ tStartMs: 0, dDurationMs: 5000, segs: [{ utf8: GERMAN }] }] };

test("the next videos' levels are checked in the background, and one without subtitles isn't asked about twice", async () => {
  const db = german();
  const asked = youtube(({ what, body }) =>
    what === "browse" ? list(range(1, 3).map((n) => lockup(n)), 3) : what === "player" ? player(body, body.videoId === vid(2) ? "en" : "de") : captions);
  assert.equal((await call(db, "POST", `/api/playlists/${PID}/save`, { lang: "de" })).measuring, true);
  await measured(db);
  const after = await call(db, "GET", `/api/playlists/${PID}?lang=de`);
  assert.equal(after.measuring, false);
  assert.deepEqual(after.entries.map((e: { item: { captions: string } }) => e.item.captions), ["manual", "none", "manual"]);
  assert.equal(asked.filter((a) => a.what === "player").length, 3);
});

test("a channel's link opens the list of its videos under its name", async () => {
  const db = german();
  youtube(({ what, body }) => (what === "navigation/resolve_url" ? (body.url!.includes("@Kanal") ? { endpoint: { browseEndpoint: { browseId: CHANNEL } } } : 404) : list([lockup(1)], 1, "Videos")));
  const { playlist_id } = await call(db, "POST", "/api/playlists/open", { lang: "de", link: "https://www.youtube.com/@Kanal" });
  assert.equal(playlist_id, `UULF${CHANNEL.slice(2)}`);
  assert.equal((await call(db, "GET", `/api/playlists/${playlist_id}?lang=de`)).title, "Kanal");
  await assert.rejects(call(db, "POST", "/api/playlists/open", { lang: "de", link: "@nobody" }), /no such channel/);
  await assert.rejects(call(db, "POST", "/api/playlists/open", { lang: "de", link: "https://example.com/x" }), /doesn't look like/);
});

test("older and newer shapes of a search's playlists are both read", async () => {
  youtube(() => ({ contents: [
    { compactPlaylistRenderer: { playlistId: PID, title: { runs: [{ text: "Alt" }] }, videoCountText: { runs: [{ text: "1.024" }, { text: " Videos" }] },
      shortBylineText: { runs: [{ text: "Kanal", navigationEndpoint: { browseEndpoint: { browseId: CHANNEL } } }, { text: " · Playlist" }] }, thumbnail: { url: `https://i.ytimg.com/vi/${vid(1)}/a.jpg` } } },
    { lockupViewModel: { contentId: `${PID}x`, contentType: "LOCKUP_CONTENT_TYPE_PLAYLIST", contentImage: { a: { thumbnailBadgeViewModel: { text: "12 Videos" } } },
      metadata: { lockupMetadataViewModel: { title: { content: "Neu" }, metadata: { metadataParts: [{ text: { content: "Andere" } }] } } } } },
  ] }));
  const { playlists } = await searchPlaylists("deutsch", "de-DE");
  assert.deepEqual(playlists.map((p) => [p.title, p.channel, p.count]), [["Alt", "Kanal", 1024], ["Neu", "Andere", 12]]);
  assert.equal(playlists[0].thumbnail_video, vid(1));
});

test("China has no YouTube region: Chinese is asked for without one", async () => {
  const asked = youtube(() => list([lockup(1)], 1));
  await openPlaylist(PID, "zh-CN");
  await openPlaylist(PID, "zh-TW");
  assert.deepEqual(asked.map((a) => [a.body.context.client.hl, a.body.context.client.gl]), [["zh-CN", undefined], ["zh", "TW"]]);
});

test("suggestions draw on the channels you watch, and never on what you've watched or a channel you never want", async () => {
  const db = german();
  for (const n of [1, 2]) {
    const id = db.run("INSERT INTO content_items (language_code, type, title, creator, origin, source, external_id, status) VALUES ('de', 'youtube', ?, 'Kanal', 'user_added', 'youtube', ?, 'finished')", [`Folge ${n}`, vid(n)]).lastId;
    db.run("INSERT INTO activity_sessions (language_code, activity, modality, content_item_id, started_at, active_seconds, tracking, client_uuid) VALUES ('de', 'video', 'listening', ?, '2026-12-01T10:00:00Z', 900, 'auto', ?)", [id, `s${n}`]);
  }
  const reply = ({ what, body }: Asked) => (what === "browse" ? list(range(1, 6).map((n) => lockup(n)), 6, "Videos") : what === "player" ? player(body) : what === "search" ? { contents: [] } : captions);
  const asked = youtube(reply);
  await call(db, "POST", "/api/discover/top-up", { lang: "de", shelf: "watch", force: true });
  await searchOver(db);
  assert.equal(db.value("SELECT target FROM content_sources WHERE kind = 'youtube_channel'"), `https://www.youtube.com/channel/${CHANNEL}`);
  const found = db.rows("SELECT external_id, json_extract(metadata_json, '$.discovered_via') FROM content_items WHERE status = 'candidate' ORDER BY 1");
  assert.deepEqual(found, [[vid(3), "channel: Kanal"], [vid(4), "channel: Kanal"]], "two of a channel at a time, none watched before");
  assert.ok(asked.some((a) => a.what === "search"), "the searches still run");

  const source = (await call(db, "GET", "/api/sources?lang=de")).find((s: { kind: string }) => s.kind === "youtube_channel");
  await call(db, "PATCH", `/api/sources/${source.id}`, { enabled: false });
  const later = youtube(reply);
  await call(db, "POST", "/api/discover/top-up", { lang: "de", shelf: "watch", force: true });
  await searchOver(db);
  assert.ok(!later.some((a) => a.what === "browse"), "switched off: not listed");
});
