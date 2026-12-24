// Searching from the phone (services/search.py): YouTube and your library for videos; the news, Wikipedia and your
// library for articles. The places are asked side by side and each one's results show as it answers; levels are then
// worked out a few at a time, for the first results of a page (more would be a lot to fetch over a phone's connection):
// the rest stay, marked "Level not checked", and opening one adds it. Whole playlists aren't measured (they open on
// their own page: youtube-lists.ts); a channel comes among them, as the list of its videos.
import type { LocalDb } from "./db.ts";
import { localeOf, markRefused, measureArticle, measureVideo, pace, youtubeRefused } from "./discover.ts";
import { cleanTitle, decodeEntities, DocumentError, fetchWithin } from "./documents.ts";
import { LocalApiError, requireLanguage, route, type Context } from "./router.ts";
import { channelPlaylist, openPlaylist, parseChannel, parsePlaylistId, resolveChannel, searchChannels, searchPlaylists, searchVideos, YouTubeError, type Listing } from "./youtube.ts";
import { savedLists } from "./youtube-lists.ts";

type Kind = "video" | "article";
type State = "measuring" | "ready" | "no_captions" | "failed" | "other_language" | "unchecked" | "playlist";
interface Result {
  key: string;
  provider: string;
  also: string[];
  position: number;
  state: State;
  error: string | null;
  title: string;
  url: string | null;
  site: string | null;
  image: string | null;
  snippet: string | null;
  video_id: string | null;
  channel: string | null;
  channel_url: string | null;
  duration_sec: number | null;
  item_id: number | null;
  playlist_id?: string;
  video_count?: number | null;
  thumbnail_video?: string | null;
}
type Raw = Partial<Result> & { title: string };
interface Provider {
  state: "running" | "done" | "failed";
  error: string | null;
  count: number;
  page: number;
  more: boolean;
  ms: number | null;
  since: number;
}
interface Search {
  id: string;
  db: LocalDb;
  ctx: Context;
  language: string;
  kind: Kind;
  query: string;
  at: number;
  results: Result[];
  keys: Map<string, Result>;
  providers: Map<string, Provider>;
  next: string | null; // YouTube's token for its next page, and for its next page of playlists
  nextLists: string | null;
  first_ms: number | null;
  measuring: boolean;
  left: boolean; // another search took its place: stop measuring
}

const PROVIDERS: Record<Kind, string[]> = { video: ["library", "youtube", "playlists"], article: ["library", "news", "wikipedia"] };
const LABELS: Record<string, string> = { library: "Your library", youtube: "YouTube", playlists: "YouTube playlists", news: "News", wikipedia: "Wikipedia" };
const PER_PAGE = 10;
const LIBRARY_PAGE = 12;
const KEEP_MS = 30 * 60_000;
const REUSE_MS = 10 * 60_000;
const SLOW_MS = 12_000;
const CHECKED = 8; // new results of a page whose level is worked out; on mobile data fewer
const CHECKED_MOBILE = 3;
const PICK_BANDS = ["i_plus_1", "comfortable", "stretch"];
const VIDEO_TYPES = ["youtube", "video", "audio", "podcast_episode"];
const READ_TYPES = ["article", "text", "epub", "pdf", "manga_volume"];
// Bing answers phones' browsers with a web page instead of the feed asked for, and Wikimedia asks apps to name
// themselves: the app says what it is (nothing about you)
const AGENT = { "User-Agent": "LingoOS/0.1 (personal language-learning app)" };

const searches = new Map<string, Search>();
let counter = 0;

// ------------------------------------------------------------------------------------------------ the places asked

function library(s: Search, page: number): Raw[] {
  const all = s.query.split(" ");
  const long = all.filter((w) => [...w].length >= 2).slice(0, 6);
  const words = long.length ? long : [s.query];
  const types = s.kind === "video" ? VIDEO_TYPES : READ_TYPES;
  const where = words.map(() => "(ci.title LIKE ? OR ci.creator LIKE ? OR json_extract(ci.metadata_json, '$.site') LIKE ?)").join(" AND ");
  return s.db
    .rows(
      "SELECT ci.id, ci.type, ci.title, ci.creator, ci.external_id, ci.source_url, ci.duration_sec, cs.coverage, json_extract(ci.metadata_json, '$.image'), " +
        "json_extract(ci.metadata_json, '$.site') FROM content_items ci LEFT JOIN content_scores cs ON cs.content_item_id = ci.id " +
        `WHERE ci.language_code = ? AND ci.type IN (${types.map((t) => `'${t}'`).join(", ")}) AND ci.status NOT IN ('dismissed', 'archived') ` +
        `AND ${where} ORDER BY (cs.coverage IS NOT NULL) DESC, ci.last_opened_at DESC, ci.id DESC LIMIT ? OFFSET ?`,
      [s.language, ...words.flatMap((w) => [`%${w}%`, `%${w}%`, `%${w}%`]), LIBRARY_PAGE, page * LIBRARY_PAGE],
    )
    .map(([id, type, title, creator, external, url, duration, coverage, image, site]) => ({
      item_id: Number(id), video_id: type === "youtube" ? String(external) : null, url: type === "youtube" ? null : (url as string | null),
      title: String(title), channel: creator as string | null, site: site as string | null, image: image as string | null,
      duration_sec: duration as number | null, state: coverage === null ? "unchecked" : "ready",
    }));
}

async function youtube(s: Search, page: number): Promise<Raw[]> {
  if (page > 0 && !s.next) return [];
  const found = await searchVideos(s.query, localeOf(s.db, s.language), page > 0 ? s.next : null);
  s.next = found.next;
  return found.videos.map((v) => ({ video_id: v.id, title: v.title, channel: v.channel, channel_url: v.channel_url, duration_sec: v.duration }));
}

/** Whole playlists, and first the channels named like what you typed; a pasted link is that one alone. */
async function playlists(s: Search, page: number): Promise<Raw[]> {
  const locale = localeOf(s.db, s.language);
  const of = (id: string, title: string, channel: string | null, count: number | null, picture: string | null): Raw => ({
    playlist_id: id, title, channel, video_count: count, thumbnail_video: picture, state: "playlist", url: `https://www.youtube.com/playlist?list=${id}`,
  });
  const link = /list=/.test(s.query) ? parsePlaylistId(s.query) : null;
  const handle = link ? null : parseChannel(s.query);
  if (link || handle) {
    const { head } = await openPlaylist(link ?? channelPlaylist(await resolveChannel(handle!.startsWith("@") ? handle! : s.query, locale)), locale, true);
    return page > 0 ? [] : [of(head.id, head.title, head.channel, head.count, head.thumbnail_video)];
  }
  if (page > 0 && !s.nextLists) return [];
  const [found, named] = await Promise.all([
    searchPlaylists(s.query, locale, page > 0 ? s.nextLists : null),
    page > 0 ? [] : searchChannels(s.query, locale).catch(() => []), // an extra: playlists come without it
  ]);
  s.nextLists = found.next;
  const [words, plain] = [s.query.toLowerCase(), (name: string) => name.toLowerCase().trim()];
  const channels = named.filter((c) => plain(c.name).includes(words) || (plain(c.name).length > 3 && words.includes(plain(c.name)))).slice(0, 2);
  return [
    ...channels.map((c) => of(channelPlaylist(c.id), c.name, "All its videos, newest first", null, null)),
    ...found.playlists.map((p) => of(p.id, p.title, p.channel, p.count, p.thumbnail_video)),
  ];
}

async function ask(url: string): Promise<string> {
  let answer: { status: number; text: string };
  try {
    answer = await fetchWithin(url, 15_000, { headers: AGENT });
  } catch {
    throw new Error("couldn't reach it. Check your internet connection");
  }
  if (answer.status !== 200) throw new Error(`it answered ${answer.status}`);
  return answer.text;
}

const host = (url: string) => new URL(url).hostname.replace(/^www\./, "");

/** Bing's news search as a feed; each link is wrapped in its click counter, the article's address is inside. */
export function parseNews(xml: string): Raw[] {
  if (!/<rss\b/i.test(xml)) throw new Error("its answer couldn't be read");
  const out: Raw[] = [];
  for (const [, item] of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const inside = (tag: string) => new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(item)?.[1]?.trim() ?? "";
    const link = decodeEntities(inside("link"));
    if (!/^https?:\/\//.test(link)) continue;
    const url = new URL(link).searchParams.get("url") ?? link;
    if (!/^https?:\/\//.test(url)) continue;
    out.push({
      url, title: cleanTitle(inside("title")) || url, site: cleanTitle(inside("News:Source")) || host(url),
      image: decodeEntities(inside("News:Image")) || null, snippet: cleanTitle(inside("description")).slice(0, 240) || null,
    });
  }
  return out.slice(0, PER_PAGE);
}

async function news(s: Search, page: number): Promise<Raw[]> {
  const locale = localeOf(s.db, s.language);
  const [language] = locale.split("-");
  const params = new URLSearchParams({
    q: s.query, format: "rss", setlang: language, mkt: locale, cc: locale.split("-").pop() ?? "", first: String(page * PER_PAGE + 1),
  });
  return parseNews(await ask(`https://www.bing.com/news/search?${params}`));
}

async function wikipedia(s: Search, page: number): Promise<Raw[]> {
  const locale = localeOf(s.db, s.language);
  const params = new URLSearchParams({
    action: "query", generator: "search", gsrsearch: s.query, gsrlimit: String(PER_PAGE), gsroffset: String(page * PER_PAGE), gsrnamespace: "0",
    prop: "pageimages|info|extracts", piprop: "thumbnail", pithumbsize: "640", inprop: "url", exintro: "1", explaintext: "1", exsentences: "2",
    exlimit: String(PER_PAGE), format: "json", formatversion: "2", origin: "*",
    ...(s.language === "zh" ? { variant: /(TW|HK)$/.test(locale) ? "zh-tw" : "zh-cn" } : {}),
  });
  const data = JSON.parse(await ask(`https://${s.language}.wikipedia.org/w/api.php?${params}`)) as {
    query?: { pages?: { index?: number; title?: string; fullurl?: string; extract?: string; thumbnail?: { source?: string } }[] };
  };
  return (data.query?.pages ?? [])
    .filter((p) => p.title && p.fullurl)
    .sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
    .map((p) => ({
      url: p.fullurl!, title: p.title!, site: "Wikipedia", image: p.thumbnail?.source ?? null, snippet: (p.extract ?? "").trim().slice(0, 240) || null,
    }));
}

const FETCH: Record<string, (s: Search, page: number) => Raw[] | Promise<Raw[]>> = { library, youtube, playlists, news, wikipedia };

// ------------------------------------------------------------------------------------------------ results

/** The same article under small variations of its address (services/search.py normalize_url). */
export function normalizeUrl(address: string): string {
  const url = new URL(address);
  const query = url.search.slice(1).split("&").filter((p) => p && !/^(utm_|fbclid$|gclid$|ocid$|cvid$|ei$|ref$|at_)/.test(p.split("=")[0].toLowerCase()));
  return `${url.host.toLowerCase().replace(/^www\./, "").replace(/^m\./, "")}${url.pathname.replace(/\/+$/, "") || "/"}?${query.sort().join("&")}`;
}

const keyOf = (r: Raw) => (r.playlist_id ? `pl:${r.playlist_id}` : r.video_id ? `yt:${r.video_id}` : r.url && /^https?:\/\//.test(r.url) ? `url:${normalizeUrl(r.url)}` : `item:${r.item_id}`);

/** The item this result already is in the app, if it is. */
function itemOf(s: Search, r: Raw): number | null {
  if (r.playlist_id) return null;
  if (r.item_id) return r.item_id;
  const [source, id] = r.video_id ? ["youtube", r.video_id] : ["web", r.url];
  return s.db.value<number>("SELECT id FROM content_items WHERE language_code = ? AND source = ? AND (external_id = ? OR source_url = ?)", [s.language, source, id, id]);
}

function add(s: Search, provider: string, found: Raw[], page: number): number {
  const size = provider === "library" ? LIBRARY_PAGE : Math.max(PER_PAGE, found.length);
  let budget = s.ctx.mobileData?.() ? CHECKED_MOBILE : CHECKED;
  if (s.kind === "video" && youtubeRefused(s.db, s.ctx)) budget = 0;
  let added = 0;
  found.forEach((raw, n) => {
    const key = keyOf(raw);
    const twin = s.keys.get(key);
    if (twin) {
      if (twin.provider !== provider && !twin.also.includes(provider)) twin.also.push(provider);
      return;
    }
    const itemId = itemOf(s, raw);
    const scored = itemId !== null && s.db.value("SELECT 1 FROM content_scores WHERE content_item_id = ?", [itemId]) !== null;
    const result: Result = {
      url: null, site: null, image: null, snippet: null, video_id: null, channel: null, channel_url: null, duration_sec: null, ...raw,
      key, provider, also: [], position: page * size + n, error: null, item_id: itemId,
      state: raw.state ?? (scored ? "ready" : budget-- > 0 ? "measuring" : "unchecked"),
    };
    s.keys.set(key, result);
    s.results.push(result);
    added += 1;
  });
  if (added && s.first_ms === null) s.first_ms = Date.now() - s.at;
  if (s.results.some((r) => r.state === "measuring")) void measure(s);
  return added;
}

function run(s: Search, name: string): void {
  const p = s.providers.get(name)!;
  Object.assign(p, { state: "running", error: null, since: Date.now() });
  const page = p.page;
  void (async () => {
    try {
      const found = await FETCH[name](s, page);
      const added = add(s, name, found, page);
      p.count += added;
      p.more = added > 0 && (name === "youtube" ? s.next !== null : name === "playlists" ? s.nextLists !== null : found.length >= (name === "library" ? LIBRARY_PAGE : PER_PAGE / 2));
      p.state = "done";
    } catch (error) {
      if (error instanceof YouTubeError && error.problem === "refused") markRefused(s.db, s.ctx);
      p.state = "failed";
      p.error = (error as Error).message.slice(0, 200);
      p.page = page - 1; // scrolling on asks for the same page again
    }
    p.ms = Date.now() - p.since;
  })();
}

/** Work out the levels of what waits, in the order shown, one after another. */
async function measure(s: Search): Promise<void> {
  if (s.measuring) return;
  s.measuring = true;
  try {
    await s.ctx.ranks?.(s.language).catch(() => undefined);
    let next: Result | undefined;
    while ((next = s.results.find((r) => r.state === "measuring"))) {
      if (s.left || s.ctx.live?.() === false) {
        for (const r of s.results) if (r.state === "measuring") r.state = "unchecked";
        return;
      }
      await measureOne(s, next);
      if (s.kind === "video") await new Promise((resolve) => setTimeout(resolve, pace.ms / 2));
    }
  } finally {
    s.measuring = false;
  }
}

async function measureOne(s: Search, result: Result): Promise<void> {
  const via = `search: ${s.query}`;
  try {
    if (s.kind === "video") {
      const listing: Listing = {
        id: result.video_id!, title: result.title, channel: result.channel, channel_url: result.channel_url, duration: result.duration_sec,
      };
      const measured = await measureVideo(s.db, s.language, listing, via);
      if (measured.state === "ready") result.item_id = measured.id;
      result.state = measured.state;
    } else {
      const measured = await measureArticle(s.db, s.language, result.url!, via, result.site, { image: result.image });
      if (measured) result.item_id = measured.id;
      result.state = measured ? "ready" : "other_language";
    }
  } catch (error) {
    if (error instanceof YouTubeError && error.problem === "refused") {
      markRefused(s.db, s.ctx);
      for (const r of s.results) if (r.state === "measuring") r.state = "unchecked";
      return;
    }
    const unreachable = error instanceof DocumentError ? error.unreachable : error instanceof YouTubeError && error.problem === "offline";
    result.state = unreachable ? "unchecked" : "failed";
    result.error = (error as Error).message.slice(0, 160);
  }
}

// ------------------------------------------------------------------------------------------------ reading a search back

const WATCHED =
  "(ci.status = 'finished' OR EXISTS (SELECT 1 FROM activity_sessions w WHERE w.content_item_id = ci.id AND w.tracking = 'import'))";

function present(s: Search, r: Result, saved: Map<string, string[]>) {
  const row = r.item_id === null ? undefined : s.db.get<Record<string, unknown>>(
    "SELECT ci.id, ci.type, ci.title, ci.creator, ci.source, ci.external_id, ci.duration_sec, ci.word_count, cs.coverage, cs.band, cs.estimated, " +
      `cs.expected_unknown, cs.i1_score, ci.metadata_json, ${WATCHED} AS watched FROM content_items ci LEFT JOIN content_scores cs ON cs.content_item_id = ci.id WHERE ci.id = ?`,
    [r.item_id],
  );
  const relevance = (1 / (1 + 0.06 * r.position)) * (r.also.length ? 1.15 : 1);
  const fit = row && row.coverage !== null ? Number(row.i1_score) || 0 : r.state === "measuring" ? null : 0.3;
  const rank = fit === null ? null : Math.round((0.5 + 0.5 * relevance) * (0.2 + fit) * 1e4) / 1e4;
  const meta = JSON.parse(String(row?.metadata_json || "{}")) as { image?: string; site?: string };
  const { item_id: _item, channel_url: _channel, ...shown } = r;
  return {
    ...shown, playlist_id: r.playlist_id ?? null, video_count: r.video_count ?? null, thumbnail_video: r.thumbnail_video ?? null,
    saved: saved.has(r.playlist_id ?? ""), lists: saved.get(r.playlist_id ?? "") ?? [], rank, reasons: [],
    pick: Boolean(row && r.state === "ready" && PICK_BANDS.includes(String(row.band)) && !row.estimated && !row.watched && rank !== null && rank >= 0.45),
    item: row
      ? {
          id: row.id, type: row.type, kind: VIDEO_TYPES.includes(String(row.type)) ? "video" : "reading", title: row.title, creator: row.creator,
          source: row.source, external_id: row.external_id, duration_sec: row.duration_sec, word_count: row.word_count, coverage: row.coverage,
          band: row.band, estimated: Boolean(row.estimated), expected_unknown: row.expected_unknown, image: meta.image ?? r.image,
          site: meta.site ?? r.site, watched: Boolean(row.watched), speech_wpm: null,
        }
      : null,
  };
}

function snapshot(s: Search) {
  const providers = [...s.providers.entries()];
  const running = providers.filter(([, p]) => p.state === "running").length;
  const saved = s.kind === "video" ? savedLists(s.db, s.language) : new Map<string, string[]>();
  return {
    id: s.id, language: s.language, kind: s.kind, query: s.query, results: s.results.map((r) => present(s, r, saved)),
    pending: s.results.filter((r) => r.state === "measuring").length, running,
    providers: providers.map(([name, p]) => ({
      name, label: LABELS[name], state: p.state, error: p.error, count: p.count, more: p.more, ms: p.ms,
      slow: p.state === "running" && Date.now() - p.since > SLOW_MS,
    })),
    exhausted: !running && !providers.some(([, p]) => p.more), ranked: true,
    timing: { first_result_ms: s.first_ms, elapsed_ms: Date.now() - s.at },
  };
}

function find(db: LocalDb, id: string): Search {
  const s = searches.get(id);
  if (!s || s.db !== db) throw new LocalApiError(404, "That search has expired: search again.");
  return s;
}

route("POST", /^\/api\/search$/, (db, _m, _q, body, ctx) => {
  const language = requireLanguage(db, String(body?.lang ?? ""));
  const kind = body?.kind === "article" ? "article" : "video";
  const query = String(body?.q ?? "").trim().split(/\s+/).join(" ").slice(0, 200);
  if (!query) throw new LocalApiError(422, "Type something to search for.");
  let again: Search | undefined;
  for (const [id, s] of searches) {
    if (Date.now() - s.at > KEEP_MS || s.db !== db) {
      s.left = true;
      searches.delete(id);
    } else if (s.language === language && s.kind === kind) {
      s.left = true;
      const failed = [...s.providers.values()].some((p) => p.state === "failed");
      if (s.query.toLowerCase() === query.toLowerCase() && Date.now() - s.at < REUSE_MS && !failed) again = s;
    }
  }
  if (again) {
    again.left = false;
    return snapshot(again);
  }
  const s: Search = {
    id: `phone-${Date.now().toString(36)}-${++counter}`, db, ctx, language, kind, query, at: Date.now(), results: [], keys: new Map(),
    providers: new Map(PROVIDERS[kind].map((name) => [name, { state: "running", error: null, count: 0, page: 0, more: true, ms: null, since: Date.now() }])),
    next: null, nextLists: null, first_ms: null, measuring: false, left: false,
  };
  searches.set(s.id, s);
  for (const name of PROVIDERS[kind]) run(s, name);
  return snapshot(s);
}, "offline");

route("GET", /^\/api\/search\/suggest$/, async (db, _m, q) => {
  const lang = requireLanguage(db, q.get("lang"));
  const words = (q.get("q") ?? "").trim().slice(0, 100);
  const [hl, gl] = localeOf(db, lang).split("-");
  const params = new URLSearchParams({ client: "firefox", hl, gl: gl ?? "", q: words, ...(q.get("kind") === "video" ? { ds: "yt" } : {}) });
  try {
    const { status, text } = await fetchWithin(`https://suggestqueries.google.com/complete/search?${params}`, 4000);
    const data = JSON.parse(status === 200 ? text : "[]") as unknown[];
    return { q: words, suggestions: (Array.isArray(data[1]) ? data[1] : []).filter((s): s is string => typeof s === "string").slice(0, 8) };
  } catch {
    return { q: words, suggestions: [] }; // a nicety: searching works without
  }
}, "offline");

route("GET", /^\/api\/search\/([\w-]+)$/, (db, m) => snapshot(find(db, m[1])), "offline");

route("POST", /^\/api\/search\/([\w-]+)\/more$/, (db, m) => {
  const s = find(db, m[1]);
  for (const [name, p] of s.providers) {
    if (p.more && p.state !== "running") {
      p.page += 1;
      run(s, name);
    }
  }
  return snapshot(s);
}, "offline");
