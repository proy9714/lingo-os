// Searching from the phone (services/search.py): YouTube and your library for videos; the news, the sites it follows,
// Wikipedia and its sister projects, your library and the texts in it for articles; single episodes and whole shows for
// podcasts. "An exact phrase", -word and site:example.org work, and an English word is looked up in your language. The places are asked side by side and each one's results show as it answers; levels are then
// worked out a few at a time, for the first results of a page (more would be a lot to fetch over a phone's connection):
// the rest stay, marked "Level not checked", and opening one adds it. Whole playlists aren't measured (they open on
// their own page: youtube-lists.ts); a channel comes among them, as the list of its videos.
import type { LocalDb } from "./db.ts";
import { localeOf, markRefused, measureArticle, measureVideo, pace, youtubeRefused } from "./discover.ts";
import { cleanTitle, decodeEntities, DocumentError, fetchText, fetchWithin } from "./documents.ts";
import { DISCOVERY } from "../generated/discovery.ts";
import { PODCAST_DIRECTORY } from "../generated/podcasts.ts";
import "./book-search.ts";
import { looksLike, otherLanguageTitle } from "./detect.ts";
import { parseFeed, readSource, type FeedEntry } from "./documents.ts";
import { bestRank } from "./packs.ts";
import { episodeLevel, episodeSearch, itemOf as episodeItem, namedAs, searchedEpisodes, sources as podcastSources, type Level } from "./podcast-extras.ts";
import { searchPodcasts } from "./podcasts.ts";
import { answer, LocalApiError, requireLanguage, route, type Context } from "./router.ts";
import { allowed, followed, hostOf, isoDate, robotsOf } from "./web-sources.ts";
import { channelPlaylist, openPlaylist, parseChannel, parsePlaylistId, resolveChannel, searchChannels, searchPlaylists, searchVideos, YouTubeError, type Listing } from "./youtube.ts";
import { savedLists } from "./youtube-lists.ts";

type Kind = "video" | "article" | "podcast";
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
  published: string | null;
  feed_url: string | null;
  guid: string | null;
  level: Level | null;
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
  ask: Ask;
  also: string | null; // what an English word is called in your language
  known: Promise<void>; // settled once that's looked up
  left: boolean; // another search took its place: stop measuring
}

const PROVIDERS: Record<Kind, string[]> = { video: ["library", "youtube", "playlists"], article: ["library", "texts", "news", "sites", "wikipedia", "wikis"], podcast: ["library", "episodes", "shows"] };
const LABELS: Record<string, string> = { library: "Your library", youtube: "YouTube", playlists: "YouTube playlists", news: "News", wikipedia: "Wikipedia",
  texts: "Inside your texts", sites: "Sites you follow", wikis: "Wikisource and Wikivoyage", episodes: "Episodes", shows: "Shows" };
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
  const all = (s.kind === "video" ? s.query : s.ask.words).split(" ");
  const long = all.filter((w) => [...w].length >= 2).slice(0, 6);
  const words = long.length ? long : [s.query];
  const types = s.kind === "video" ? VIDEO_TYPES : s.kind === "podcast" ? ["podcast_episode"] : READ_TYPES;
  const where = words.map(() => "(ci.title LIKE ? OR ci.creator LIKE ? OR json_extract(ci.metadata_json, '$.site') LIKE ?)").join(" AND ");
  return s.db
    .rows(
      "SELECT ci.id, ci.type, ci.title, ci.creator, ci.external_id, ci.source_url, ci.duration_sec, cs.coverage, json_extract(ci.metadata_json, '$.image'), " +
        "json_extract(ci.metadata_json, '$.site'), ci.published_at FROM content_items ci LEFT JOIN content_scores cs ON cs.content_item_id = ci.id " +
        `WHERE ci.language_code = ? AND ci.type IN (${types.map((t) => `'${t}'`).join(", ")}) AND ci.status NOT IN ('dismissed', 'archived') ` +
        `AND ${where} ORDER BY (cs.coverage IS NOT NULL) DESC, ci.last_opened_at DESC, ci.id DESC LIMIT ? OFFSET ?`,
      [s.language, ...words.flatMap((w) => [`%${w}%`, `%${w}%`, `%${w}%`]), LIBRARY_PAGE, page * LIBRARY_PAGE],
    )
    .map(([id, type, title, creator, external, url, duration, coverage, image, site, published]) => ({
      item_id: Number(id), video_id: type === "youtube" ? String(external) : null, url: type === "youtube" ? null : (url as string | null),
      title: String(title), channel: creator as string | null, site: site as string | null, image: image as string | null,
      duration_sec: duration as number | null, published: published as string | null, state: coverage === null ? "unchecked" : "ready",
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
      published: isoDate(inside("pubDate")),
    });
  }
  return out.slice(0, PER_PAGE);
}

async function news(s: Search, page: number): Promise<Raw[]> {
  const locale = localeOf(s.db, s.language);
  const [language] = locale.split("-");
  const params = new URLSearchParams({
    q: asked(s, "words"), format: "rss", setlang: language, mkt: locale, cc: locale.split("-").pop() ?? "", first: String(page * PER_PAGE + 1),
  });
  return parseNews(await ask(`https://www.bing.com/news/search?${params}`));
}

const wikipedia = (s: Search, page: number) => wiki(s, page, "wikipedia", "Wikipedia");
const WIKIVOYAGE = ["de", "es", "fr", "it", "ja", "pt", "ro", "ru", "zh", "hi", "bn"];
/** Stories and older texts, and travel. */
async function wikis(s: Search, page: number): Promise<Raw[]> {
  const [texts, travel] = await Promise.all([
    wiki(s, page, "wikisource", "Wikisource"), WIKIVOYAGE.includes(s.language) ? wiki(s, page, "wikivoyage", "Wikivoyage") : [],
  ]);
  const stories = texts.filter((r) => !/^[A-ZÄÖÜ]{2,6}\d*:/.test(r.title)); // not its old encyclopaedias' entries ("RE:Mulciber")
  return Array.from({ length: Math.max(stories.length, travel.length) }, (_, n) => [stories[n], travel[n]]).flat().filter(Boolean);
}

async function wiki(s: Search, page: number, project: string, site: string): Promise<Raw[]> {
  const locale = localeOf(s.db, s.language);
  const params = new URLSearchParams({
    action: "query", generator: "search", gsrsearch: asked(s, "full"), gsrlimit: String(PER_PAGE), gsroffset: String(page * PER_PAGE), gsrnamespace: "0",
    prop: "pageimages|info|extracts", piprop: "thumbnail", pithumbsize: "640", inprop: "url", exintro: "1", explaintext: "1", exsentences: "2",
    exlimit: String(PER_PAGE), format: "json", formatversion: "2", origin: "*",
    ...(s.language === "zh" ? { variant: /(TW|HK)$/.test(locale) ? "zh-tw" : "zh-cn" } : {}),
  });
  const data = JSON.parse(await ask(`https://${s.language}.${project}.org/w/api.php?${params}`)) as {
    query?: { pages?: { index?: number; title?: string; fullurl?: string; extract?: string; thumbnail?: { source?: string } }[] };
  };
  return (data.query?.pages ?? [])
    .filter((p) => p.title && p.fullurl)
    .sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
    .map((p) => ({
      url: p.fullurl!, title: p.title!, site, image: p.thumbnail?.source ?? null, snippet: (p.extract ?? "").trim().slice(0, 240) || null,
    }));
}

// ------------------------------------------------------------------------------------------------ what you typed

export interface Ask { words: string; full: string; exact: string[]; without: string[]; site: string | null }
const ONLY_SITE = ["library", "news", "sites"]; // places where asking for one site makes sense
const OWN_OPERATORS = ["wikipedia", "wikis"]; // they understand "a phrase" and -word themselves

/** "an exact phrase", -word (or -"a phrase") to leave out, and site:example.org, apart from the words. */
export function parseQuery(query: string): Ask {
  const [exact, without, rest]: string[][] = [[], [], []];
  let site: string | null = null;
  for (const [, minus, phrase, word] of query.matchAll(/(?:(?<=\s)|^)(-?)(?:"([^"]+)"|(\S+))/g)) {
    const value = phrase ?? word;
    if (minus) without.push(value.toLowerCase());
    else if (phrase === undefined && /^site:./i.test(value)) site = value.slice(5).toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/+$/, "");
    else {
      if (phrase !== undefined) exact.push(value.toLowerCase());
      rest.push(value);
    }
  }
  const words = rest.join(" ").trim() || (site ?? "").split(".")[0] || query;
  const full = [
    ...exact.map((e) => `"${e}"`), ...rest.filter((r) => !exact.includes(r.toLowerCase())), ...without.map((w) => (w.includes(" ") ? `-"${w}"` : `-${w}`)),
  ].join(" ");
  return { words, full: full || words, exact, without, site };
}

/** What a place is asked for: your words, or what an English one is called in your language. */
const asked = (s: Search, form: "words" | "full") => s.also ?? s.ask[form];

function wanted(s: Search, r: Raw, provider: string): boolean {
  const said = [r.title, r.snippet, r.site, r.channel].join(" ").toLowerCase();
  if (s.ask.without.some((w) => said.includes(w))) return false;
  if (!s.also && ![...OWN_OPERATORS, "texts"].includes(provider) && s.ask.exact.some((e) => !said.includes(e))) return false;
  const at = hostOf(r.url ?? "");
  return !s.ask.site || at === s.ask.site || at.endsWith(`.${s.ask.site}`);
}

const COMMON_WORD = 15_000;
const translated = new Map<string, string | null>();

/** What an English word is called in your language: the title of the same Wikipedia page there. Null for a word that is
 * your language's already, or has no such page. */
async function inYourLanguage(s: Search): Promise<string | null> {
  const { words } = s.ask;
  if (s.ask.site || !/^[A-Za-z][A-Za-z' -]{1,60}$/.test(words) || words.split(" ").length > 4) return null;
  await s.ctx.ranks?.(s.language).catch(() => undefined);
  const common = (w: string) => (bestRank(s.db, s.language, w.toLowerCase(), [w, w[0].toUpperCase() + w.slice(1).toLowerCase()]) ?? Infinity) <= COMMON_WORD;
  if (words.split(" ").some(common)) return null;
  const key = `${s.language}|${words.toLowerCase()}`;
  if (!translated.has(key)) {
    const params = new URLSearchParams({
      action: "query", titles: words[0].toUpperCase() + words.slice(1), redirects: "1", prop: "langlinks", lllang: s.language, format: "json", formatversion: "2", origin: "*",
    });
    const { status, text } = await fetchWithin(`https://en.wikipedia.org/w/api.php?${params}`, 4000, { headers: AGENT });
    if (status !== 200) return null;
    const data = JSON.parse(text) as { query?: { pages?: { langlinks?: { title?: string }[] }[] } };
    const title = (data.query?.pages?.[0]?.langlinks?.[0]?.title ?? "").replace(/\s*[(（].*$/, "").trim();
    translated.set(key, title && title.toLowerCase() !== words.toLowerCase() ? title : null);
  }
  return translated.get(key) ?? null;
}

// ------------------------------------------------------------------------------------------------ more places

/** Inside the texts on your shelves: where each says it (book-search.ts). */
async function texts(s: Search, page: number): Promise<Raw[]> {
  if (page > 0) return [];
  const found = (await answer(s.db, "GET", "/api/content/search", new URLSearchParams({ lang: s.language, q: asked(s, "words").slice(0, 100) }), null, s.ctx)) as {
    items: { item: { id: number; title: string; creator: string | null }; hits: { before: string; match: string; after: string }[] }[];
  };
  return found.items.map(({ item, hits }) => ({
    item_id: item.id, title: item.title, channel: item.creator, state: "ready" as const, snippet: hits[0] ? `${hits[0].before}${hits[0].match}${hits[0].after}` : null,
  }));
}

const SITES_ASKED = 10;
/** A WordPress blog (its feed ends in /feed) answers searches as a feed; of any other site, its newest articles. */
async function onSite(feed: { name: string; url: string; links?: string }, words: string): Promise<Raw[]> {
  const blog = /^(https?:\/\/[^?]+?)\/feed\/?$/.exec(feed.url)?.[1];
  let entries: FeedEntry[] | null = null;
  if (blog) {
    const address = `${blog}/?${new URLSearchParams({ s: words, feed: "rss2" })}`;
    if (allowed(await robotsOf(address), address)) entries = await fetchText(address, 8000, AGENT).then(parseFeed).catch(() => null);
  }
  if (feed.links && feed.url.includes("/wiki/")) { // an encyclopaedia: the page of that name
    const name = words.trim().slice(0, 1).toUpperCase() + words.trim().slice(1);
    const url = `${feed.url.slice(0, feed.url.lastIndexOf("/"))}/${encodeURIComponent(name.replaceAll(" ", "_"))}`;
    entries = await fetchText(url, 8000, AGENT).then(() => [{ title: name, url }], () => null);
  }
  if (!entries) {
    const each = words.toLowerCase().split(" ");
    entries = readSource(await fetchText(feed.url, 8000, AGENT), feed.url, feed.links).filter((e) => each.every((w) => e.title.toLowerCase().includes(w)));
  }
  return entries.slice(0, 6).map((e) => ({ url: e.url, title: e.title, site: feed.name, published: isoDate(e.published) }));
}

async function sites(s: Search, page: number): Promise<Raw[]> {
  if (page > 0) return [];
  const all = [...(DISCOVERY.languages[s.language]?.feeds ?? []), ...followed(s.db, s.language).reverse()];
  const chosen = s.ask.site ? all.filter((f) => hostOf(f.url).endsWith(s.ask.site!)) : all;
  const lists = await Promise.all(chosen.slice(0, SITES_ASKED).map((f) => onSite(f, asked(s, "words")).catch(() => [] as Raw[])));
  const out: Raw[] = [];
  for (let n = 0; n < 6; n++) for (const list of lists) if (list[n]) out.push(list[n]);
  return out;
}

const EPISODES_PAGE = 15;
async function episodes(s: Search, page: number): Promise<Raw[]> {
  const country = (PODCAST_DIRECTORY.countries[s.language] ?? ["us"])[0];
  const found = await episodeSearch(asked(s, "words"), country, Math.min(200, (page + 1) * EPISODES_PAGE + 1));
  if (searchedEpisodes.size > 2000) searchedEpisodes.clear();
  return found.slice(page * EPISODES_PAGE, (page + 1) * EPISODES_PAGE).map((e) => {
    searchedEpisodes.set(`${e.feed_url}#${e.guid}`, e);
    const level = namedAs(s.db, s.language, e.show, e.author, e.title);
    const foreign = otherLanguageTitle(e.title, s.language) || (e.description.length > 120 && !looksLike(s.language, e.description));
    return {
      feed_url: e.feed_url, guid: e.guid, title: e.title, channel: e.show, image: e.image, published: isoDate(e.published), duration_sec: e.duration_sec,
      snippet: e.description.replace(/<[^>]+>/g, " ").slice(0, 240) || null, level, ...(foreign && !level ? { state: "other_language" as const } : {}),
    };
  }).sort((a, b) => Number("state" in a) - Number("state" in b)); // those in another language after the others
}

async function shows(s: Search, page: number): Promise<Raw[]> {
  if (page > 0) return [];
  return (await searchPodcasts(s.language, asked(s, "words"), { directory: podcastSources.directory })).map((show) => ({
    feed_url: show.feed_url, title: show.title, channel: show.author, image: show.image, site: show.genre, video_count: show.episodes,
    level: namedAs(s.db, s.language, show.title, show.author), state: "unchecked" as const,
  }));
}

const FETCH: Record<string, (s: Search, page: number) => Raw[] | Promise<Raw[]>> = { library, youtube, playlists, news, wikipedia, texts, sites, wikis, episodes, shows };

// ------------------------------------------------------------------------------------------------ results

/** The same article under small variations of its address (services/search.py normalize_url). */
export function normalizeUrl(address: string): string {
  const url = new URL(address);
  const query = url.search.slice(1).split("&").filter((p) => p && !/^(utm_|fbclid$|gclid$|ocid$|cvid$|ei$|ref$|at_)/.test(p.split("=")[0].toLowerCase()));
  return `${url.host.toLowerCase().replace(/^www\./, "").replace(/^m\./, "")}${url.pathname.replace(/\/+$/, "") || "/"}?${query.sort().join("&")}`;
}

const keyOf = (r: Raw) => (r.feed_url ? (r.guid ? `ep:${r.feed_url}#${r.guid}` : `show:${r.feed_url}`) : r.playlist_id ? `pl:${r.playlist_id}` : r.video_id ? `yt:${r.video_id}` : r.url && /^https?:\/\//.test(r.url) ? `url:${normalizeUrl(r.url)}` : `item:${r.item_id}`);

/** The item this result already is in the app, if it is. */
function itemOf(s: Search, r: Raw): number | null {
  if (r.playlist_id) return null;
  if (r.item_id) return r.item_id;
  if (r.feed_url) return r.guid ? episodeItem(s.db, r.feed_url, r.guid) : null;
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
      url: null, site: null, image: null, snippet: null, video_id: null, channel: null, channel_url: null, duration_sec: null,
      published: null, feed_url: null, guid: null, level: null, ...raw,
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
      if (s.kind !== "video") await s.known;
      const found = s.kind === "video" || !s.ask.site || ONLY_SITE.includes(name) ? await FETCH[name](s, page) : [];
      const added = add(s, name, s.kind === "video" ? found : found.filter((r) => wanted(s, r, name)), page);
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
    } else if (s.kind === "podcast") {
      result.level = (await episodeLevel(s.db, s.language, result.feed_url!, result.guid!).catch(() => null)) ?? result.level;
      result.state = result.level ? "ready" : "unchecked";
    } else {
      const measured = await measureArticle(s.db, s.language, result.url!, via, result.site, { image: result.image, published: result.published });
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

const LEVEL_FIT: Record<string, number> = { i_plus_1: 0.9, comfortable: 0.7, stretch: 0.6, too_easy: 0.25, too_hard: 0.1 };

function present(s: Search, r: Result, saved: Map<string, string[]>) {
  const row = r.item_id === null ? undefined : s.db.get<Record<string, unknown>>(
    "SELECT ci.id, ci.type, ci.title, ci.creator, ci.source, ci.external_id, ci.duration_sec, ci.word_count, cs.coverage, cs.band, cs.estimated, " +
      `cs.expected_unknown, cs.i1_score, ci.metadata_json, ${WATCHED} AS watched FROM content_items ci LEFT JOIN content_scores cs ON cs.content_item_id = ci.id WHERE ci.id = ?`,
    [r.item_id],
  );
  const relevance = (1 / (1 + 0.06 * r.position)) * (r.also.length ? 1.15 : 1);
  const fit = row && row.coverage !== null ? Number(row.i1_score) || 0 : r.state === "measuring" ? null : (LEVEL_FIT[r.level?.band ?? ""] ?? 0.3);
  const rank = fit === null ? null : Math.round((0.5 + 0.5 * relevance) * (0.2 + fit) * 1e4) / 1e4;
  const meta = JSON.parse(String(row?.metadata_json || "{}")) as { image?: string; site?: string };
  const { item_id: _item, channel_url: _channel, ...shown } = r;
  return {
    ...shown, playlist_id: r.playlist_id ?? null, video_count: r.video_count ?? null, thumbnail_video: r.thumbnail_video ?? null,
    saved: saved.has(r.playlist_id ?? ""), lists: saved.get(r.playlist_id ?? "") ?? [], rank, reasons: [],
    pick: (!row && r.state === "ready" && PICK_BANDS.includes(r.level?.band ?? "")) || Boolean(row && r.state === "ready" && PICK_BANDS.includes(String(row.band)) && !row.estimated && !row.watched && rank !== null && rank >= 0.45),
    item: row
      ? {
          id: row.id, type: row.type, kind: row.type === "podcast_episode" && s.kind === "podcast" ? "podcast" : VIDEO_TYPES.includes(String(row.type)) ? "video" : "reading", title: row.title, creator: row.creator,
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
    id: s.id, language: s.language, kind: s.kind, query: s.query, also_searched: s.also, results: s.results.map((r) => present(s, r, saved)),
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
  const kind: Kind = body?.kind === "article" || body?.kind === "podcast" ? body.kind : "video";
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
    ask: parseQuery(query), also: null, known: Promise.resolve(),
  };
  if (kind !== "video") s.known = inYourLanguage(s).then((word) => void (s.also = word), () => undefined);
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
