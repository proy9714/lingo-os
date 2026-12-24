// Podcasts on the phone (docs/PEERS.md): an episode's level, new shows to try, and what an episode saved for offline needs.
//
//   level    the publisher's own transcript, when there is one, is measured like a video's subtitles; the show's other
//            episodes are estimated from the measured ones, or from the level the show itself names. With neither, no
//            level is given (services/podcasts.py estimate; the computer guesses a place in the list, and shows none).
//   to try   services/podcast_suggestions.py, with the same routes and shapes, fewer feeds read
//
// The network is asked before anything is written, and nothing here runs on mobile data unless you asked for it.
import { analyseItem, cuesOf, episodeId, mergeMeta, readShow, saveTranscript, storeEpisodes } from "./content-routes.ts";
import { DISCOVERY } from "../generated/discovery.ts";
import { PODCAST_DIRECTORY } from "../generated/podcasts.ts";
import type { LocalDb } from "./db.ts";
import { looksLike, otherLanguageTitle } from "./detect.ts";
import { DocumentError, fetchText, type Episode, type Podcast } from "./documents.ts";
import { bandAndFit, DEFAULT_K, difficultyWindow, getProfile, knowledgeP } from "./engine.ts";
import { SEEN_SQL } from "./history.ts";
import { nameKey } from "./labels.ts";
import { bestRank, pack } from "./packs.ts";
import { inOrder, parseTranscript, type Transcript } from "./podcast-transcripts.ts";
import { dayOrdinal, levelLabel, levelOffset, namedLevel, roundRobin, searchPodcasts, type Directory, type FoundShow } from "./podcasts.ts";
import { LocalApiError, NotHere, nowOf, putSetting, pyRound, requireLanguage, route, setting, toIso, type Context } from "./router.ts";
import { getItem } from "./api.ts";
import { analyze } from "./words.ts";

const TRANSCRIPT_EPISODES = 40; // of a show, as on the computer: more says nothing new about its level
const PER_VISIT = 12; // transcripts read at a time
const PER_FOLLOW = 3; // on mobile data, after following a show
const AT_ONCE = 3;
const BUDGET_MS = 60_000;
const TRANSCRIPT_MS = 15_000;
const UNREAD_KEPT = 500;

/** `work` over `items`, a few at a time, each in its place; a failed one is undefined. */
async function fanOut<T, R>(items: T[], work: (item: T) => Promise<R>, width = AT_ONCE): Promise<(R | undefined)[]> {
  const out = new Array<R | undefined>(items.length);
  let next = 0;
  const run = async () => {
    while (next < items.length) {
      const n = next++;
      out[n] = await work(items[n]).catch(() => undefined);
    }
  };
  await Promise.all(Array.from({ length: Math.min(width, items.length) }, run));
  return out;
}

// ------------------------------------------------------------------------------------------------ the publisher's transcript

/** The first of these addresses that holds a transcript in the language; `answered` when it was asked. */
async function readTranscript(lang: string, urls: string[]): Promise<{ found: Transcript | null; answered: boolean }> {
  let untimed: Transcript | null = null;
  let answered = false;
  for (const url of urls.filter((u) => /^https?:\/\//.test(u))) {
    const body = await fetchText(url, TRANSCRIPT_MS).catch((error: unknown) => {
      if (error instanceof DocumentError && !error.unreachable) answered = true; // the site answered: it isn't there
      return null;
    });
    if (body === null) continue;
    answered = true;
    const read = parseTranscript(body);
    if (!read || !looksLike(lang, read.lines.slice(0, 200).join(" "))) continue; // a translation: another language's level
    if (read.cues.length) return { found: read, answered };
    untimed ??= read; // enough for the level; one with timings can also follow the episode
  }
  return { found: untimed, answered };
}

const urlsOf = (meta: Record<string, unknown> | null | undefined): string[] =>
  Array.isArray(meta?.transcript_urls) ? inOrder((meta.transcript_urls as unknown[]).map((u): [string, string] => [String(u), ""])).slice(0, 4) : [];

/** Episodes stored before the phone read transcripts: where theirs are. */
export function rememberTranscripts(db: LocalDb, collectionId: number, feedUrl: string, show: Podcast): void {
  for (const ep of show.episodes.slice(0, TRANSCRIPT_EPISODES)) {
    if (!ep.transcripts.length) continue;
    const id = db.value<number>(
      "SELECT id FROM content_items WHERE source = 'podcast' AND collection_id = ? AND external_id IN (?, ?) " +
        "AND COALESCE(json_array_length(metadata_json, '$.transcript_urls'), 0) = 0 LIMIT 1",
      [collectionId, episodeId(feedUrl, ep.guid), `${feedUrl}#${ep.guid}`],
    );
    if (id !== null) mergeMeta(db, id, { transcript_urls: inOrder(ep.transcripts) });
  }
}

/** Measure the newest episodes of the shows you follow that have a transcript, the shows taking turns. The lines aren't
 * kept (opening an episode fetches them): only what they say about its level. How many were measured. */
export async function measureEpisodes(db: LocalDb, lang: string, ctx: Context, asked = false): Promise<number> {
  const mobile = ctx.mobileData?.() === true;
  const limit = mobile ? (asked ? PER_FOLLOW : 0) : PER_VISIT; // what you didn't ask for doesn't use up a data plan
  const key = `daily.podcast_unread.${lang}`; // this phone's own: transcripts that weren't there or couldn't be read
  const unread = new Set(setting<string[]>(db, key, []));
  const shows = db.rows("SELECT id FROM collections WHERE language_code = ? AND kind = 'podcast' AND subscribed = 1 ORDER BY id", [lang]).map((r) => Number(r[0]));
  const waiting = shows.map((show) =>
    db.rows(
      "SELECT ci.id, ci.metadata_json, ci.external_id, COALESCE(cs.estimated, 1) AND NOT EXISTS (SELECT 1 FROM content_lemmas cl WHERE cl.content_item_id = ci.id) " +
        "FROM content_items ci LEFT JOIN content_scores cs ON cs.content_item_id = ci.id WHERE ci.collection_id = ? AND ci.type = 'podcast_episode' " +
        "ORDER BY COALESCE(ci.published_at, ci.added_at) DESC LIMIT ?",
      [show, TRANSCRIPT_EPISODES],
    )
      .map((r) => ({ id: Number(r[0]), urls: urlsOf(JSON.parse(String(r[1] || "{}"))), name: String(r[2]), open: Boolean(r[3]) }))
      .filter((e) => e.open && e.urls.length && !unread.has(e.name)));
  const queue = roundRobin(waiting).slice(0, limit);
  let measured = 0;
  if (queue.length) {
    await ctx.ranks?.(lang); // without the frequency list there's no level to work out
    const until = Date.now() + BUDGET_MS;
    await fanOut(queue, async (episode) => {
      if (Date.now() > until || ctx.live?.() === false) return;
      const { found, answered } = await readTranscript(lang, episode.urls);
      if (ctx.live?.() === false) return;
      if (!found) {
        if (answered) unread.add(episode.name);
        return;
      }
      if (db.value("SELECT 1 FROM content_items WHERE id = ?", [episode.id]) === null) return; // unfollowed meanwhile
      analyseItem(db, episode.id, found.lines);
      measured += 1;
    });
    if (ctx.live?.() !== false) putSetting(db, key, [...unread].slice(-UNREAD_KEPT));
  }
  if (ctx.live?.() !== false) for (const show of shows) estimateShow(db, lang, show);
  return measured;
}

/** Estimate a show's episodes that aren't measured, from those that are, or from the level the show names. An episode
 * nothing is known of keeps no level. */
export function estimateShow(db: LocalDb, lang: string, collectionId: number): void {
  const [title, author, about] = db.rows("SELECT title, creator, json_extract(metadata_json, '$.description') FROM collections WHERE id = ?", [collectionId])[0] ?? [];
  if (title === undefined) return;
  const [average, measured] = db.rows(
    "SELECT AVG(cs.coverage), COUNT(cs.coverage) FROM content_items o JOIN content_scores cs ON cs.content_item_id = o.id WHERE o.collection_id = ? AND cs.estimated = 0",
    [collectionId],
  )[0].map(Number);
  const [lo, hi] = difficultyWindow(db, lang, "podcast_episode");
  const ideal = (lo + hi) / 2;
  const yours = getProfile(db, lang)?.level ?? null;
  const paired = pack(db, "suggestions", lang) !== null; // the computer's estimate stands where it made one
  db.tx(() => {
    for (const [id, episode, duration, metadata, had, score, guessed] of db.rows(
      "SELECT ci.id, ci.title, ci.duration_sec, ci.metadata_json, cs.content_item_id, cs.coverage, " +
        "COALESCE(json_extract(ci.metadata_json, '$.level_from'), 'language') = 'language' FROM content_items ci " +
        "LEFT JOIN content_scores cs ON cs.content_item_id = ci.id WHERE ci.collection_id = ? AND ci.type = 'podcast_episode' AND COALESCE(cs.estimated, 1) = 1",
      [collectionId],
    )) {
      if (paired && had !== null && !guessed) continue;
      const named = namedLevel(lang, String(title ?? ""), author === null ? null : String(author), about === null ? null : String(about), String(episode ?? ""));
      const offset = levelOffset(named, yours);
      if (!measured && offset === null) {
        if (had !== null && !paired) db.run("DELETE FROM content_scores WHERE content_item_id = ? AND estimated = 1", [id]);
        continue;
      }
      const [coverage, basis, from] = measured
        ? [(measured * average + (ideal - 0.02)) / (measured + 1), measured >= 3 ? "channel3" : "channel1", "show"]
        : [ideal + offset!, "label", "label"];
      const value = pyRound(Math.max(0.5, Math.min(0.995, coverage)), 4);
      if (score === null || Number(score) !== value) {
        const [band, fit] = bandAndFit(value, lo, hi);
        db.run(
          "INSERT INTO content_scores (content_item_id, profile_version, coverage, expected_unknown, i1_score, band, estimated) VALUES (?, 0, ?, ?, ?, ?, 1) " +
            "ON CONFLICT(content_item_id) DO UPDATE SET coverage = excluded.coverage, expected_unknown = excluded.expected_unknown, " +
            "i1_score = excluded.i1_score, band = excluded.band WHERE content_scores.estimated = 1",
          [id, value, pyRound((4 * (Number(duration) || 900)) / 60, 1), fit, band],
        );
      }
      const says: Record<string, unknown> = { level_basis: basis, level_from: from, ...(named.length ? { level_named: levelLabel(named) } : {}) };
      const meta = JSON.parse(String(metadata || "{}")) as Record<string, unknown>;
      if (Object.keys(says).some((k) => meta[k] !== says[k])) mergeMeta(db, Number(id), says); // (each write is a change to sync)
    }
  });
}

/** An episode as the list shows it: a place in the list the computer guessed without knowing anything isn't a level. */
export function shownLevel<T extends object>(item: T): T {
  const { estimated, metadata } = item as { estimated?: unknown; metadata?: { level_from?: unknown } };
  return estimated && (metadata?.level_from ?? "language") === "language" ? { ...item, coverage: null, expected_unknown: null, band: null, estimated: false } : item;
}

/** An episode's lines, fetched from its publisher when they aren't here yet; none when it gives no timed transcript. */
export async function publisherLines(db: LocalDb, id: number, ctx: Context) {
  const had = cuesOf(db, id);
  if (had.length) return had;
  const item = getItem(db, id);
  if (item.type !== "podcast_episode" || ctx.internet?.() === false) return [];
  const lang = String(item.language);
  const urls = urlsOf(item.metadata as Record<string, unknown>);
  if (!urls.length) return [];
  const { found } = await readTranscript(lang, urls);
  if (!found) return [];
  await ctx.ranks?.(lang);
  if (ctx.live?.() === false || db.value("SELECT 1 FROM content_items WHERE id = ?", [id]) === null) return [];
  if (found.cues.length) saveTranscript(db, id, lang, { auto: false }, found.cues, "vtt");
  if (db.value("SELECT 1 FROM content_scores WHERE content_item_id = ? AND estimated = 0", [id]) === null) {
    analyseItem(db, id, found.lines);
    const show = db.value<number>("SELECT collection_id FROM content_items WHERE id = ?", [id]);
    if (show !== null) estimateShow(db, lang, show);
  }
  return cuesOf(db, id);
}

/** What the phone needs to keep an episode for offline (sync/downloads.ts), without a computer: its lines, if it has
 * any, and where the recording is. */
route("GET", /^\/api\/podcasts\/episode\/(\d+)\/pack$/, async (db, m, _q, _b, ctx) => {
  const id = Number(m[1]);
  const item = getItem(db, id);
  const meta = (item.metadata ?? {}) as Record<string, unknown>;
  if (item.type !== "podcast_episode" || typeof meta.enclosure_url !== "string") throw new NotHere();
  await publisherLines(db, id, ctx).catch(() => []);
  return { item: getItem(db, id), url: meta.enclosure_url, bytes: Number(meta.enclosure_bytes) || null, mime: String(meta.enclosure_type ?? "audio/mpeg") };
});

// ------------------------------------------------------------------------------------------------ shows to try

const SHOWS = 5;
const READ = 8; // feeds read to choose them: fewer than the computer, over the phone's connection
const KEEP_HOURS = 72;
const RETRY_HOURS = 12;
const FEW = 2;
const TRIES = 3;
const [MIN_SEC, MAX_SEC] = [2 * 60, 300 * 60];
const GOOD_SEC = [3 * 60, 45 * 60];
const DISMISSED_KEPT = 300;

export interface Level { coverage: number | null; band: string | null; basis: "measured" | "label"; named: string | null }
interface Kept extends FoundShow { level: Level | null; show: Omit<Podcast, "episodes">; tries: Episode[] }
interface Found { at?: string; shows?: Kept[] }

const foundKey = (lang: string) => `daily.podcast_shows.${lang}`; // this phone's own: each device finds its own
const dismissedKey = (lang: string) => `podcasts.dismissed.${lang}`;

/** The directory and the feeds, replaced in tests. */
export const sources: { directory?: Directory } = {};

/** How much of a text you probably know, without keeping it (podcast_suggestions.py text_level). */
export function textLevel(db: LocalDb, lang: string, lines: string[]): Level | null {
  const { tokens } = analyze(lang, lines.join("\n"));
  const profile = getProfile(db, lang) ?? { r50: 800, k: DEFAULT_K };
  const counts = new Map<string, { n: number; lemma: string; reading: string; rank: number | null }>();
  for (const token of tokens) {
    if (!token.learnable) continue;
    const key = `${token.lemma}|${token.reading}`;
    const known = counts.get(key);
    if (known) known.n += 1;
    else counts.set(key, { n: 1, lemma: token.lemma, reading: token.reading, rank: bestRank(db, lang, token.lemma, token.forms) });
  }
  const words = [...counts.values()];
  if (!words.some((w) => w.rank)) return null; // no frequency list: it can't be told
  const content = words.reduce((sum, w) => sum + w.n, 0);
  const total = Math.max(content, tokens.filter((t) => t.is_word).length);
  let knows = total - content;
  for (const w of words) {
    const [status, p] = db.rows(
      "SELECT w.status, w.p_known FROM user_words w JOIN lexemes l ON l.id = w.lexeme_id WHERE l.language_code = ? AND l.lemma = ? AND l.reading = ?",
      [lang, w.lemma, w.reading],
    )[0] ?? [null, null];
    knows += w.n * knowledgeP(w.rank, status === null ? null : String(status), p === null ? null : Number(p), 0, profile.r50, profile.k);
  }
  const coverage = knows / total;
  return { coverage: pyRound(coverage, 4), band: bandAndFit(coverage, ...difficultyWindow(db, lang, "podcast_episode"))[0], basis: "measured", named: null };
}

/** Shows worth reading, in the order found: one per author, no genre more than its share. */
function choose(found: FoundShow[], lang: string, skip: Set<string>, names: Set<string>, beginner: boolean): FoundShow[] {
  const out: FoundShow[] = [];
  const authors = new Set<string>();
  const genres = new Map<string, number>();
  for (const show of found) {
    const author = nameKey(show.author || show.title);
    const genre = `${show.audience}:${show.genre ?? ""}`;
    if (skip.has(show.feed_url) || names.has(nameKey(show.title)) || authors.has(author) || otherLanguageTitle(show.title, lang)) continue;
    if ((genres.get(genre) ?? 0) >= (show.audience === "learner" ? (beginner ? READ : READ / 2) : 2)) continue;
    authors.add(author);
    genres.set(genre, (genres.get(genre) ?? 0) + 1);
    out.push(show);
    if (out.length >= READ) break;
  }
  return out;
}

function episodesToTry(show: Podcast): Episode[] {
  const recent = show.episodes.slice(0, 20).filter((e) => !e.duration_sec || (e.duration_sec >= MIN_SEC && e.duration_sec <= MAX_SEC));
  const fits = recent.filter((e) => !e.duration_sec || (e.duration_sec >= GOOD_SEC[0] && e.duration_sec <= GOOD_SEC[1]));
  const good = (fits.length ? fits : recent).slice(0, 8);
  return [...good.filter((e) => e.transcripts.length), ...good.filter((e) => !e.transcripts.length)].slice(0, TRIES);
}

/** The best known to fit first, but never two of a kind in a row while others wait. */
function ordered(shows: Kept[]): Kept[] {
  const fit = ({ level }: Kept) => (!level?.band ? 2 : (level.basis === "measured" ? 0 : 1) + (level.band === "stretch" ? 2 : 0));
  const waiting = [...shows].sort((a, b) => fit(a) - fit(b));
  const kind = (s: Kept | undefined) => (s ? `${s.audience}:${s.genre}` : "");
  const out: Kept[] = [];
  while (waiting.length && out.length < SHOWS) {
    const next = waiting.findIndex((s) => kind(s) !== kind(out[out.length - 1]));
    out.push(...waiting.splice(Math.max(0, next), 1));
  }
  return out;
}

const heard = (db: LocalDb, feedUrl: string, guid: string) => {
  const id = itemOf(db, feedUrl, guid);
  return id !== null && Boolean(db.value(`SELECT ${SEEN_SQL} FROM content_items ci WHERE ci.id = ?`, [id]));
};

export const itemOf = (db: LocalDb, feedUrl: string, guid: string) =>
  db.value<number>("SELECT id FROM content_items WHERE source = 'podcast' AND external_id IN (?, ?) LIMIT 1", [episodeId(feedUrl, guid), `${feedUrl}#${guid}`]);

/** The shows to try as kept, without what you've followed, turned down or heard since. `due`: time to look again. */
export function currentShows(db: LocalDb, lang: string, ctx: Context) {
  const kept = setting<Found>(db, foundKey(lang), {});
  const skip = new Set(setting<string[]>(db, dismissedKey(lang), []));
  for (const [url] of db.rows("SELECT source_url FROM collections WHERE language_code = ? AND kind = 'podcast' AND subscribed = 1", [lang])) skip.add(String(url));
  const shows = (kept.shows ?? []).flatMap((show) => {
    const at = skip.has(show.feed_url) ? -1 : show.tries.findIndex((e) => !heard(db, show.feed_url, e.guid));
    if (at < 0) return [];
    const { title, author, feed_url, image, genre, episodes, audience } = show;
    const { guid, title: name, published, duration_sec, image: picture } = show.tries[at];
    const level = show.level?.basis === "measured" && at > 0 ? null : show.level; // it was the other episode that was measured
    return [{ title, author, feed_url, image, genre, episodes, audience, level, episode: { guid, title: name, published, duration_sec, image: picture } }];
  });
  const age = kept.at ? (nowOf(ctx).getTime() - Date.parse(kept.at)) / 3600_000 : Infinity;
  const due = age > KEEP_HOURS || (shows.length < FEW && age > RETRY_HOURS);
  return { shows, searched_at: kept.at ?? null, due, waiting_for_wifi: due && ctx.mobileData?.() === true };
}

async function lookAt(db: LocalDb, lang: string, found: FoundShow, yours: string | null, newest = false): Promise<Kept | undefined> {
  const show = await readShow(found.feed_url);
  const spoken = (show.language ?? "").toLowerCase().split(/[-_]/)[0];
  if (spoken && spoken !== lang && spoken !== "en") return undefined; // (many feeds for learners say "en")
  const tries = newest ? show.episodes.slice(0, 5) : episodesToTry(show);
  if (!tries.length) return undefined;
  const transcript = tries[0].transcripts.length ? (await readTranscript(lang, inOrder(tries[0].transcripts).slice(0, 2))).found : null;
  if (spoken === "en" && !transcript && found.audience !== "learner") return undefined; // in English, as far as anyone can tell
  const named = namedLevel(lang, show.title, show.author, show.description);
  let level = transcript && textLevel(db, lang, transcript.lines);
  if (!level && named.length) {
    const offset = levelOffset(named, yours);
    const [lo, hi] = difficultyWindow(db, lang, "podcast_episode");
    level = {
      coverage: null, band: offset === null ? null : bandAndFit(Math.max(0.5, Math.min(0.995, (lo + hi) / 2 + offset)), lo, hi)[0],
      basis: "label", named: levelLabel(named),
    };
  }
  if (level?.band === "too_hard" || level?.band === "too_easy") return undefined;
  if ((yours === "A1" || yours === "A2") && !level && found.audience !== "learner") return undefined;
  const { episodes: _all, ...about } = show;
  return { ...found, level, show: { ...about, description: about.description.slice(0, 600) }, tries: tries.map((e) => ({ ...e, description: e.description.slice(0, 600) })) };
}

const searching = new WeakMap<LocalDb, Promise<unknown>>();

async function findShows(db: LocalDb, lang: string, ctx: Context, force: boolean) {
  const state = currentShows(db, lang, ctx);
  if (!force && (!state.due || state.waiting_for_wifi || ctx.internet?.() === false)) return state;
  if (ctx.internet?.() === false) throw new LocalApiError(503, "You're offline. Connect to the internet to look for shows.");
  await ctx.ranks?.(lang);
  const yours = getProfile(db, lang)?.level?.slice(0, 2) ?? null;
  const day = dayOrdinal(nowOf(ctx));
  let found = await searchPodcasts(lang, "", { limit: 40, day, directory: sources.directory }).catch(() => [] as FoundShow[]);
  const learner = `${PODCAST_DIRECTORY.learner_queries[lang] ?? "podcast"} ${yours ?? ""}`;
  if (yours) found = roundRobin([found, await searchPodcasts(lang, learner, { limit: 10, directory: sources.directory }).catch(() => [] as FoundShow[])]);
  if (!found.length) throw new LocalApiError(503, "The podcast directory couldn't be reached. Try again in a moment.");
  if (yours === "A1" || yours === "A2") found = [...found.filter((s) => s.audience === "learner"), ...found.filter((s) => s.audience !== "learner")];
  const had = db.rows("SELECT source_url, title FROM collections WHERE language_code = ? AND kind = 'podcast'", [lang]);
  const skip = new Set([...had.map((r) => String(r[0])), ...setting<string[]>(db, dismissedKey(lang), []), ...(force ? state.shows.map((s) => s.feed_url) : [])]);
  const chosen = choose(found, lang, skip, new Set(had.map((r) => nameKey(String(r[1])))), yours === "A1" || yours === "A2");
  const shows = ordered((await fanOut(chosen, (show) => lookAt(db, lang, show, yours))).filter((s): s is Kept => s !== undefined));
  if (ctx.live?.() === false) return state;
  const before = setting<Found>(db, foundKey(lang), {});
  // nothing new: the ones shown stay, and it isn't looked for again at once
  putSetting(db, foundKey(lang), { at: toIso(nowOf(ctx)), shows: shows.length || !state.shows.length ? shows : before.shows });
  return currentShows(db, lang, ctx);
}

route("GET", /^\/api\/podcasts\/suggestions$/, (db, _m, q, _b, ctx) => currentShows(db, requireLanguage(db, q.get("lang")), ctx), "offline");

route("POST", /^\/api\/podcasts\/suggestions$/, async (db, _m, _q, body, ctx) => {
  const lang = requireLanguage(db, String(body?.lang ?? ""));
  await searching.get(db)?.catch(() => undefined); // one search at a time: the second finds the answer kept
  const search = findShows(db, lang, ctx, Boolean(body?.force));
  searching.set(db, search);
  return search;
}, "offline");

route("POST", /^\/api\/podcasts\/dismiss$/, (db, _m, _q, body, ctx) => {
  const lang = requireLanguage(db, String(body?.lang ?? ""));
  const url = String(body?.feed_url ?? "").slice(0, 1000);
  const urls = setting<string[]>(db, dismissedKey(lang), []).filter((u) => u !== url);
  putSetting(db, dismissedKey(lang), (body?.dismissed === false ? urls : [...urls, url]).slice(-DISMISSED_KEPT));
  return currentShows(db, lang, ctx);
}, "offline");

// ------------------------------------------------------------------------------------------------ new episodes of shows you don't follow

const EXPLORE_HOURS = 20;
const [EXPLORE_READ, EXPLORE_KEPT, EXPLORE_EPISODES, FRESH_DAYS] = [6, 4, 2, 45];

export interface FoundEpisode extends Episode { feed_url: string; show: string; author: string | null; genre: string | null }

/** Single episodes about something, from Apple's directory (services/podcast_finder.py episode_search). */
export async function episodeSearch(term: string, country: string, limit = 50): Promise<FoundEpisode[]> {
  const params = new URLSearchParams({ media: "podcast", entity: "podcastEpisode", term, country, limit: String(limit) });
  const data = JSON.parse(await fetchText(`${PODCAST_DIRECTORY.search_url}?${params}`, TRANSCRIPT_MS)) as { results?: Record<string, unknown>[] };
  const text = (value: unknown) => (typeof value === "string" && value ? value : null);
  return (data.results ?? []).flatMap((r) => {
    const [feed_url, audio_url, title] = [text(r.feedUrl), text(r.episodeUrl), text(r.trackName)];
    if (!feed_url || !audio_url || !title) return [];
    return [{
      feed_url, audio_url, title, guid: text(r.episodeGuid) ?? audio_url, show: text(r.collectionName) ?? "", author: text(r.artistName),
      published: text(r.releaseDate), duration_sec: Number(r.trackTimeMillis) ? Math.round(Number(r.trackTimeMillis) / 1000) : null, audio_type: "audio/mpeg",
      audio_bytes: null, image: text(r.artworkUrl600) ?? text(r.artworkUrl160), number: null, description: (text(r.description) ?? "").slice(0, 1000),
      link: text(r.trackViewUrl), genre: text((r.genres as { name?: string }[] | undefined)?.[0]?.name), transcripts: [],
    }];
  });
}

const collectionOf = (db: LocalDb, lang: string, feedUrl: string, show: Omit<Podcast, "episodes">, more: object = {}) =>
  db.value<number>("SELECT id FROM collections WHERE language_code = ? AND kind = 'podcast' AND source_url = ?", [lang, feedUrl]) ??
  db.run("INSERT INTO collections (language_code, kind, title, creator, source_url, subscribed, metadata_json) VALUES (?, 'podcast', ?, ?, ?, 0, json(?))",
    [lang, show.title, show.author, feedUrl, JSON.stringify({ image: show.image, description: show.description, link: show.link, feed_language: show.language, ...more })]).lastId;

/** Once a day: recent episodes of a few shows you don't follow, found by topic and among those for learners, so Listen
 * fills by itself and a show that started yesterday can turn up (services/podcast_finder.py explore). Returns how many. */
export async function exploreShows(db: LocalDb, lang: string, ctx: Context): Promise<number> {
  const key = `daily.podcast_finds.${lang}`;
  const now = nowOf(ctx);
  const last = setting<string | null>(db, key, null);
  if ((last && now.getTime() - Date.parse(last) < EXPLORE_HOURS * 3600_000) || ctx.mobileData?.() || ctx.internet?.() === false) return 0;
  putSetting(db, key, toIso(now)); // (also when it fails: tomorrow again)
  await ctx.ranks?.(lang);
  const since = now.getTime() - FRESH_DAYS * 86_400_000;
  const day = dayOrdinal(now);
  const country = (PODCAST_DIRECTORY.countries[lang] ?? ["us"])[0];
  const topics = DISCOVERY.languages[lang]?.native_topics ?? [];
  const about = topics.length ? [topics[(day * 3) % topics.length], topics[(day * 3 + 5) % topics.length]] : [];
  const lists = await Promise.all([
    searchPodcasts(lang, "", { limit: 80, day, directory: sources.directory }).catch(() => [] as FoundShow[]),
    ...about.map((topic) => episodeSearch(topic, country).then(
      (found) => found.filter((e) => Date.parse(e.published ?? "") >= since)
        .map((e): FoundShow => ({ title: e.show, author: e.author, feed_url: e.feed_url, image: e.image, genre: e.genre, episodes: null, audience: "native" })),
      () => [] as FoundShow[],
    )),
  ]);
  const yours = getProfile(db, lang)?.level?.slice(0, 2) ?? null;
  let found = roundRobin(lists);
  if (yours === "A1" || yours === "A2") found = [...found.filter((s) => s.audience === "learner"), ...found.filter((s) => s.audience !== "learner")];
  const had = db.rows("SELECT source_url, title FROM collections WHERE language_code = ? AND kind = 'podcast'", [lang]);
  const skip = new Set([...had.map((r) => String(r[0])), ...setting<string[]>(db, dismissedKey(lang), [])]);
  const chosen = choose(found, lang, skip, new Set(had.map((r) => nameKey(String(r[1])))), yours === "A1" || yours === "A2").slice(0, EXPLORE_READ);
  const kept = (await fanOut(chosen, (show) => lookAt(db, lang, show, yours, true))).filter((s): s is Kept => s !== undefined).slice(0, EXPLORE_KEPT);
  if (ctx.live?.() === false) return 0;
  let added = 0;
  for (const { show, tries, feed_url } of kept) {
    const episodes = tries.filter((e) => Date.parse(e.published ?? "") >= since).slice(0, EXPLORE_EPISODES);
    if (!episodes.length) continue;
    const collection = collectionOf(db, lang, feed_url, show, { found: true });
    added += storeEpisodes(db, lang, collection, { ...show, episodes }, "scraper");
    for (const [n, episode] of episodes.entries()) {
      const id = itemOf(db, feed_url, episode.guid);
      if (id === null) continue;
      mergeMeta(db, id, { found_on: "phone" });
      const lines = n === 0 && episode.transcripts.length ? (await readTranscript(lang, inOrder(episode.transcripts).slice(0, 2))).found?.lines : null;
      if (ctx.live?.() === false) return added;
      if (lines) analyseItem(db, id, lines);
    }
    estimateShow(db, lang, collection);
  }
  return added;
}

/** An episode found by searching, as an item to play; the show isn't followed for it. */
export const searchedEpisodes = new Map<string, FoundEpisode>();
route("POST", /^\/api\/podcasts\/episode$/, async (db, _m, _q, body) => {
  const lang = requireLanguage(db, String(body?.lang ?? ""));
  const [feedUrl, guid] = [String(body?.feed_url ?? ""), String(body?.guid ?? "")];
  const had = itemOf(db, feedUrl, guid);
  if (had !== null) return getItem(db, had);
  const known = searchedEpisodes.get(`${feedUrl}#${guid}`);
  if (!/^https?:\/\//.test(feedUrl)) throw new LocalApiError(422, "That isn't a podcast's address.");
  const read = await readShow(feedUrl).catch((error: unknown) => {
    if (!known) throw error;
    return null;
  });
  const episode = read?.episodes.find((e) => e.guid === guid || e.audio_url === known?.audio_url) ?? known;
  if (!episode) throw new LocalApiError(422, "The show no longer lists this episode.");
  const show = read ?? { title: known!.show, author: known!.author, image: known!.image, language: lang, description: "", link: null };
  const collection = collectionOf(db, lang, feedUrl, show);
  storeEpisodes(db, lang, collection, { ...show, episodes: [episode] }, "user_added");
  estimateShow(db, lang, collection);
  const id = itemOf(db, feedUrl, episode.guid);
  if (id === null) throw new LocalApiError(422, "This episode is too short or too long to add.");
  return getItem(db, id);
}, "offline");

/** An episode's level before it's added: its transcript measured, or the level it names (services/search.py). */
export async function episodeLevel(db: LocalDb, lang: string, feedUrl: string, guid: string): Promise<Level | null> {
  const episode = (await readShow(feedUrl)).episodes.find((e) => e.guid === guid);
  const lines = episode?.transcripts.length ? (await readTranscript(lang, inOrder(episode.transcripts).slice(0, 2))).found?.lines : null;
  return lines ? textLevel(db, lang, lines) : null;
}

export function namedAs(db: LocalDb, lang: string, title: string, author: string | null, episode = ""): Level | null {
  const named = namedLevel(lang, title, author, episode, episode);
  if (!named.length) return null;
  const offset = levelOffset(named, getProfile(db, lang)?.level ?? null);
  const [lo, hi] = difficultyWindow(db, lang, "podcast_episode");
  return {
    coverage: null, basis: "label", named: levelLabel(named),
    band: offset === null ? null : bandAndFit(Math.max(0.5, Math.min(0.995, (lo + hi) / 2 + offset)), lo, hi)[0],
  };
}

/** The suggested episode as an item of yours, to play and to count; its show isn't followed for it. */
route("POST", /^\/api\/podcasts\/try$/, (db, _m, _q, body) => {
  const lang = requireLanguage(db, String(body?.lang ?? ""));
  const [feedUrl, guid] = [String(body?.feed_url ?? ""), String(body?.guid ?? "")];
  const kept = setting<Found>(db, foundKey(lang), {}).shows?.find((s) => s.feed_url === feedUrl);
  const episode = kept?.tries.find((e) => e.guid === guid);
  if (!kept || !episode) throw new LocalApiError(422, "That suggestion has changed: open the page again.");
  const had = itemOf(db, feedUrl, guid);
  if (had !== null) return getItem(db, had);
  const { image, description, link, language, title, author } = kept.show;
  const collection = db.value<number>("SELECT id FROM collections WHERE language_code = ? AND kind = 'podcast' AND source_url = ?", [lang, feedUrl]) ??
    db.run("INSERT INTO collections (language_code, kind, title, creator, source_url, subscribed, metadata_json) VALUES (?, 'podcast', ?, ?, ?, 0, json(?))",
      [lang, title, author, feedUrl, JSON.stringify({ image, description, link, feed_language: language })]).lastId;
  storeEpisodes(db, lang, collection, { ...kept.show, episodes: [episode] }, "user_added");
  estimateShow(db, lang, collection);
  const id = itemOf(db, feedUrl, guid);
  if (id === null) throw new LocalApiError(422, "This episode couldn't be added.");
  return getItem(db, id);
}, "offline");
