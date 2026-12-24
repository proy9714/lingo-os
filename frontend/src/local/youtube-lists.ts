// Whole YouTube playlists and channels on the phone (docs/PEERS.md): open one to see its videos in order, save it to
// Watch later or Favourites, take it off again. The port of services/playlists.py (what is stored is the same, so a
// playlist saved on one device is on the others), with YouTube asked directly (youtube.ts). A channel is opened as the
// playlist YouTube keeps of its videos, newest first (UULF…).
import { WATCHED_SQL } from "./api.ts";
import { analyseItem, mergeMeta, upsertVideo } from "./content-routes.ts";
import type { LocalDb } from "./db.ts";
import { localeOf, markRefused, pace, youtubeRefused } from "./discover.ts";
import { LocalApiError, nowOf, pyJson, pyRound, requireLanguage, route, toIso, type Context } from "./router.ts";
import {
  channelPlaylist, chooseTrack, fetchCues, fetchVideo, isChannelList, morePlaylist, openPlaylist, parseChannel, parsePlaylistId, PLAYLIST_ID,
  resolveChannel, YouTubeError, type Listing, type PlaylistHead,
} from "./youtube.ts";

const PAGE = 50;
const MAX_SAVE = 1000;
const MAX_CHANNEL = 200; // of a channel, its newest videos: a big one has thousands
const MAX_LISTED = 2000; // how far down an unsaved playlist can be scrolled: twenty requests
const MEASURE_AHEAD = 24;
const KEEP_MS = 10 * 60_000;
const REST_MS = 10 * 60_000; // after YouTube failed several times in a row
const LISTS = ["later", "favourites"];

type Meta = Record<string, unknown>;

function checked(id: string): string {
  if (!PLAYLIST_ID.test(id)) throw new LocalApiError(422, "That isn't a YouTube playlist that can be opened here.");
  return id;
}

/** Where a video's place in this playlist is kept (the id is checked first: it goes into the path). */
const memberPath = (id: string) => `$.playlists."${checked(id)}"`;
const urlOf = (id: string) => `https://www.youtube.com/playlist?list=${id}`;

/** The lists a saved playlist is on (one saved before Favourites existed is on Watch later). */
function listsOf(meta: Meta): string[] {
  if (!meta.saved_at) return [];
  const on = (meta.lists as string[] | null | undefined) ?? ["later"];
  return LISTS.filter((name) => on.includes(name));
}

async function asked<T>(db: LocalDb, ctx: Context, answer: Promise<T>): Promise<T> {
  try {
    return await answer;
  } catch (error) {
    if (!(error instanceof YouTubeError)) throw error;
    if (error.problem === "refused") markRefused(db, ctx);
    throw new LocalApiError(422, error.message);
  }
}

// ------------------------------------------------------------------------------------------------ reading from YouTube

/** A playlist as far as it has been read: scrolling on asks for the next hundred, back and forth asks once. */
interface Walk {
  at: number;
  head: PlaylistHead;
  videos: [number, Listing][];
  places: number;
  next: string | null;
}
const walks = new Map<string, Walk>();
/** Tests start without what another one read. */
export const forgetWalks = () => walks.clear();

async function walk(id: string, locale: string, upTo: number): Promise<Walk> {
  const key = `${locale} ${id}`;
  let w = walks.get(key);
  if (!w || Date.now() - w.at > KEEP_MS) {
    const { head, videos, places, next } = await openPlaylist(id, locale);
    w = { at: Date.now(), head, videos, places, next };
    if (walks.size > 20) walks.clear();
    walks.set(key, w);
  }
  while (w.next && w.places < Math.min(upTo, MAX_LISTED)) {
    const token: string = w.next;
    const more = await morePlaylist(token, w.places, locale);
    if (w.next !== token) continue; // another request read this page meanwhile
    w.videos.push(...more.videos);
    w.next = more.places > w.places && more.next !== token ? more.next : null; // an empty page is the end
    w.places = more.places;
  }
  return w;
}

// ------------------------------------------------------------------------------------------------ the saved ones

interface SavedRow {
  id: number;
  title: string;
  creator: string | null;
  meta: Meta;
}

function savedRows(db: LocalDb, lang: string): SavedRow[] {
  return db
    .rows(
      "SELECT id, title, creator, metadata_json FROM collections WHERE language_code = ? AND kind = 'youtube_playlist' " +
        "AND json_extract(metadata_json, '$.saved_at') IS NOT NULL ORDER BY json_extract(metadata_json, '$.saved_at') DESC, id DESC",
      [lang],
    )
    .map(([id, title, creator, meta]) => ({ id: Number(id), title: String(title), creator: creator as string | null, meta: JSON.parse(String(meta || "{}")) as Meta }))
    .filter((r) => PLAYLIST_ID.test(String(r.meta.playlist_id ?? "")));
}

const savedRow = (db: LocalDb, lang: string, id: string) =>
  savedRows(db, lang).filter((r) => r.meta.playlist_id === id).sort((a, b) => a.id - b.id)[0] ?? null;

/** Which playlists you've saved, and on which lists (search marks them). */
export const savedLists = (db: LocalDb, lang: string): Map<string, string[]> =>
  new Map(savedRows(db, lang).map((r) => [String(r.meta.playlist_id), listsOf(r.meta)]));

const MEMBER = "json_extract(ci.metadata_json, ?) IS NOT NULL";

/** How far you've got through a saved playlist, what you'd watch next, and its level so far. */
function summary(db: LocalDb, id: string) {
  const path = memberPath(id);
  const scores = `FROM content_items ci LEFT JOIN content_scores cs ON cs.content_item_id = ci.id AND cs.estimated = 0 WHERE ${MEMBER}`;
  const [total, watched, measured, coverage] = db.rows(
    `SELECT COUNT(*), COALESCE(SUM(${WATCHED_SQL}), 0), COUNT(cs.coverage), AVG(cs.coverage) ${scores}`, [path],
  )[0];
  const bands = Object.fromEntries(db.rows(`SELECT cs.band, COUNT(*) ${scores} AND cs.band IS NOT NULL GROUP BY cs.band`, [path]).map(([b, n]) => [String(b), Number(n)]));
  const next = db.get<{ id: number; title: string; external_id: string; progress: number | null; place: number }>(
    `SELECT ci.id, ci.title, ci.external_id, ci.progress, json_extract(ci.metadata_json, ?) AS place FROM content_items ci WHERE ${MEMBER} ` +
      `AND NOT ${WATCHED_SQL} ORDER BY place, ci.id LIMIT 1`,
    [path, path],
  );
  return {
    videos: Number(total), watched: Number(watched), measured: Number(measured), coverage: coverage === null ? null : pyRound(Number(coverage), 4), bands,
    next: next ? { id: next.id, title: next.title, video_id: next.external_id, index: next.place, progress: next.progress ?? 0 } : null,
  };
}

interface Item extends Record<string, unknown> {
  id: number;
  external_id: string;
  title: string;
  creator: string | null;
  duration_sec: number | null;
  metadata_json: string | null;
}

const items = (db: LocalDb, where: string, params: (string | number)[]) =>
  db.all<Item>(
    "SELECT ci.id, ci.external_id, ci.title, ci.creator, ci.duration_sec, ci.metadata_json, ci.progress, cs.coverage, cs.band, " +
      "COALESCE(cs.estimated, 0) AS estimated, cs.expected_unknown, (SELECT kind FROM transcripts t WHERE t.content_item_id = ci.id AND t.is_primary = 1) " +
      `AS transcript_kind, ${WATCHED_SQL} AS watched FROM content_items ci LEFT JOIN content_scores cs ON cs.content_item_id = ci.id WHERE ${where}`,
    params,
  );

function entryOf(index: number, video: { id: string; title: string; channel: string | null; duration: number | null }, item: Item | undefined) {
  const meta = JSON.parse(item?.metadata_json || "{}") as Meta;
  return {
    index, video_id: video.id, title: video.title, channel: video.channel, duration_sec: video.duration,
    item: item
      ? {
          id: item.id, coverage: item.coverage, band: item.band, estimated: Boolean(item.estimated), expected_unknown: item.expected_unknown,
          watched: Boolean(item.watched), progress: item.progress ?? 0, transcript_kind: item.transcript_kind, captions: meta.captions ?? null,
          later: Boolean(meta.saved_at),
        }
      : null,
  };
}

/** A page of a playlist: a saved one from this copy, another from YouTube. */
async function page(db: LocalDb, lang: string, id: string, ctx: Context, offset = 0, limit = PAGE, after: number | null = null) {
  checked(id);
  let saved = savedRow(db, lang, id);
  if (saved && offset === 0 && after === null && stale(saved, ctx)) {
    // a channel you keep gains videos: brought up to date once a day (what's here stays when YouTube doesn't answer)
    const found = await readWhole(db, lang, id).catch(() => null);
    if (found) store(db, lang, id, found, listsOf(saved.meta), ctx);
    saved = savedRow(db, lang, id);
  }
  let entries: ReturnType<typeof entryOf>[];
  let head: Omit<PlaylistHead, "id">;
  let more: boolean;
  if (saved) {
    const path = memberPath(id);
    const count = (extra = "", ...values: number[]) => Number(db.value(`SELECT COUNT(*) FROM content_items ci WHERE ${MEMBER}${extra}`, [path, ...values]));
    const total = count();
    if (after !== null) offset = Number(db.value("SELECT COUNT(*) FROM content_items WHERE json_extract(metadata_json, ?) <= ?", [path, after]));
    const place = (i: Item) => Number((JSON.parse(i.metadata_json || "{}") as { playlists: Record<string, number> }).playlists[id]);
    entries = items(db, `${MEMBER} ORDER BY json_extract(ci.metadata_json, ?), ci.id LIMIT ? OFFSET ?`, [path, path, limit, offset])
      .map((i) => entryOf(place(i), { id: i.external_id, title: i.title, channel: i.creator, duration: i.duration_sec }, i));
    const meta = saved.meta as { channel_url?: string; count?: number; thumbnail_video?: string };
    head = {
      title: saved.title, channel: saved.creator, channel_url: meta.channel_url ?? null, count: meta.count || total, thumbnail_video: meta.thumbnail_video ?? null,
    };
    more = offset + entries.length < total;
  } else {
    if (after !== null) offset = after; // YouTube's places count from 1: the videos after place n start at offset n
    const w = await asked(db, ctx, walk(id, localeOf(db, lang), offset + limit));
    const shown = w.videos.filter(([place]) => place > offset && place <= offset + limit);
    const known = new Map(
      shown.length
        ? items(db, `ci.source = 'youtube' AND ci.external_id IN (${shown.map(() => "?").join(", ")})`, shown.map(([, v]) => v.id)).map((i) => [i.external_id, i])
        : [],
    );
    entries = shown.map(([place, v]) => entryOf(place, v, known.get(v.id)));
    ({ ...head } = w.head);
    more = offset + limit < Math.min(MAX_LISTED, w.places) || (w.next !== null && w.places < MAX_LISTED);
  }
  const { title, channel, channel_url, count, thumbnail_video } = head;
  return {
    playlist_id: id, url: urlOf(id), title, channel, channel_url, count, thumbnail_video, saved: saved !== null, lists: saved ? listsOf(saved.meta) : [],
    saved_at: saved ? saved.meta.saved_at : null, summary: saved ? summary(db, id) : null,
    measuring: saved !== null && measureAhead(db, lang, id, ctx), entries, offset, more,
  };
}

const stale = (row: SavedRow, ctx: Context) =>
  isChannelList(String(row.meta.playlist_id)) && ctx.internet?.() !== false && !ctx.mobileData?.() &&
  nowOf(ctx).getTime() - Date.parse(String(row.meta.refreshed_at ?? row.meta.saved_at)) > 24 * 3600_000;

// ------------------------------------------------------------------------------------------------ saving, taking off

type Found = { head: PlaylistHead; videos: [number, Listing][] };

/** The whole playlist from YouTube (its first MAX_SAVE videos), each video once, at its first place. */
async function readWhole(db: LocalDb, lang: string, id: string): Promise<Found> {
  const most = isChannelList(id) ? MAX_CHANNEL : MAX_SAVE;
  const w = await walk(id, localeOf(db, lang), most);
  const seen = new Set<string>();
  return { head: w.head, videos: w.videos.filter(([place, v]) => place <= most && !seen.has(v.id) && seen.add(v.id)) };
}

/** Keep the playlist and its videos on `lists` (again: brought up to date); how many videos weren't here before. */
function store(db: LocalDb, lang: string, id: string, { head, videos }: Found, lists: string[], ctx: Context): number {
  if (!videos.length) throw new LocalApiError(422, "This playlist has no videos that can be watched.");
  const path = memberPath(id);
  const now = toIso(nowOf(ctx));
  return db.tx(() => {
    const [row, metaJson] = db.rows(
      "SELECT id, metadata_json FROM collections WHERE language_code = ? AND kind = 'youtube_playlist' " +
        "AND json_extract(metadata_json, '$.playlist_id') = ? ORDER BY id LIMIT 1",
      [lang, id],
    )[0] ?? [null, null];
    const old = JSON.parse(String(metaJson || "{}")) as Meta;
    const on = new Set([...listsOf(old), ...lists]);
    const meta = pyJson({
      ...old, playlist_id: id, saved_at: old.saved_at || now, refreshed_at: now, lists: LISTS.filter((name) => on.has(name)),
      count: head.count || videos.length, channel_url: head.channel_url, thumbnail_video: head.thumbnail_video || videos[0][1].id, saved_videos: videos.length,
    });
    if (row !== null) db.run("UPDATE collections SET title = ?, creator = ?, source_url = ?, metadata_json = ? WHERE id = ?", [head.title, head.channel, urlOf(id), meta, Number(row)]);
    else {
      db.run(
        "INSERT INTO collections (language_code, kind, title, creator, source_url, metadata_json) VALUES (?, 'youtube_playlist', ?, ?, ?, ?)",
        [lang, head.title, head.channel, urlOf(id), meta],
      );
    }
    const places = new Map(videos.map(([place, v]) => [v.id, place]));
    // a video taken out of the playlist on YouTube since it was last saved leaves it here too
    for (const [item, video] of db.rows("SELECT id, external_id FROM content_items WHERE json_extract(metadata_json, ?) IS NOT NULL", [path])) {
      if (!places.has(String(video))) db.run("UPDATE content_items SET metadata_json = json_remove(metadata_json, ?) WHERE id = ?", [path, Number(item)]);
    }
    let added = 0;
    for (const [place, video] of videos) {
      const isNew = db.value("SELECT 1 FROM content_items WHERE source = 'youtube' AND external_id = ?", [video.id]) === null;
      added += Number(isNew);
      const item = upsertVideo(db, lang, { ...video, tracks: [] }, "user_added");
      // (untouched when nothing changed: every write is a change to sync)
      db.run(
        `UPDATE content_items SET metadata_json = json_set(metadata_json, ?, ?${isNew ? ", '$.added_by_playlist', json('true')" : ""}), ` +
          "status = CASE WHEN status = 'candidate' THEN 'library' ELSE status END WHERE id = ? " +
          "AND (status = 'candidate' OR json_extract(metadata_json, ?) IS NOT ?)",
        [path, place, item, path, place],
      );
    }
    return added;
  });
}

/** Take the playlist off a list. Off its last one, videos you opened, watched, saved on their own or have in another
 * saved playlist stay as they are; the rest become suggestions again. */
function unsave(db: LocalDb, lang: string, id: string, list: string) {
  const path = memberPath(id);
  const row = savedRow(db, lang, id);
  const remaining = row ? listsOf(row.meta).filter((name) => name !== list) : [];
  const members = db.rows("SELECT id FROM content_items WHERE json_extract(metadata_json, ?) IS NOT NULL", [path]).map(([i]) => Number(i));
  if (row && remaining.length) {
    db.run("UPDATE collections SET metadata_json = ? WHERE id = ?", [pyJson({ ...row.meta, lists: remaining }), row.id]);
    return { playlist_id: id, saved: true, lists: remaining, videos: members.length };
  }
  db.tx(() => {
    db.run("UPDATE content_items SET metadata_json = json_remove(metadata_json, ?) WHERE json_extract(metadata_json, ?) IS NOT NULL", [path, path]);
    for (const item of members) {
      db.run(
        "UPDATE content_items SET status = 'candidate', origin = 'scraper', metadata_json = json_remove(metadata_json, '$.added_by_playlist') " +
          "WHERE id = ? AND status = 'library' AND last_opened_at IS NULL " +
          "AND (origin = 'scraper' OR json_extract(metadata_json, '$.added_by_playlist') IS NOT NULL) AND json_extract(metadata_json, '$.saved_at') IS NULL " +
          "AND (json_extract(metadata_json, '$.playlists') IS NULL OR json_extract(metadata_json, '$.playlists') = '{}') " +
          "AND NOT EXISTS (SELECT 1 FROM activity_sessions s WHERE s.content_item_id = content_items.id)",
        [item],
      );
    }
    db.run(
      "DELETE FROM collections WHERE language_code = ? AND kind = 'youtube_playlist' AND json_extract(metadata_json, '$.playlist_id') = ?", [lang, id],
    );
  });
  return { playlist_id: id, saved: false, lists: [], videos: members.length };
}

// ------------------------------------------------------------------------------------------------ levels, checked in the background

/** Of the next MEASURE_AHEAD you haven't watched, those nothing is known of yet (one looked at isn't again). */
function toMeasure(db: LocalDb, id: string): [number, string, string][] {
  const path = memberPath(id);
  return db
    .rows(
      `SELECT w.id, w.external_id, w.language_code FROM (SELECT ci.* FROM content_items ci WHERE ${MEMBER} AND NOT ${WATCHED_SQL} ` +
        "ORDER BY json_extract(ci.metadata_json, ?), ci.id LIMIT ?) w WHERE NOT EXISTS (SELECT 1 FROM transcripts t WHERE t.content_item_id = w.id) " +
        "AND NOT EXISTS (SELECT 1 FROM content_scores cs WHERE cs.content_item_id = w.id AND cs.estimated = 0) " +
        "AND json_extract(w.metadata_json, '$.captions') IS NULL",
      [path, path, MEASURE_AHEAD],
    )
    .map(([item, video, lang]) => [Number(item), String(video), String(lang)]);
}

const measuring = new WeakMap<LocalDb, Map<string, Promise<void>>>();
const resting = new WeakMap<LocalDb, number>();
/** Settled once the levels being checked now are. */
export const measured = (db: LocalDb): Promise<unknown> => Promise.all(measuring.get(db)?.values() ?? []);

/** Start checking the next videos' levels, unless that's running; true while there are some being checked. */
function measureAhead(db: LocalDb, lang: string, id: string, ctx: Context): boolean {
  const running = measuring.get(db) ?? new Map<string, Promise<void>>();
  measuring.set(db, running);
  if (running.has(id)) return true;
  // not over mobile data, nor while YouTube wants a pause or doesn't answer: the page then doesn't wait for them
  if (ctx.internet?.() === false || ctx.mobileData?.() || youtubeRefused(db, ctx) || Date.now() < (resting.get(db) ?? 0)) return false;
  if (!toMeasure(db, id).length) return false;
  running.set(id, measureAll(db, lang, id, ctx).catch(() => void resting.set(db, Date.now() + REST_MS)).finally(() => running.delete(id)));
  return true;
}

async function measureAll(db: LocalDb, lang: string, id: string, ctx: Context): Promise<void> {
  await ctx.ranks?.(lang).catch(() => undefined);
  let failures = 0;
  for (const [item, videoId, spoken] of toMeasure(db, id)) {
    if (ctx.live?.() === false) return;
    try {
      const video = await fetchVideo(videoId);
      const track = chooseTrack(video.tracks, spoken);
      const cues = track ? await fetchCues(track) : [];
      if (ctx.live?.() === false) return;
      const text = cues.map((c) => c.text);
      if (!track || !text.length) mergeMeta(db, item, { captions: "none" });
      else {
        mergeMeta(db, item, { captions: track.auto ? "auto_caption" : "manual", caption_track: track.lang });
        analyseItem(db, item, text);
      }
      failures = 0;
    } catch (error) {
      if (!(error instanceof YouTubeError)) throw error;
      if (error.problem === "refused") return markRefused(db, ctx);
      if (error.problem === "other") mergeMeta(db, item, { captions: "error" }); // for members, age-checked …
      if (++failures >= 4 || error.problem === "offline") return void resting.set(db, Date.now() + REST_MS);
    }
    await new Promise((resolve) => setTimeout(resolve, pace.ms));
  }
}

// ------------------------------------------------------------------------------------------------ the routes

route("GET", /^\/api\/playlists$/, (db, _m, q) => {
  const lang = requireLanguage(db, q.get("lang"));
  const wanted = q.get("list");
  return {
    playlists: savedRows(db, lang).flatMap(({ title, creator, meta }) => {
      const id = String(meta.playlist_id);
      const lists = listsOf(meta);
      if (wanted && !lists.includes(wanted)) return [];
      return [{
        playlist_id: id, url: urlOf(id), title, channel: creator, lists, count: meta.count ?? null, thumbnail_video: meta.thumbnail_video ?? null,
        saved_at: meta.saved_at, summary: summary(db, id),
      }];
    }),
  };
}, "offline");

/** A pasted link to a playlist or a channel: what to open. */
route("POST", /^\/api\/playlists\/open$/, async (db, _m, _q, body, ctx) => {
  const lang = requireLanguage(db, String(body?.lang ?? ""));
  const link = String(body?.link ?? "").slice(0, 500);
  const id = parsePlaylistId(link);
  if (id) return { playlist_id: id };
  if (!parseChannel(link)) throw new LocalApiError(422, "That doesn't look like a link to a YouTube playlist or channel.");
  const channel = await asked(db, ctx, resolveChannel(link, localeOf(db, lang)));
  // (one with nothing but Shorts has no list without them)
  const list = await walk(channelPlaylist(channel), localeOf(db, lang), 1).then((w) => w.videos.length > 0, () => false);
  return { playlist_id: channelPlaylist(channel, !list) };
}, "offline");

const within = (value: string | null, fallback: number, low: number, high: number) =>
  Math.min(high, Math.max(low, value !== null && /^\d+$/.test(value) ? Number(value) : fallback));

route("GET", /^\/api\/playlists\/([\w-]+)$/, (db, m, q, _b, ctx) => {
  const after = q.get("after");
  return page(
    db, requireLanguage(db, q.get("lang")), m[1], ctx, within(q.get("offset"), 0, 0, 5000), within(q.get("limit"), PAGE, 1, 100),
    after === null ? null : within(after, 0, 0, 5000),
  );
}, "offline");

route("POST", /^\/api\/playlists\/([\w-]+)\/save$/, async (db, m, _q, body, ctx) => {
  const lang = requireLanguage(db, String(body?.lang ?? ""));
  const list = String(body?.list ?? "later");
  if (!LISTS.includes(list)) throw new LocalApiError(422, `Unknown list '${list}': use one of ${LISTS.join(", ")}.`);
  const id = checked(m[1]);
  if (body?.saved === false) return unsave(db, lang, id, list);
  const added = store(db, lang, id, await asked(db, ctx, readWhole(db, lang, id)), [list], ctx);
  return { ...(await page(db, lang, id, ctx)), added };
}, "offline");
