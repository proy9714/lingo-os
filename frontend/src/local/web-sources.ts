// Sources the phone finds by itself (services/web_sources.py explains it): the news about your topics and what people
// look up today, from any site; Wikipedia's most-read pages; and new sites to follow, put on trial, judged by their
// articles and retired when they don't fit. config/sources.yaml is only where a language starts, so nothing has to be
// updated when a new site appears. Found sites are rows of content_sources, which sync: every device reads them.
//
// A site's robots.txt is read before anything else of it, and only public addresses are asked for.
import { looksLike } from "./detect.ts";
import type { LocalDb } from "./db.ts";
import { DISCOVERY } from "../generated/discovery.ts";
import { cleanTitle, decodeEntities, fetchText, fetchWithin, pageEntries, parseFeed, type FeedEntry } from "./documents.ts";
import { pyJson, putSetting, setting, toIso } from "./router.ts";

export const HUNT_PER_RUN = 3; // fewer than the computer (6): each is a few requests over the phone's connection
export const TRIAL_SHARE = 1 / 3;
const SITES_MAX = 60;
const FRESH_DAYS = 90;
const LOOKED_KEPT = 600;
const LOOK_AGAIN_DAYS = 45;
const RETRY_DAYS = 60;
const [FAILS_REST, FAILS_RETIRED] = [3, 8];
const [RETIRE_TRIES, RETIRE_RATE] = [12, 0.1];
const MIN_ENTRIES = 3;
const MIN_LINKED = 8; // a site without a feed is followed by its front page when that links to this many articles
const DISMISSED_OUT = 3; // articles of a found site put away or disliked, with none opened, and it's retired
const DAY = 86_400_000;
export const AGENT = { "User-Agent": "LingoOS/0.1 (personal language-learning app)" };

const SKIP_HOSTS = [
  "google.", "bing.com", "msn.com", "yahoo.", "youtube.com", "youtu.be", "facebook.com", "instagram.com", "twitter.com", "x.com", "t.co", "tiktok.com",
  "linkedin.com", "pinterest.", "reddit.com", "whatsapp.com", "t.me", "telegram.", "vk.com", "threads.net", "bsky.app", "discord.", "wikipedia.org",
  "wikimedia.org", "wikidata.org", "amazon.", "ebay.", "apple.com", "microsoft.com", "spotify.com", "patreon.com", "paypal.", "github.com", "gravatar.com",
  "wordpress.org", "wix.com", "blogger.com", "doubleclick.", "archive.org", "archive.ph", "bit.ly", "goo.gl", "creativecommons.org", "cookiebot.com",
];

export interface Tally { tried: number; kept: number; fails?: number; rest_until?: string; read_at?: string }
export interface Found { url: string; title: string; site: string | null; published: string | null }
export interface FoundFeed { name: string; url: string; about: string; learner: boolean; found: true }

export function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, "").replace(/^m\./, "");
  } catch {
    return "";
  }
}

/** Not this phone, the home network or a bare number: a name on the public internet. */
export function isPublic(url: string): boolean {
  const host = hostOf(url);
  return /^https?:/i.test(url) && host.includes(".") && !/^[\d.]+$/.test(host) && !host.startsWith("[") && !/\.(local|localhost|lan|internal|home|arpa|test)$/.test(host);
}

export const followable = (url: string) => isPublic(url) && !SKIP_HOSTS.some((s) => hostOf(url).startsWith(s) || `.${hostOf(url)}`.includes(`.${s}`));

/** A tabloid or gossip site of config/sources.yaml's `avoid_sites`, or a part of one. */
export const avoided = (url: string) => DISCOVERY.defaults.avoid_sites.some((site) => hostOf(url) === site || hostOf(url).endsWith(`.${site}`));

const NOT_A_NAME = /^(?:rss|feed|home|homepage|startseite|portada|inicio|accueil|news|noticias|latest)\b/i; // what feeds call themselves

/** A short name from a feed's title: "GEO - Aktuelle Artikel" → "GEO"; a slogan → the site's address. */
export function siteName(title: string, host: string): string {
  const first = title.trim().split(/\s+[-–—|·:»]\s+|\s*[|»]\s*/)[0].trim();
  return first.length >= 2 && first.length <= 40 && !NOT_A_NAME.test(first) ? first : host;
}

async function getPage(url: string, timeout = 12_000): Promise<string> {
  if (!isPublic(url)) throw new Error("not a public web address");
  return (await fetchText(url, timeout, AGENT)).slice(0, 1_500_000);
}

/** Whether a robots.txt lets this app ask for an address: the first rule that matches, for us by name or for everyone. */
export function allowed(robots: string, url: string): boolean {
  const { pathname, search } = new URL(url);
  const groups: { agents: string[]; rules: [boolean, string][] }[] = [];
  let open = false; // still reading a group's names
  for (const raw of robots.split(/\r?\n/)) {
    const line = /^\s*([a-z-]+)\s*:\s*([^#]*)/i.exec(raw);
    if (!line) continue;
    const [name, value] = [line[1].toLowerCase(), line[2].trim()];
    if (name === "user-agent") {
      if (!open) groups.push({ agents: [], rules: [] });
      open = true;
      groups[groups.length - 1].agents.push(value.toLowerCase());
    } else if (name === "allow" || name === "disallow") {
      open = false;
      if (groups.length && (value || name === "disallow")) groups[groups.length - 1].rules.push([name === "allow" || !value, value]);
    }
  }
  const ours = groups.filter((g) => g.agents.some((a) => a !== "*" && a && "lingoos".includes(a)));
  const rules = (ours.length ? ours : groups.filter((g) => g.agents.includes("*"))).flatMap((g) => g.rules);
  const matches = (rule: string) =>
    new RegExp(`^${rule.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\\\$$/, "$")}`).test(pathname + search);
  const best = rules.filter(([, rule]) => matches(rule)).sort((a, b) => b[1].length - a[1].length || Number(b[0]) - Number(a[0]))[0];
  return best?.[0] ?? true;
}

const robotsKept = new Map<string, string>();
/** The robots.txt of a page's site; a site without one allows everything. */
export async function robotsOf(url: string): Promise<string> {
  const root = new URL(url).origin;
  const had = robotsKept.get(root);
  if (had !== undefined) return had;
  const text = await getPage(`${root}/robots.txt`, 8000).catch(() => "");
  robotsKept.set(root, text);
  return text;
}

/** A feed's date as the app stores dates; null when there's none or it's in the future. */
export function isoDate(value: string | null | undefined, now = new Date()): string | null {
  const at = value ? Date.parse(value) : NaN;
  return Number.isNaN(at) || at > now.getTime() + DAY ? null : toIso(new Date(at));
}

const inside = (xml: string, tag: string) =>
  cleanTitle(decodeEntities((new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`).exec(xml)?.[1] ?? "").replace(/^\s*<!\[CDATA\[([\s\S]*)\]\]>\s*$/, "$1")));

/** The newest articles about something, from any site (Bing News, no key). */
export async function newsAbout(locale: string, query: string): Promise<Found[]> {
  const [language] = locale.split("-");
  const params = new URLSearchParams({ q: query, format: "rss", setlang: language, mkt: locale, cc: locale.split("-").pop() ?? "", adlt: "strict" });
  const xml = await fetchText(`https://www.bing.com/news/search?${params}`, 15_000, AGENT);
  const out: Found[] = [];
  for (const [, item] of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const link = decodeEntities(/<link>([\s\S]*?)<\/link>/.exec(item)?.[1]?.trim() ?? "");
    if (!/^https?:\/\//.test(link)) continue;
    const url = new URL(link).searchParams.get("url") ?? link;
    const title = inside(item, "title");
    if (isPublic(url) && title) out.push({ url, title, site: inside(item, "News:Source") || null, published: isoDate(inside(item, "pubDate")) });
  }
  return out;
}

/** What a country looks up today (Google's daily trends), and the articles listed with it. */
export async function trends(locale: string): Promise<{ terms: string[]; pages: string[] }> {
  const xml = await fetchText(`https://trends.google.com/trending/rss?geo=${locale.split("-").pop()}`, 15_000, AGENT);
  const items = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].map((m) => m[1]);
  return {
    terms: items.map((item) => inside(item, "title")).filter(Boolean),
    pages: items.flatMap((item) => [...item.matchAll(/<ht:news_item_url>([\s\S]*?)<\/ht:news_item_url>/g)].map((m) => decodeEntities(m[1].trim()))).filter(isPublic),
  };
}

/** The pages people read most on this language's Wikipedia the day before yesterday. */
export async function mostRead(lang: string, now: Date): Promise<Found[]> {
  const day = new Date(now.getTime() - 2 * DAY).toISOString().slice(0, 10).replaceAll("-", "/");
  const { status, text } = await fetchWithin(`https://api.wikimedia.org/feed/v1/wikipedia/${lang}/featured/${day}`, 15_000, { headers: AGENT });
  if (status !== 200) throw new Error(`Wikipedia answered ${status}`);
  const pages = (JSON.parse(text) as { mostread?: { articles?: { type?: string; title?: string; titles?: { normalized?: string }; content_urls?: { desktop?: { page?: string } } }[] } })
    .mostread?.articles ?? [];
  return pages.flatMap((p) => {
    const url = p.content_urls?.desktop?.page;
    return p.type === "standard" && url ? [{ url, title: p.titles?.normalized ?? (p.title ?? "").replaceAll("_", " "), site: "Wikipedia", published: null }] : [];
  });
}

// ------------------------------------------------------------------------------------------------ a site's feed

/** The feeds a page says it has, the main one first. */
export function feedLinks(page: string, base: string): string[] {
  const out = new Set<string>();
  for (const [tag] of page.slice(0, 400_000).matchAll(/<link\b[^>]*>/gi)) {
    const attr = (name: string) => decodeEntities((new RegExp(`\\s${name}\\s*=\\s*("[^"]*"|'[^']*'|[^\\s>]+)`, "i").exec(tag)?.[1] ?? "").replace(/^["']|["']$/g, ""));
    if (!/alternate/i.test(attr("rel")) || !/(rss|atom)\+xml/i.test(attr("type")) || !attr("href")) continue;
    let url: string;
    try {
      url = new URL(attr("href"), base).href;
    } catch {
      continue;
    }
    if (isPublic(url) && !/comment/i.test(url + attr("title"))) out.add(url);
  }
  return [...out].sort((a, b) => a.length - b.length);
}

/** Other sites a page links to, one page of each. */
export function outbound(page: string, base: string): string[] {
  const own = hostOf(base);
  const out = new Map<string, string>();
  for (const [, raw] of page.matchAll(/<a\b[^>]*?\bhref\s*=\s*["'](https?:\/\/[^"'#\s]+)/gi)) {
    const url = decodeEntities(raw);
    const host = hostOf(url);
    if (followable(url) && !own.includes(host) && !host.includes(own) && !out.has(host)) out.set(host, url);
  }
  return [...out.values()];
}

/** The feed of the site a page is on, if it's worth a trial: offered by the site, in the language, still updated. */
export async function inspect(lang: string, url: string, now: Date): Promise<{ url: string; name: string; site: string } | null> {
  if (!followable(url)) return null;
  const robots = await robotsOf(url);
  let candidates: string[] = [];
  const root = `${new URL(url).origin}/`;
  let front = "";
  let hasFeed = false;
  for (const page of new Set([root, url])) {
    if (!allowed(robots, page)) continue;
    const body = await getPage(page).catch(() => "");
    if (page === root) front = body;
    candidates = feedLinks(body, page);
    if (candidates.length) break;
  }
  for (const address of candidates.slice(0, 3)) {
    if (hostOf(address) === hostOf(url) && !allowed(robots, address)) continue;
    const xml = await getPage(address).catch(() => "");
    let entries: FeedEntry[];
    try {
      entries = parseFeed(xml);
    } catch {
      continue;
    }
    hasFeed ||= entries.length > 0;
    if (entries.length < MIN_ENTRIES || !looksLike(lang, entries.slice(0, 25).map((e) => e.title).join(" . "))) continue;
    const newest = Math.max(...entries.map((e) => Date.parse(isoDate(e.published, now) ?? "")).filter((n) => !Number.isNaN(n)));
    if (!Number.isFinite(newest) || now.getTime() - newest > FRESH_DAYS * DAY) continue;
    return { url: address, name: siteName(inside(xml, "title"), hostOf(url)), site: hostOf(url) };
  }
  if (front && !hasFeed) { // no feed: its front page says what's new
    const links = pageEntries(front, root).filter((e) => allowed(robots, e.url));
    if (links.length >= MIN_LINKED && looksLike(lang, links.slice(0, 40).map((e) => e.title).join(" . "))) return { url: root, name: hostOf(url), site: hostOf(url) };
  }
  return null;
}

// ------------------------------------------------------------------------------------------------ the sites followed

const ROWS = "language_code = ? AND kind = 'rss' AND origin = 'discovered'";

export const followed = (db: LocalDb, lang: string): FoundFeed[] =>
  db.rows(`SELECT name, target, json_extract(config_json, '$.about') FROM content_sources WHERE ${ROWS} AND enabled = 1 ORDER BY id`, [lang])
    .map(([name, url, about]) => ({ name: String(name), url: String(url), about: String(about ?? ""), learner: false, found: true }));

export const resting = (t: Tally | undefined, now: Date) => Boolean(t?.rest_until) && Date.parse(t!.rest_until!) > now.getTime();

/** Note whether a feed answered; one that keeps failing rests, longer each time. */
export function answered(t: Tally, ok: boolean, now: Date): void {
  if (ok) {
    delete t.fails;
    delete t.rest_until;
    return;
  }
  t.fails = (t.fails ?? 0) + 1;
  if (t.fails >= FAILS_REST) t.rest_until = toIso(new Date(now.getTime() + Math.min(14, 2 ** (t.fails - FAILS_REST)) * DAY));
}

const rate = (t: Tally | undefined) => ((t?.kept ?? 0) + 1) / ((t?.tried ?? 0) + 2);

/** Retire found sites that never fit or stopped answering; give retired ones another chance in time. One you switched
 * off yourself stays off. */
export function tend(db: LocalDb, lang: string, tallies: Record<string, Tally>, now: Date): void {
  const flip = (id: number, url: string, config: Record<string, unknown>, on: boolean) => {
    const { retired_at: _was, ...rest } = config;
    db.run("UPDATE content_sources SET enabled = ?, config_json = ? WHERE id = ?", [Number(on), pyJson(on ? rest : { ...rest, retired_at: toIso(now) }, false), id]);
    if (on) delete tallies[url];
  };
  const unwanted = new Set(db.rows(
    "SELECT cs.target FROM content_sources cs JOIN content_items ci ON ci.language_code = cs.language_code AND ci.type = 'article' " +
      "AND json_extract(ci.metadata_json, '$.discovered_via') = 'feed: ' || cs.name " +
      "WHERE cs.language_code = ? AND cs.kind = 'rss' AND cs.origin = 'discovered' AND cs.enabled = 1 GROUP BY cs.id " +
      "HAVING SUM(ci.status = 'dismissed' OR COALESCE(json_extract(ci.metadata_json, '$.opinion'), '') = 'dislike') >= ? " +
      "AND SUM(ci.last_opened_at IS NOT NULL AND COALESCE(json_extract(ci.metadata_json, '$.opinion'), '') <> 'dislike') = 0", [lang, DISMISSED_OUT],
  ).map((r) => String(r[0])));
  const active: [number, number, string, Record<string, unknown>][] = [];
  for (const [id, target, enabled, raw] of db.rows(`SELECT id, target, enabled, config_json FROM content_sources WHERE ${ROWS}`, [lang])) {
    const url = String(target);
    const config = JSON.parse(String(raw || "{}")) as Record<string, unknown>;
    const t = tallies[url];
    if (enabled) {
      if (((t?.tried ?? 0) >= RETIRE_TRIES && rate(t) < RETIRE_RATE) || unwanted.has(url) || (t?.fails ?? 0) >= FAILS_RETIRED) flip(Number(id), url, config, false);
      else active.push([rate(t), Number(id), url, config]);
    } else if (config.retired_at && now.getTime() - Date.parse(String(config.retired_at)) > RETRY_DAYS * DAY) flip(Number(id), url, config, true);
  }
  active.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  for (const [, id, url, config] of active.slice(0, Math.max(0, active.length - SITES_MAX))) flip(id, url, config, false);
}

const pagesOf = (db: LocalDb, sql: string, lang: string) => db.rows(sql, [lang]).map((r) => String(r[0])).filter(followable);

/** Look at a few sites not followed yet (yours, ones linked from articles that suited you, ones that came up in a
 * search) and put those with a living feed in the language on trial. Returns their names. */
export async function hunt(db: LocalDb, lang: string, listed: string[], seen: string[], now: Date, live: () => boolean): Promise<string[]> {
  const key = `daily.sites_looked.${lang}`; // this phone's own
  const looked = Object.fromEntries(Object.entries(setting<Record<string, string>>(db, key, {})).filter(([, at]) => now.getTime() - Date.parse(at) < LOOK_AGAIN_DAYS * DAY));
  const known = new Set([
    ...listed.map(hostOf), ...Object.keys(looked),
    ...db.rows("SELECT target, json_extract(config_json, '$.site') FROM content_sources WHERE language_code = ? AND kind = 'rss'", [lang])
      .flatMap(([url, site]) => [hostOf(String(url)), String(site ?? "")]),
  ]);
  const article = "FROM content_items ci LEFT JOIN content_scores cs ON cs.content_item_id = ci.id WHERE ci.language_code = ? AND ci.type = 'article' AND ci.source_url LIKE 'http%' ";
  const yours = pagesOf(db, `SELECT ci.source_url ${article} AND (ci.origin = 'user_added' OR json_extract(ci.metadata_json, '$.opinion') = 'like' OR ci.progress >= 0.5) ` +
    "AND COALESCE(json_extract(ci.metadata_json, '$.opinion'), '') <> 'dislike' ORDER BY COALESCE(ci.last_opened_at, ci.added_at) DESC LIMIT 40", lang);
  const fitting = pagesOf(db, `SELECT ci.source_url ${article} AND cs.band IN ('i_plus_1', 'comfortable') ORDER BY (ci.last_opened_at IS NOT NULL) DESC, RANDOM() LIMIT 20`, lang).slice(0, 2);
  const linked = (await Promise.all(fitting.map((url) => getPage(url).then((page) => outbound(page, url).filter((u) => !avoided(u)).slice(0, 8), () => [] as string[])))).flat();
  const queues: [string[], string][] = [[yours, "a site you read"], [linked, "linked from an article at your level"], [seen, "came up in a search"]];
  const plan: [string, string][] = [];
  for (let n = 0; n < Math.max(...queues.map(([q]) => q.length)) && plan.length < HUNT_PER_RUN; n++) {
    for (const [queue, via] of queues) {
      const host = hostOf(queue[n] ?? "");
      if (!host || known.has(host) || plan.length >= HUNT_PER_RUN) continue;
      known.add(host);
      plan.push([queue[n], via]);
    }
  }
  const added: string[] = [];
  const sites = await Promise.all(plan.map(([url]) => inspect(lang, url, now).catch(() => null)));
  if (!live()) return added;
  plan.forEach(([url, via], n) => {
    const site = sites[n];
    const fresh = site && db.run(
      "INSERT OR IGNORE INTO content_sources (language_code, kind, name, target, origin, enabled, fetch_every_hours, config_json) VALUES (?, 'rss', ?, ?, 'discovered', 1, 24, ?)",
      [lang, site.name, site.url, pyJson({ via, site: site.site, found_at: toIso(now) }, false)],
    ).changes;
    if (fresh) added.push(site.name);
    else looked[hostOf(url)] = toIso(now);
  });
  putSetting(db, key, Object.fromEntries(Object.entries(looked).sort((a, b) => (a[1] < b[1] ? -1 : 1)).slice(-LOOKED_KEPT)));
  return added;
}
