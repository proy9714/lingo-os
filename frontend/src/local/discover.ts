// The phone finds new videos and articles itself (docs/PEERS.md, phase C) when its computer is out of reach or there is
// none: YouTube searches at your level and for native content, the channels you watch, and the articles of the news and learner sites of
// config/sources.yaml. Ports of services/discover.py, catalog.py and topup.py, smaller in what they ask for: a video is measured
// from its subtitles before it's suggested, none is only estimated from its channel, and the lists are kept shorter.
//
// A search runs in the page, a request or two at a time; the lists fill as it goes. What was looked at and left out
// (no subtitles, another language, unreadable) is remembered on this phone only, so it isn't fetched twice.
import { DISCOVERY, type FeedSource } from "../generated/discovery.ts";
import { analyseItem, importDocument, storeFoundVideo } from "./content-routes.ts";
import type { LocalDb } from "./db.ts";
import { looksLike, otherLanguageTitle, titleInAnother, titleKey } from "./detect.ts";
import { DocumentError, extractArticle, fetchText, readSource, type FeedEntry } from "./documents.ts";
import { refresh } from "./engine-routes.ts";
import { getProfile } from "./engine.ts";
import { exploreShows } from "./podcast-extras.ts";
import { prune as pruneSuggestionLog } from "./history.ts";
import { formatIn, nameKey, subjectIn } from "./labels.ts";
import { crowding, currentTaste, poolSize } from "./ranking.ts";
import {
  catalog, localDay, LocalApiError, nowOf, putSetting, pyJson, requireLanguage, route, setting, toIso, type Context,
} from "./router.ts";
import { leanings } from "./taste.ts";
import { answered, avoided, followable, followed, hostOf, hunt, isoDate, mostRead, newsAbout, resting, tend, TRIAL_SHARE, trends, type Tally } from "./web-sources.ts";
import {
  channelPlaylist, chooseTrack, fetchCues, fetchVideo, isChannelList, morePlaylist, openPlaylist, resolveChannel, searchVideos, YouTubeError, type Listing,
} from "./youtube.ts";

type Shelf = "watch" | "read";
/** Fewer than on the computer (150 and 40): each video is measured before it counts, over the phone's connection. */
export const POOL_TARGET: Record<Shelf, number> = { watch: 40, read: 20 };
const SHELVES: Shelf[] = ["watch", "read"];
const IN_BAND = DISCOVERY.defaults.keep_bands;
const STOP_AFTER_FAILURES = 4; // videos in a row that couldn't be asked about: something is wrong, not the videos
const SKIPPED_KEPT = 1500;
const CROWDED = 1 / 3; // a format or subject with more than this of a shelf's best places has enough of them
const PER_CHANNEL = 2; // videos of one channel measured in a run
const CHANNELS_PER_RUN = 4; // channels whose videos are listed in a run
const RESOLVED_PER_RUN = 4; // channels you watch whose address is asked for in a run
/** The pause between requests to YouTube (tests set it to 0). */
export const pace = { ms: 700 };

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export interface SearchJob {
  id: number;
  kind: "update_content";
  status: "running" | "done" | "failed";
  progress: number;
  result: { message: string };
  error: string | null;
  created_at: string;
  started_at: string;
  finished_at: string | null;
}

const jobs = new WeakMap<LocalDb, { job: SearchJob; done: Promise<void> }>();
const jobOf = (db: LocalDb) => jobs.get(db)?.job ?? null;
/** Settled once the search now running (if any) is over. */
export const searchOver = (db: LocalDb): Promise<void> => jobs.get(db)?.done ?? Promise.resolve();

// ------------------------------------------------------------------------------------------------ what to look for

function templated(templates: string[], topics: string[], level: string, run: number, count: number): string[] {
  if (!templates.length) return [];
  return Array.from({ length: count }, (_, n) => {
    const topic = topics.length ? topics[(run * 3 + n) % topics.length] : "";
    return templates[(run + n) % templates.length].replaceAll("{level}", level).replaceAll("{topic}", topic).trim().split(/\s+/).join(" ");
  });
}

/** Your leanings, turned away from what the shelf is already full of (discover.py widened). */
function widened(leaning: Map<string, number>, shares: Map<string, number>): Map<string, number> {
  const out = new Map(leaning);
  for (const [name, share] of shares) {
    const now = out.get(name) ?? 0;
    if (share > CROWDED && now > -1) out.set(name, Math.max(-0.95, now - 2 * (share - CROWDED) - 0.3));
  }
  return out;
}

/** Search words in a random order that leans to what you finish and asked for; what you never want isn't looked for. */
function preferred(options: string[], leaning: Map<string, number>): string[] {
  const keyed: [number, string][] = [];
  for (const option of options) {
    const words = option.replaceAll("{topic}", " ").replaceAll("{level}", " ");
    const pulls = [formatIn(words), subjectIn(words)].flatMap((name) => (name ? [leaning.get(name) ?? 0] : []));
    if (pulls.some((p) => p <= -1)) continue;
    keyed.push([Math.random() ** Math.exp(-1.5 * pulls.reduce((a, b) => a + b, 0)), option]);
  }
  return keyed.length ? keyed.sort((a, b) => b[0] - a[0]).map(([, option]) => option) : options;
}

/** The searches of a run with half of those for native content (rounded up) turned toward what you like. */
function leaningQueries(lang: string, level: string, run: number, leaning: Map<string, number>): string[] {
  const spec = DISCOVERY.languages[lang];
  const plain = queriesFor(lang, level, run);
  if (!spec?.native_searches.length || ![...leaning.values()].some((v) => Math.abs(v) >= 0.05)) return plain;
  const [lessons, native] = [plain.slice(0, 1), plain.slice(1)];
  if ((leaning.get("lesson") ?? 0) <= -0.3 && run % 2 === 0) native.push(...lessons.splice(0)); // enough lessons, or you asked for fewer
  const topics = preferred(spec.native_topics.length ? spec.native_topics : spec.topics.length ? spec.topics : [""], leaning);
  const yours = preferred(spec.native_searches, leaning).slice(0, Math.ceil(native.length / 2))
    .map((template, n) => template.replaceAll("{level}", level).replaceAll("{topic}", topics[n % topics.length]).trim().split(/\s+/).join(" "));
  return [...new Set([...lessons, ...yours, ...native])].slice(0, plain.length);
}

/** Below B2 most of what's made for native speakers is too hard. */
const isEarly = (level: string) => /^(A|B1|N[345])/.test(level);

/** This run's searches: a part made for learners, most for native speakers, other topics each run (discover.py _queries). */
export function queriesFor(lang: string, level: string, run: number, count = 3): string[] {
  const spec = DISCOVERY.languages[lang];
  if (!spec) return [];
  const topics = spec.topics.length ? spec.topics : [""];
  if (!spec.native_searches.length) return templated(spec.searches, topics, level, run, count);
  const learner = count >= 2 ? Math.max(1, Math.floor(count / 3)) : run % 2;
  const native = spec.searches.length ? count - learner : count;
  return [
    ...templated(spec.searches, topics, level, run, learner),
    ...templated(spec.native_searches, spec.native_topics.length ? spec.native_topics : topics, level, run, native),
  ];
}

function levelOf(db: LocalDb, lang: string): string {
  const profile = getProfile(db, lang);
  return String((lang === "ja" && profile?.level_alt) || profile?.level || "B1");
}

/** The language's variety you chose, e.g. pt-BR: whose YouTube and news are asked. */
export function localeOf(db: LocalDb, lang: string): string {
  const variant = db.value<string>("SELECT variant FROM languages WHERE code = ?", [lang]);
  return catalog.get(lang)?.variants.find((v) => v.id === variant)?.locale ?? DISCOVERY.languages[lang]?.locale ?? lang;
}

// ------------------------------------------------------------------------------------------------ YouTube asking for a pause

const pauseHours = (db: LocalDb) => Math.min(12, 2 ** Math.max(0, setting(db, "youtube.refusals", 1) - 1));

export function youtubeRefused(db: LocalDb, ctx: Context): boolean {
  const at = setting<string | null>(db, "youtube.refused_at", null);
  return at !== null && nowOf(ctx).getTime() - Date.parse(at) < pauseHours(db) * 3600_000;
}

export function markRefused(db: LocalDb, ctx: Context): void {
  putSetting(db, "youtube.refused_at", toIso(nowOf(ctx)));
  putSetting(db, "youtube.refusals", setting(db, "youtube.refusals", 0) + 1);
}

function markAnswered(db: LocalDb): void {
  if (setting(db, "youtube.refusals", 0)) putSetting(db, "youtube.refusals", 0);
}

// ------------------------------------------------------------------------------------------------ measuring what was found

const bandOf = (db: LocalDb, id: number) => db.value<string>("SELECT band FROM content_scores WHERE content_item_id = ?", [id]);

/** Near your level, or not known to be off it (no frequency list for the language). */
const fits = (band: string | null) => band === null || IN_BAND.includes(band);

const note = (db: LocalDb, id: number, band: string | null) =>
  db.run("UPDATE content_items SET metadata_json = json_patch(metadata_json, ?) WHERE id = ? AND origin = 'scraper'", [
    pyJson({ discovery: fits(band) ? "ok" : "off_level" }, false), id,
  ]);

export type Measured = { state: "ready"; id: number; band: string | null } | { state: "no_captions" | "other_language" };

/** Ask YouTube for a video's subtitles, work out its level from them, and keep it as a candidate. Throws YouTubeError. */
export async function measureVideo(db: LocalDb, lang: string, listing: Listing, via: string): Promise<Measured> {
  const video = await fetchVideo(listing.id);
  const track = chooseTrack(video.tracks, lang); // YouTube's machine translations don't count: only its own language
  const cues = track ? await fetchCues(track) : [];
  if (!track || !cues.length) return { state: "no_captions" };
  if (!looksLike(lang, cues.slice(0, 200).map((c) => c.text).join(" "))) return { state: "other_language" };
  const id = storeFoundVideo(db, lang, { ...video, channel: video.channel || listing.channel, duration: video.duration || listing.duration }, track, cues, {
    meta: { discovered_via: via, found_on: "phone", ...(listing.channel_url ? { channel_url: listing.channel_url } : {}) },
  });
  const band = bandOf(db, id);
  note(db, id, band);
  return { state: "ready", id, band };
}

/** Read an article, work out its level, and keep it as a candidate. Null: it's in another language. Throws DocumentError. */
export async function measureArticle(
  db: LocalDb, lang: string, url: string, via: string, site: string | null, more: { learner?: boolean; image?: string | null; published?: string | null } = {},
): Promise<{ id: number; band: string | null } | null> {
  const doc = extractArticle(await fetchText(url), url);
  if (!looksLike(lang, doc.paragraphs.join(" "))) return null;
  const id = importDocument(db, lang, doc, "article", "web", url, {
    creator: site,
    meta: {
      discovered_via: via, found_on: "phone", ...(site ? { site } : {}), ...(more.image ? { image: more.image } : {}),
      ...(more.learner ? { audience: "learner" } : {}),
    },
  });
  if (more.published) db.run("UPDATE content_items SET published_at = ? WHERE id = ? AND published_at IS NULL", [more.published, id]);
  // one your computer found (its text stays there) is measured from the text read here
  if (bandOf(db, id) === null) analyseItem(db, id, doc.paragraphs);
  const band = bandOf(db, id);
  note(db, id, band);
  return { id, band };
}

/** What this phone looked at and left out: not fetched again. */
class Skipped {
  private readonly db: LocalDb;
  private readonly key: string;
  private readonly ids: Set<string>;
  constructor(db: LocalDb, lang: string) {
    this.db = db;
    this.key = `discover.skipped.${lang}`;
    this.ids = new Set(setting<string[]>(db, this.key, []));
  }
  has(id: string) {
    return this.ids.has(id);
  }
  add(id: string) {
    this.ids.add(id);
    putSetting(this.db, this.key, [...this.ids].slice(-SKIPPED_KEPT));
  }
}

const known = (db: LocalDb, source: "youtube" | "web", id: string) =>
  db.value("SELECT 1 FROM content_items WHERE source = ? AND (external_id = ? OR source_url = ?)", [source, id, id]) !== null;

function watchedTitles(db: LocalDb, lang: string): Set<string> {
  const rows = db.rows(
    "SELECT s.title FROM activity_sessions s WHERE s.language_code = ? AND s.title IS NOT NULL UNION SELECT ci.title FROM content_items ci " +
      "WHERE ci.language_code = ? AND EXISTS (SELECT 1 FROM activity_sessions s WHERE s.content_item_id = ci.id)",
    [lang, lang],
  );
  return new Set(rows.map(([title]) => titleKey(String(title))).filter((key) => [...key].length >= 8));
}

// ------------------------------------------------------------------------------------------------ the channels you like

interface Channel {
  id: number;
  name: string;
  target: string;
}

/** The channels suggestions come from (services/catalog.py): your computer's, those you watch, and those you saved. */
const channelRows = (db: LocalDb, lang: string) =>
  db
    .rows(
      "SELECT id, name, target, enabled, last_fetched_at, level_label, json_extract(config_json, '$.channel') FROM content_sources " +
        "WHERE language_code = ? AND kind = 'youtube_channel' ORDER BY name COLLATE NOCASE, id",
      [lang],
    )
    .map(([id, name, target, enabled, at, label, channel]) => ({
      id: Number(id), name: String(channel ?? name), target: String(target), enabled: Boolean(enabled), at: String(at ?? ""), label: label as string | null,
    }));

/** Channels you've watched two videos of, or saved, become sources too, as on the computer (the row syncs). Their
 * address is known from how the video was found, or asked of YouTube: a few in a run. Throws when it wants a pause. */
async function addYourChannels(db: LocalDb, lang: string): Promise<void> {
  const rows = channelRows(db, lang);
  const names = new Set(rows.map((r) => nameKey(r.name)));
  const targets = new Set(rows.map((r) => r.target));
  const add = (name: string, url: string, via: string) => {
    names.add(nameKey(name));
    if (targets.has(url)) return;
    targets.add(url);
    db.run(
      "INSERT OR IGNORE INTO content_sources (language_code, kind, name, target, origin, enabled, fetch_every_hours, config_json) " +
        "VALUES (?, 'youtube_channel', ?, ?, 'discovered', 1, 24, ?)",
      [lang, name.slice(0, 200), url, pyJson({ via, channel: name })],
    );
  };
  for (const [name, url, list] of db.rows(
    "SELECT title, json_extract(metadata_json, '$.channel_url'), json_extract(metadata_json, '$.playlist_id') FROM collections WHERE language_code = ? " +
      "AND kind = 'youtube_playlist' AND json_extract(metadata_json, '$.saved_at') IS NOT NULL",
    [lang],
  )) if (isChannelList(String(list)) && url) add(String(name), String(url), "saved");
  const tried = new Set(setting<string[]>(db, `catalog.resolved.${lang}`, []));
  let asked = 0;
  for (const [creator, video, known] of db.rows(
    "SELECT ci.creator, MAX(ci.external_id), MAX(json_extract(ci.metadata_json, '$.channel_url')) FROM content_items ci WHERE ci.language_code = ? " +
      "AND ci.source = 'youtube' AND ci.creator IS NOT NULL AND EXISTS (SELECT 1 FROM activity_sessions s WHERE s.content_item_id = ci.id) " +
      "GROUP BY ci.creator HAVING COUNT(*) >= 2 ORDER BY COUNT(*) DESC",
    [lang],
  )) {
    const name = String(creator);
    if (names.has(nameKey(name)) || tried.has(nameKey(name))) continue;
    if (known) {
      add(name, String(known), "history");
      continue;
    }
    if (asked++ >= RESOLVED_PER_RUN) break;
    try {
      const url = (await fetchVideo(String(video))).channel_url;
      if (url) add(name, url, "history");
    } catch (error) {
      if (error instanceof YouTubeError && error.problem === "refused") throw error;
      if (error instanceof YouTubeError && error.problem === "offline") return;
    }
    tried.add(nameKey(name));
    putSetting(db, `catalog.resolved.${lang}`, [...tried].sort());
    await wait(pace.ms);
  }
}

/** New videos of the channels you like most, then of those not looked at for longest. */
async function listChannels(run: Run, suits: (v: Listing) => boolean): Promise<[string, Listing[]][]> {
  const { db, lang, ctx, stats } = run;
  await addYourChannels(db, lang);
  const taste = currentTaste(db, lang, ctx);
  const liked = (name: string) => Math.round((taste.channels.get(nameKey(name)) ?? 0) * 10);
  const channels = channelRows(db, lang)
    .filter((c) => c.enabled && taste.wishes.channel.get(nameKey(c.name)) !== -1)
    .sort((a, b) => liked(b.name) - liked(a.name) || (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  // half of them the ones you like most, the others by turns, so each is looked at in time
  const favourites = channels.slice(0, CHANNELS_PER_RUN / 2);
  const byTurns = channels.slice(CHANNELS_PER_RUN / 2).sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  const locale = localeOf(db, lang);
  const ids = setting<Record<string, string>>(db, "youtube.channel_ids", {}); // "@name" in a channel's address: asked once
  const out: [string, Listing[]][] = [];
  for (const channel of [...favourites, ...byTurns].slice(0, CHANNELS_PER_RUN) as Channel[]) {
    if (gone(run)) return out;
    let result: string;
    try {
      const list = channelPlaylist((ids[channel.target] ??= await resolveChannel(channel.target, locale)));
      putSetting(db, "youtube.channel_ids", ids);
      const first = await openPlaylist(list, locale, true);
      let found = first.videos.map(([, v]) => v);
      let fresh = found.filter(suits);
      // all of the newest seen already: the page after them
      if (!fresh.length && first.next) {
        await wait(pace.ms);
        found = found.concat((await morePlaylist(first.next, first.places, locale, true)).videos.map(([, v]) => v));
        fresh = found.filter(suits);
      }
      stats.listed += found.length;
      if (fresh.length) out.push([`channel: ${channel.name}`, fresh]);
      result = `ok, ${found.length} listed, ${fresh.length} new`;
    } catch (error) {
      if (!(error instanceof YouTubeError) || error.problem === "refused") throw error;
      failed(run, channel.name, error);
      if (error.problem === "offline") return out; // the searches will say so
      result = `error: ${error.message}`.slice(0, 200);
    }
    db.run("UPDATE content_sources SET last_fetched_at = ?, last_status = ? WHERE id = ?", [toIso(nowOf(ctx)), result, channel.id]);
    await wait(pace.ms);
  }
  return out;
}

// ------------------------------------------------------------------------------------------------ a run

interface Run {
  db: LocalDb;
  lang: string;
  ctx: Context;
  number: number;
  stats: { listed: number; checked: number; added: number; off_level: number; errors: string[]; added_titles: string[]; stopped_early: boolean; sites_added?: string[] };
  /** places asked, and those that couldn't be reached: all of them means there's no connection */
  asked: number;
  unreachable: number;
  say(fraction: number, message: string): void;
}

const gone = (run: Run) => run.ctx.live?.() === false;

function failed(run: Run, what: string, error: unknown): void {
  run.stats.errors.push(`${what}: ${(error as Error).message}`.slice(0, 200));
}

async function findVideos(run: Run, from: number, to: number): Promise<void> {
  const { db, lang, ctx, stats } = run;
  const { per_run, min_minutes, max_minutes } = DISCOVERY.defaults;
  const queries = leaningQueries(lang, levelOf(db, lang), run.number, widened(leanings(currentTaste(db, lang, ctx)), crowding(db, lang, "watch", ctx)));
  const skipped = new Skipped(db, lang);
  const watched = watchedTitles(db, lang);
  const seen = new Set<string>();
  const suits = (v: Listing) => {
    if (seen.has(v.id) || skipped.has(v.id) || v.duration === null || v.duration < min_minutes * 60 || v.duration > max_minutes * 60) return false;
    if (known(db, "youtube", v.id) || watched.has(titleKey(v.title)) || otherLanguageTitle(v.title, lang)) return false;
    seen.add(v.id);
    return true;
  };
  const lists: [string, Listing[]][] = [];
  run.say(from, "looking at the channels you watch");
  try {
    lists.push(...(await listChannels(run, suits)));
  } catch (error) {
    failed(run, "channels", error);
    if (error instanceof YouTubeError && error.problem === "refused") {
      markRefused(db, ctx);
      stats.stopped_early = true;
      return;
    }
  }
  for (const [n, query] of queries.entries()) {
    if (gone(run)) return;
    run.say(from + (to - from) * 0.2 * (n / queries.length), `searching YouTube: ${query}`);
    run.asked += 1;
    try {
      const locale = localeOf(db, lang);
      const first = await searchVideos(query, locale);
      const fresh = first.videos.filter(suits);
      stats.listed += first.videos.length;
      // the first page seen before: the next one too
      if (fresh.length < per_run / 2 && first.next) {
        await wait(pace.ms);
        const second = await searchVideos(query, locale, first.next).catch(() => null);
        stats.listed += second?.videos.length ?? 0;
        fresh.push(...(second?.videos ?? []).filter(suits));
      }
      lists.push([`search: ${query}`, fresh]);
    } catch (error) {
      failed(run, `search '${query}'`, error);
      const problem = error instanceof YouTubeError ? error.problem : "other";
      if (problem === "offline") run.unreachable += 1;
      if (problem === "refused") {
        markRefused(db, ctx);
        stats.stopped_early = true;
        return;
      }
    }
    await wait(pace.ms);
  }
  // what came out in the last days, from any channel: a new one is found by its first videos (discover.py _recent_uploads)
  const topics = DISCOVERY.languages[lang]?.native_topics ?? [];
  const recent = new Set<string>();
  if (topics.length && !gone(run)) {
    const level = levelOf(db, lang);
    const leaning = leanings(currentTaste(db, lang, ctx));
    const early = isEarly(level) && (leaning.get("lesson") ?? 0) > -0.3; // below B2 most new native uploads are too hard: this week's for learners by turns
    const lesson = early ? templated(DISCOVERY.languages[lang]?.searches ?? [], DISCOVERY.languages[lang]?.topics ?? [""], level, run.number + 1, 1)[0] : undefined;
    const topic = run.number % 2 ? (lesson ?? topics[(run.number * 7 + 3) % topics.length]) : preferred(topics, leaning)[0];
    run.say(from + (to - from) * 0.2, "looking for videos from the last days");
    try {
      const { videos } = await searchVideos(topic, localeOf(db, lang), null, true);
      const fresh = videos.filter((v) => !titleInAnother(lang, v.title) && suits(v)); // YouTube mixes in what it likes
      stats.listed += videos.length;
      fresh.forEach((v) => recent.add(v.id));
      lists.unshift([`new this week: ${topic}`, fresh]);
    } catch (error) {
      failed(run, "new videos", error);
      if (error instanceof YouTubeError && error.problem === "refused") {
        markRefused(db, ctx);
        stats.stopped_early = true;
        return;
      }
    }
    await wait(pace.ms);
  }
  // a video from each channel and search in turn, not all from one channel
  const plan: [string, Listing][] = [];
  const channels = new Map<string, number>();
  while (plan.length < per_run && lists.some(([, list]) => list.length)) {
    for (const [query, list] of lists) {
      const video = list.shift();
      if (!video || plan.length >= per_run) continue;
      const count = channels.get(video.channel ?? video.id) ?? 0;
      if (count >= PER_CHANNEL) continue;
      channels.set(video.channel ?? video.id, count + 1);
      plan.push([query, video]);
    }
  }
  let failures = 0;
  const start = from + (to - from) * 0.2;
  for (const [n, [via, video]] of plan.entries()) {
    if (gone(run)) return;
    run.say(start + (to - start) * (n / plan.length), `checking video ${n + 1} of ${plan.length}: ${video.title.slice(0, 60)}`);
    try {
      const measured = await measureVideo(db, lang, video, via);
      stats.checked += 1;
      failures = 0;
      markAnswered(db);
      if (measured.state === "ready" && recent.has(video.id)) // about when: the search says "this week"
        db.run("UPDATE content_items SET published_at = ? WHERE id = ? AND published_at IS NULL", [toIso(new Date(nowOf(ctx).getTime() - 3 * 86_400_000)), measured.id]);
      if (measured.state !== "ready") skipped.add(video.id);
      else if (fits(measured.band)) {
        stats.added += 1;
        stats.added_titles.push(video.title);
      } else stats.off_level += 1;
    } catch (error) {
      failed(run, video.title.slice(0, 60), error);
      const problem = error instanceof YouTubeError ? error.problem : "other";
      if (problem === "refused") {
        markRefused(db, ctx);
        stats.stopped_early = true;
        return;
      }
      if (problem === "other") skipped.add(video.id); // private, for members, age-checked …
      if (++failures >= STOP_AFTER_FAILURES) return;
    }
    await wait(pace.ms);
  }
}

/** A feed of the app's own list, one found by itself, or what a search of the open web gave (`entries`). */
type Source = FeedSource & { found?: boolean; entries?: FeedEntry[] };
const FEEDS_PER_RUN = 14;
const OPEN_PER_RUN = 3; // articles of a run from each open search

/** What the open web has today, shaped like feeds: articles about your topics and today's from any site, and
 * Wikipedia's most-read pages; and a page of every site that came up (discover.py _open_web). */
async function openWeb(run: Run, leaning: Map<string, number>): Promise<{ sources: Source[]; pages: string[] }> {
  const { db, lang } = run;
  const locale = localeOf(db, lang);
  const spec = DISCOVERY.languages[lang];
  const topics = spec?.native_topics.length ? spec.native_topics : (spec?.topics ?? []);
  const today = await trends(locale).catch(() => ({ terms: [] as string[], pages: [] as string[] }));
  const searches = topics.length ? [preferred(topics, leaning)[0], topics[(run.number * 5 + 2) % topics.length]] : [];
  if (today.terms.length) searches.push(today.terms[run.number % today.terms.length]);
  const [read, ...news] = await Promise.all([
    mostRead(lang, nowOf(run.ctx)).catch(() => []),
    ...[...new Set(searches)].map((q) => newsAbout(locale, q).then((found) => found.filter((f) => !avoided(f.url)).map((f) => ({ ...f, published: f.published ?? undefined, via: `search: ${q}` })), () => [])),
  ]);
  const hits: FeedEntry[] = [];
  for (let n = 0; n < Math.max(0, ...news.map((list) => list.length)); n++) for (const list of news) if (list[n]) hits.push(list[n]);
  const source = (name: string, url: string, entries: FeedEntry[]): Source => ({ name, url, learner: false, about: "", found: true, entries });
  const sources = [
    ...(hits.length ? [source("News search", `search:news:${lang}`, hits)] : []),
    ...(read.length ? [source("Wikipedia", `search:wikipedia:${lang}`, read.map((r) => ({ title: r.title, url: r.url, site: r.site, via: "Wikipedia: most read today" })))] : []),
  ];
  const sites = new Map<string, string>();
  // sites to follow come from the topics only: what's trending is mostly celebrities and football, and so are its sites
  const trending = new Set(today.terms.map((t) => `search: ${t}`));
  for (const { url, via } of hits) if (!trending.has(via ?? "") && followable(url) && !avoided(url) && !sites.has(hostOf(url))) sites.set(hostOf(url), url);
  return { sources, pages: [...sites.values()] };
}

/** What a feed, or the page of a site without one, has now; an encyclopaedia's page leads to others through any of its links. */
async function readFeed(feed: Source): Promise<FeedEntry[]> {
  const read = async (url: string) => readSource(await fetchText(url), url, feed.links);
  const found = await read(feed.url);
  if (!feed.links || !found.length) return found;
  return [...found, ...(await read(found[Math.floor(Math.random() * found.length)].url).catch(() => []))];
}

const keepRate = (t: Tally | undefined) => ((t?.kept ?? 0) + 1) / ((t?.tried ?? 0) + 2);
const feedsOff = (db: LocalDb, lang: string) => new Set(setting<string[]>(db, `discover.feeds_off.${lang}`, []));

async function findArticles(run: Run, from: number, to: number): Promise<void> {
  const { db, lang, stats } = run;
  const { articles_per_run, per_feed } = DISCOVERY.defaults;
  const rule = DISCOVERY.feed_rule;
  const tallies = setting<Record<string, Tally>>(db, `feed_stats.${lang}`, {});
  const off = feedsOff(db, lang);
  const skipped = new Skipped(db, lang);
  const taste = currentTaste(db, lang, run.ctx);
  const leaning = leanings(taste);
  const full = widened(new Map(), crowding(db, lang, "read", run.ctx));
  const never = (f: FeedSource) => taste.wishes.channel.get(nameKey(f.name)) === -1 || (leaning.get(f.about) ?? 0) <= -1;
  // how often its articles land at your level, times how much you read the site and what it's about
  const worth = (f: FeedSource) =>
    keepRate(tallies[f.url]) * Math.exp(0.7 * ((taste.channels.get(nameKey(f.name)) ?? 0) + (leaning.get(f.about) ?? 0) + (full.get(f.about) ?? 0)));
  // a site whose articles keep landing off your level is read less often (your level moves, so not never)
  const now = nowOf(run.ctx);
  const listed = DISCOVERY.languages[lang]?.feeds ?? [];
  const own: Source[] = [...listed, ...followed(db, lang).filter((f) => !listed.some((l) => l.url === f.url))];
  let feeds: Source[] = own
    .filter((f) => !off.has(f.url) && !never(f) && !resting(tallies[f.url], now))
    .filter((f) => (tallies[f.url]?.tried ?? 0) < rule.tries || keepRate(tallies[f.url]) >= rule.min_rate || run.number % rule.retry_every === 0)
    .sort((a, b) => worth(b) - worth(a));
  if (feeds.length > FEEDS_PER_RUN) { // the best ones every time, the others by turns
    const half = FEEDS_PER_RUN / 2;
    const read = (f: Source) => tallies[f.url]?.read_at ?? "";
    feeds = [...feeds.slice(0, half), ...feeds.slice(half).sort((a, b) => (read(a) < read(b) ? -1 : read(a) > read(b) ? 1 : 0)).slice(0, FEEDS_PER_RUN - half)];
  }
  run.say(from, "looking at what's new on the web");
  const open = await openWeb(run, widened(leaning, full));
  feeds.push(...open.sources);
  if (!feeds.length || gone(run)) return;
  run.say(from, `reading ${feeds.length} sites`);
  const queues: [Source, FeedEntry[]][] = [];
  const answers = await Promise.all(
    feeds.map(async (feed) => feed.entries ?? readFeed(feed).catch((error: unknown) => error as Error).catch((error: unknown) => error as Error)),
  );
  // the run's articles are shared out among the sites that answered
  const total = feeds.reduce((sum, f, i) => sum + (answers[i] instanceof Error ? 0 : worth(f)), 0);
  const taken = new Set<string>();
  const early = isEarly(levelOf(db, lang));
  answers.forEach((entries, i) => {
    const feed = feeds[i];
    const tally = (tallies[feed.url] ??= { tried: 0, kept: 0 });
    tally.read_at = toIso(now);
    if (!feed.entries) run.asked += 1;
    // a phone without a connection says nothing about the site
    if (!(entries instanceof DocumentError && entries.unreachable)) answered(tally, !(entries instanceof Error), now);
    if (entries instanceof Error) {
      if (entries instanceof DocumentError && entries.unreachable) run.unreachable += 1;
      failed(run, feed.name, entries);
      return;
    }
    stats.listed += entries.length;
    const quota = feed.entries ? OPEN_PER_RUN : Math.min(per_feed, Math.max(early && feed.learner ? per_feed : 2, Math.round((articles_per_run * worth(feed)) / total)));
    const fresh = entries.filter((e) => !taken.has(e.url) && !skipped.has(e.url) && !known(db, "web", e.url)).slice(0, quota);
    fresh.forEach((e) => taken.add(e.url));
    if (fresh.length) queues.push([feed, fresh]);
  });
  putSetting(db, `feed_stats.${lang}`, tallies);
  const plan: [Source, FeedEntry][] = [];
  let trials = Math.max(1, Math.round(articles_per_run * TRIAL_SHARE)); // sites on trial get their share of a run, not more
  const forLearners = early ? queues.filter(([feed]) => feed.learner) : [];
  const half = Math.floor(articles_per_run / 2);
  while (plan.length < half && forLearners.some(([, list]) => list.length)) { // half of an early learner's articles are easy ones
    for (const [feed, list] of forLearners) if (list.length && plan.length < half) plan.push([feed, list.shift()!]);
  }
  while (plan.length < articles_per_run && queues.some(([, list]) => list.length)) {
    for (const [feed, list] of queues) {
      const trial = feed.found && !feed.entries && (tallies[feed.url]?.tried ?? 0) < rule.tries;
      if (trial && trials <= 0) list.length = 0;
      const entry = list.shift();
      if (entry && trial) trials -= 1;
      if (entry && plan.length < articles_per_run) plan.push([feed, entry]);
    }
  }
  const start = from + (to - from) * 0.2;
  for (const [n, [feed, entry]] of plan.entries()) {
    if (gone(run)) return;
    run.say(start + (to - start) * (n / plan.length), `reading article ${n + 1} of ${plan.length}: ${entry.title.slice(0, 60)}`);
    try {
      const found = await measureArticle(db, lang, entry.url, entry.via ?? `feed: ${feed.name}`, entry.site ?? feed.name, { learner: feed.learner, published: isoDate(entry.published, now) });
      stats.checked += 1;
      if (!found) skipped.add(entry.url);
      const kept = found !== null && fits(found.band);
      const tally = tallies[feed.url];
      tally.tried += 1;
      tally.kept += Number(kept);
      putSetting(db, `feed_stats.${lang}`, tallies);
      if (kept) {
        stats.added += 1;
        stats.added_titles.push(entry.title);
      } else if (found) stats.off_level += 1;
    } catch (error) {
      failed(run, entry.url, error);
      if (!(error instanceof DocumentError && error.unreachable)) skipped.add(entry.url);
    }
  }
  if (gone(run)) return;
  stats.sites_added = await hunt(db, lang, listed.map((f) => f.url), open.pages, now, () => !gone(run));
  if (gone(run)) return;
  tend(db, lang, tallies, now);
  putSetting(db, `feed_stats.${lang}`, tallies);
}

/** Forget finds nobody opened: after 30 days, four times as long when they fit your level (discover.py prune). Only
 * this phone's own: a computer looks after its finds itself. */
export function prune(db: LocalDb, lang: string, now: Date): number {
  const before = (days: number) => toIso(new Date(now.getTime() - days * 86_400_000));
  const days = DISCOVERY.defaults.prune_days;
  return db.run(
    "DELETE FROM content_items WHERE language_code = ? AND origin = 'scraper' AND status = 'candidate' AND last_opened_at IS NULL " +
      "AND json_extract(metadata_json, '$.found_on') = 'phone' AND json_extract(metadata_json, '$.saved_at') IS NULL " +
      "AND json_extract(metadata_json, '$.opinion') IS NULL AND added_at < ? " +
      "AND (added_at < ? OR COALESCE((SELECT band FROM content_scores cs WHERE cs.content_item_id = content_items.id), '') " +
      `NOT IN (${IN_BAND.map((b) => `'${b}'`).join(", ")})) ` +
      "AND NOT EXISTS (SELECT 1 FROM activity_sessions s WHERE s.content_item_id = content_items.id)",
    [lang, before(days), before(days * 4)],
  ).changes;
}

const NO_INTERNET = "No internet connection: new videos and articles can be looked for once there is one.";

/** Start looking, in the background; `jobs` holds how far it is. */
function startSearch(db: LocalDb, lang: string, ctx: Context, shelves: Shelf[]): SearchJob {
  const started = toIso(nowOf(ctx));
  // one that was cut off (the app was closed meanwhile) is over
  db.run("UPDATE scrape_runs SET status = 'failed', finished_at = ? WHERE status = 'running'", [started]);
  const number = Number(db.value("SELECT COUNT(*) FROM scrape_runs WHERE language_code = ?", [lang]) ?? 0);
  const id = db.run("INSERT INTO scrape_runs (language_code, status, started_at) VALUES (?, 'running', ?)", [lang, started]).lastId;
  const job: SearchJob = {
    id, kind: "update_content", status: "running", progress: 0, result: { message: "starting" }, error: null,
    created_at: started, started_at: started, finished_at: null,
  };
  const run: Run = {
    db, lang, ctx, number, asked: 0, unreachable: 0,
    stats: { listed: 0, checked: 0, added: 0, off_level: 0, errors: [], added_titles: [], stopped_early: false },
    say(fraction, message) {
      job.progress = fraction;
      job.result = { message };
    },
  };
  const finish = (status: "done" | "partial" | "failed", error: string | null) => {
    job.status = status === "failed" ? "failed" : "done";
    job.error = error;
    job.progress = 1;
    job.finished_at = toIso(nowOf(ctx));
    if (gone(run)) return;
    db.run("UPDATE scrape_runs SET status = ?, candidates_found = ?, candidates_added = ?, stats_json = ?, finished_at = ? WHERE id = ?", [
      status, run.stats.listed, run.stats.added, pyJson(run.stats, false), job.finished_at, id,
    ]);
  };
  const done = (async () => {
    try {
      await ctx.ranks?.(lang);
      // articles first: a few requests, and there's something to read while the videos are measured
      const read = shelves.includes("read") ? (shelves.includes("watch") ? 0.35 : 1) : 0;
      if (read) await findArticles(run, 0.02, read);
      if (shelves.includes("watch") && !gone(run)) await findVideos(run, Math.max(0.02, read), 1);
      if (gone(run)) return finish("failed", null);
      if (run.asked > 0 && run.unreachable === run.asked) return finish("failed", NO_INTERNET);
      prune(db, lang, nowOf(ctx));
      await exploreShows(db, lang, ctx).catch(() => 0); // new podcasts, once a day
      finish(run.stats.errors.length ? "partial" : "done", null);
    } catch (error) {
      finish("failed", `The search stopped: ${(error as Error).message}`.slice(0, 200));
    }
  })();
  jobs.set(db, { job, done });
  return job;
}

// ------------------------------------------------------------------------------------------------ when to look

const lastKey = (lang: string, shelf: Shelf) => `discover.auto_last.${lang}.${shelf}`;

function status(db: LocalDb, lang: string, ctx: Context) {
  const count = (shelf: Shelf) => poolSize(db, lang, shelf, IN_BAND);
  const pools = { watch: count("watch"), read: count("read") };
  const job = jobOf(db);
  const last = db.value<string>("SELECT started_at FROM scrape_runs WHERE language_code = ? ORDER BY id DESC LIMIT 1", [lang]);
  const refused = youtubeRefused(db, ctx);
  const pause = refused ? pauseHours(db) * 60 : DISCOVERY.cooldown_minutes.watch;
  return {
    language: lang, auto: setting(db, "discover.auto", true), pools, estimated: 0, targets: POOL_TARGET,
    low: SHELVES.filter((s) => pools[s] < POOL_TARGET[s]), searching: job?.status === "running", job: job && { ...job }, last_search_at: last,
    waiting_for_wifi: ctx.mobileData?.() === true, youtube_refused: refused, next_auto_at: last ? toIso(new Date(Date.parse(last) + pause * 60_000)) : null,
  };
}

function due(db: LocalDb, lang: string, shelf: Shelf, atEnd: boolean, now: Date): boolean {
  const last = setting<string | null>(db, lastKey(lang, shelf), null);
  const minutes = atEnd ? DISCOVERY.cooldown_minutes.at_end : DISCOVERY.cooldown_minutes[shelf];
  return last === null || now.getTime() - Date.parse(last) >= minutes * 60_000;
}

/** Look for more when a list runs low (topup.py maybe_top_up). `force`: you pressed the button, so no waiting. */
export function maybeTopUp(db: LocalDb, lang: string, ctx: Context, opts: { force?: boolean; shelf?: string | null; atEnd?: boolean; daily?: boolean } = {}) {
  const state = status(db, lang, ctx);
  const no = (reason: string) => ({ ...state, queued: false as const, reason });
  if (state.searching) return no("already searching");
  if (!opts.force && !state.auto) return no("automatic search is off");
  if (ctx.internet?.() === false) {
    if (opts.force) throw new LocalApiError(503, NO_INTERNET);
    return no("no internet connection");
  }
  // what you didn't ask for doesn't use up a data plan
  if (!opts.force && ctx.mobileData?.()) return no("waiting for Wi-Fi");
  const shelf = SHELVES.find((s) => s === opts.shelf);
  let wanted = opts.force && !shelf ? SHELVES : SHELVES.filter((s) => (state.low.includes(s) && !(opts.force && shelf)) || (s === shelf && (opts.force || opts.atEnd)));
  if (!opts.force && !opts.daily) wanted = wanted.filter((s) => due(db, lang, s, Boolean(opts.atEnd) && s === shelf, nowOf(ctx)));
  const refused = state.youtube_refused && wanted.includes("watch");
  if (state.youtube_refused) wanted = wanted.filter((s) => s !== "watch");
  if (!wanted.length) return no(refused ? "YouTube asked to slow down" : state.low.length ? "searched recently" : "enough suggestions");
  for (const s of wanted) putSetting(db, lastKey(lang, s), toIso(nowOf(ctx)));
  const job = startSearch(db, lang, ctx, wanted);
  return { ...status(db, lang, ctx), queued: true as const, reason: undefined, job_id: job.id, shelves: wanted };
}

route("GET", /^\/api\/discover\/pool$/, (db, _m, q, _b, ctx) => status(db, requireLanguage(db, q.get("lang")), ctx), "offline");

route("POST", /^\/api\/discover\/top-up$/, (db, _m, _q, body, ctx) =>
  maybeTopUp(db, requireLanguage(db, String(body?.lang ?? "")), ctx, {
    force: Boolean(body?.force), shelf: body?.shelf ? String(body.shelf) : null, atEnd: Boolean(body?.at_end),
  }), "offline");

route("POST", /^\/api\/discover\/run$/, (db, _m, _q, body, ctx) => {
  const lang = requireLanguage(db, String(body?.lang ?? ""));
  const result = maybeTopUp(db, lang, ctx, { force: true });
  if (result.queued || result.searching) return { job_id: result.job?.id };
  throw new LocalApiError(409, result.reason ?? "Nothing to look for just now.");
}, "offline");

route("GET", /^\/api\/discover\/status$/, (db) => ({
  job: jobOf(db) && { ...jobOf(db) },
  runs: db.rows("SELECT id, language_code, status, candidates_found, candidates_added, stats_json, started_at, finished_at FROM scrape_runs ORDER BY id DESC LIMIT 6")
    .map(([id, language, state, listed, added, stats, started_at, finished_at]) => {
      const s = JSON.parse(String(stats || "{}")) as Partial<Run["stats"]>;
      return {
        id, language, status: state, listed, added, started_at, finished_at, errors: (s.errors ?? []).slice(0, 5),
        added_titles: (s.added_titles ?? []).slice(0, 12), stopped_early: s.stopped_early ?? false,
      };
    }),
}), "offline");

/** The first opening of the day: your level from what you did, everything scored against it, then a look for more. */
route("POST", /^\/api\/discover\/daily$/, (db, _m, _q, body, ctx) => {
  const lang = requireLanguage(db, String(body?.lang ?? ""));
  const today = localDay(nowOf(ctx));
  const key = `daily.last.${lang}`;
  if (setting<string | null>(db, key, null) === today) return { language: lang, ran: false, date: today, reason: "already refreshed today" };
  putSetting(db, key, today);
  pruneSuggestionLog(db, nowOf(ctx));
  refresh(db, lang, ctx);
  const found = maybeTopUp(db, lang, ctx, { daily: true });
  return { language: lang, ran: true, date: today, jobs: [], search: found.queued ? "queued" : found.reason };
}, "offline");

route("PUT", /^\/api\/discover\/auto$/, (db, _m, _q, body) => {
  putSetting(db, "discover.auto", Boolean(body?.enabled));
  return { enabled: Boolean(body?.enabled) };
}, "offline");

// ------------------------------------------------------------------------------------------------ the sites it reads

const CODES = Object.keys(DISCOVERY.languages).sort();
/** A site in the app's own list has no row, so no row number: a negative one stands for it. */
const feedId = (lang: string, n: number) => -(CODES.indexOf(lang) * 1000 + n + 1);

route("GET", /^\/api\/sources$/, (db, _m, q) => {
  const lang = requireLanguage(db, q.get("lang"));
  const off = feedsOff(db, lang);
  const feeds = (DISCOVERY.languages[lang]?.feeds ?? []).map((feed, n) => ({
    id: feedId(lang, n), kind: "rss", name: feed.name, target: feed.url, origin: "app", level_label: feed.learner ? "for learners" : null,
    enabled: !off.has(feed.url), last_fetched_at: null as string | null, last_status: null, config: {},
  }));
  const channels = channelRows(db, lang).map((c) => ({
    id: c.id, kind: "youtube_channel", name: c.name, target: c.target, origin: "discovered", level_label: c.label, enabled: c.enabled,
    last_fetched_at: c.at || null, last_status: null, config: {},
  }));
  const found = db.rows("SELECT id, name, target, enabled, config_json FROM content_sources WHERE language_code = ? AND kind = 'rss' ORDER BY id DESC", [lang])
    .map(([id, name, target, enabled, config]) => ({
      id: Number(id), kind: "rss", name: String(name), target: String(target), origin: "discovered", level_label: null, enabled: Boolean(enabled),
      last_fetched_at: null as string | null, last_status: null, config: JSON.parse(String(config || "{}")) as object,
    }));
  return [...feeds, ...found, ...channels];
}, "offline");

/** A channel switched off here is off on your other devices as well. */
route("PATCH", /^\/api\/sources\/(\d+)$/, (db, m, _q, body) => {
  if (!db.run("UPDATE content_sources SET enabled = ? WHERE id = ?", [Number(Boolean(body?.enabled)), Number(m[1])]).changes) {
    throw new LocalApiError(404, "no such source");
  }
  return { enabled: Boolean(body?.enabled) };
}, "offline");

route("PATCH", /^\/api\/sources\/-(\d+)$/, (db, m, _q, body) => {
  const [at, n] = [Math.floor((Number(m[1]) - 1) / 1000), (Number(m[1]) - 1) % 1000];
  const feed = DISCOVERY.languages[CODES[at]]?.feeds[n];
  if (!feed) throw new LocalApiError(404, "no such source");
  const off = feedsOff(db, CODES[at]);
  if (body?.enabled) off.delete(feed.url);
  else off.add(feed.url);
  putSetting(db, `discover.feeds_off.${CODES[at]}`, [...off].sort());
  return { enabled: Boolean(body?.enabled) };
});
