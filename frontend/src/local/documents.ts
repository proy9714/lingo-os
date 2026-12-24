// Texts the phone adds itself (docs/SYNC.md, phase 5): pasted text, an article from a link, a podcast's feed. Ports
// of backend/app/ingest/documents.py and feeds.py, kept small: an article's text is taken from its paragraphs (the
// computer uses a full article extractor), and feeds are read with a few patterns rather than an XML library, so the
// same code runs in the app and in the tests under Node.

export class DocumentError extends Error {
  /** the site couldn't be reached at all (no internet, or it's down), rather than having nothing to read */
  readonly unreachable: boolean;
  constructor(message: string, unreachable = false) {
    super(message);
    this.unreachable = unreachable;
  }
}

export interface Doc {
  title: string;
  author: string | null;
  paragraphs: string[];
  image: string | null;
  site: string | null;
}

/** A chapter of a book, or a page of a PDF. */
export interface Section {
  title: string | null;
  paragraphs: string[];
}

export interface Book {
  title: string;
  author: string | null;
  sections: Section[];
}

const MAX_PARAGRAPH = 1200;

/** A long paragraph cut at sentence ends into pieces of up to 1,200 characters. */
export function splitLong(text: string): string[] {
  if (text.length <= MAX_PARAGRAPH) return [text];
  const parts: string[] = [];
  let current = "";
  for (const sentence of text.split(/(?<=[.!?。！？])\s*/)) {
    if (current && current.length + sentence.length > MAX_PARAGRAPH) {
      parts.push(current.trim());
      current = "";
    }
    current += sentence + (/[。！？]$/.test(sentence) ? "" : " ");
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

export function parseText(title: string, text: string): Doc {
  const paragraphs = text.split(/\n\s*\n|\n/).filter((b) => b.trim()).flatMap((b) => splitLong(b.trim()));
  if (!paragraphs.length) throw new DocumentError("the text is empty");
  return { title, author: null, paragraphs, image: null, site: null };
}

// ------------------------------------------------------------------------------------------------ HTML

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "–", mdash: "—", hellip: "…", laquo: "«", raquo: "»", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“" };

// the accented letters and signs of Latin-1, in order from character 160: books write "&eacute;" for é
const LATIN = ("nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2 sup3 acute micro para middot " +
  "cedil sup1 ordm raquo frac14 frac12 frac34 iquest Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute " +
  "Icirc Iuml ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig agrave aacute acirc atilde auml " +
  "aring aelig ccedil egrave eacute ecirc euml igrave iacute icirc iuml eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute " +
  "ucirc uuml yacute thorn yuml").split(" ");
const NAMED = new Map(LATIN.map((name, i) => [name, String.fromCharCode(160 + i)]));
for (const [name, char] of [["OElig", "Œ"], ["oelig", "œ"], ["Scaron", "Š"], ["scaron", "š"], ["Yuml", "Ÿ"], ["sbquo", "‚"], ["bdquo", "„"], ["lsaquo", "‹"],
  ["rsaquo", "›"], ["euro", "€"], ["bull", "•"], ["dagger", "†"], ["Dagger", "‡"], ["ensp", " "], ["emsp", " "], ["thinsp", " "], ["zwnj", "\u200c"],
  ["zwj", "\u200d"], ["lrm", "\u200e"], ["rlm", "\u200f"]] as const) NAMED.set(name, char);

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (whole, name: string) => {
    if (name[0] === "#") {
      const code = name[1].toLowerCase() === "x" ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1));
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : whole;
    }
    return NAMED.get(name) ?? ENTITIES[name.toLowerCase()] ?? whole;
  });
}

const RUBY_READINGS = /<r[tp](?=[\s>])[^>]*>[\s\S]*?<\/r[tp]>/gi;
const TAGS = /<[^>]+>/g;

/** Feed titles may carry escaped HTML, such as furigana: JR<ruby>渋谷駅<rt>しぶやえき</rt></ruby> -> JR渋谷駅. */
export function cleanTitle(raw: string): string {
  const value = decodeEntities(raw).replace(RUBY_READINGS, "").replace(TAGS, "");
  return decodeEntities(value).split(/\s+/).filter(Boolean).join(" ");
}

const BLOCKED_TITLES = ["client challenge", "just a moment", "attention required", "access denied", "are you a robot",
  "verify you are human", "security check", "please enable javascript", "403 forbidden", "captcha"];
const DROP = /<(script|style|noscript|svg|nav|header|footer|aside|form|figure|template|iframe|button)\b[\s\S]*?<\/\1\s*>/gi;
const BLOCK = /<\/?(p|div|h[1-6]|li|blockquote|br|tr|section|article|dd|dt|main|ul|ol|table)\b[^>]*>/gi;

function meta(html: string, ...names: string[]): string | null {
  for (const name of names) {
    const tag = new RegExp(`<meta\\b[^>]*(?:property|name)=["']${name}["'][^>]*>`, "i").exec(html)?.[0];
    const content = tag ? /content=["']([^"']*)["']/i.exec(tag)?.[1] : undefined;
    if (content?.trim()) return decodeEntities(content.trim());
  }
  return null;
}

/** The article in a web page: its paragraphs (from <article>, else <main>, else the page), title, picture, site. */
const STORY_SITE = "storybookscanada.ca";

/** A story of Storybooks Canada: each line stands there in three languages, its own marked `def` (documents.py story_page). */
function storyPage(html: string): Doc {
  const lines = [...html.matchAll(/<(span|div)\b[^>]*class="[^"]*\bdef\b[^"]*"[^>]*>([\s\S]*?)<\/\1>/g)]
    .map((m) => decodeEntities(m[2].replace(/<[^>]+>/g, " ")).split(/\s+/).filter(Boolean).join(" ")).filter(Boolean);
  if (lines.length < 4) throw new DocumentError("no article text found on that page");
  const picture = /src="(\/images\/[^"]+)"/.exec(html)?.[1];
  return { title: lines[0], author: null, paragraphs: lines.slice(1), image: picture ? `https://www.${STORY_SITE}${picture}` : null, site: "Storybooks Canada" };
}

export function extractArticle(html: string, url: string): Doc {
  if (url.includes(`${STORY_SITE}/stories/`)) return storyPage(html);
  const page = html.replace(/<!--[\s\S]*?-->/g, "").replace(RUBY_READINGS, "");
  const title = meta(page, "og:title", "twitter:title") ?? cleanTitle(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(page)?.[1] ?? "") ?? url;
  if (BLOCKED_TITLES.some((b) => title.toLowerCase().includes(b))) throw new DocumentError("the site showed a bot check instead of the article");
  const articles = [...page.matchAll(/<article\b[^>]*>([\s\S]*?)<\/article>/gi)].map((m) => m[1]).sort((a, b) => b.length - a.length);
  const body = articles[0] ?? /<main\b[^>]*>([\s\S]*?)<\/main>/i.exec(page)?.[1] ?? /<body\b[^>]*>([\s\S]*)<\/body>/i.exec(page)?.[1] ?? page;
  const text = body.replace(DROP, "\n").replace(BLOCK, "\n\n").replace(TAGS, "");
  const paragraphs = decodeEntities(text)
    .split(/\n\s*\n/)
    .map((p) => p.split(/\s+/).filter(Boolean).join(" "))
    .filter((p) => p.length >= 40 || /[.!?。！？]$/.test(p))
    .flatMap(splitLong);
  if (paragraphs.join("").length < 200) throw new DocumentError("no article text found on that page");
  const image = meta(page, "og:image", "twitter:image");
  return {
    title: title || url,
    author: meta(page, "author", "article:author"),
    paragraphs,
    image: image?.startsWith("https://") ? image : null,
    site: meta(page, "og:site_name"),
  };
}

const BLOCKS = new Set("p div h1 h2 h3 h4 h5 h6 li blockquote br tr section article dd dt".split(" "));
const SKIPPED = new Set("rt rp script style head title nav".split(" "));

/** Where a tag ends: the ">" that isn't inside a quoted value. */
function tagEnd(markup: string, from: number): number {
  let quote = "";
  for (let i = from; i < markup.length; i++) {
    const c = markup[i];
    if (quote) {
      if (c === quote) quote = "";
    } else if (c === '"' || c === "'") quote = c;
    else if (c === ">") return i;
  }
  return markup.indexOf(">", from); // a quote that's never closed
}

/** A chapter's page as plain text (documents.py html_to_section): its paragraphs, and its first heading as the title.
 * Only text comes out, never markup: a book is someone else's file. */
export function htmlSection(markup: string): Section {
  const out: Section = { title: null, paragraphs: [] };
  let buffer: string[] = [];
  let skip = 0;
  let heading = false;
  const flush = () => {
    const text = buffer.join("").split(/\s+/).filter(Boolean).join(" ");
    buffer = [];
    if (text) {
      if (heading && out.title === null) out.title = text;
      out.paragraphs.push(...splitLong(text));
    }
    heading = false;
  };
  const open = (tag: string) => {
    if (SKIPPED.has(tag)) skip += 1;
    else if (BLOCKS.has(tag)) {
      flush();
      heading = tag === "h1" || tag === "h2" || tag === "h3";
    }
  };
  const close = (tag: string) => {
    if (SKIPPED.has(tag)) skip = Math.max(0, skip - 1);
    else if (BLOCKS.has(tag)) flush();
  };
  let at = 0;
  while (at < markup.length) {
    const lt = markup.indexOf("<", at);
    const text = markup.slice(at, lt < 0 ? undefined : lt);
    if (text && !skip) buffer.push(decodeEntities(text));
    if (lt < 0) break;
    if (/[!?]/.test(markup[lt + 1] ?? "")) {
      const [ending, length] = markup.startsWith("<!--", lt) ? ["-->", 3] : markup.startsWith("<![CDATA[", lt) ? ["]]>", 3] : [">", 1];
      const end = markup.indexOf(ending as string, lt);
      at = end < 0 ? markup.length : end + (length as number);
      continue;
    }
    if (!/[a-z/]/i.test(markup[lt + 1] ?? "")) {
      if (!skip) buffer.push("<");
      at = lt + 1;
      continue;
    }
    const end = tagEnd(markup, lt);
    if (end < 0) break;
    const [, closing, name] = /^<(\/?)\s*([^\s/>]*)/.exec(markup.slice(lt, Math.min(end, lt + 80)))!;
    const tag = name.toLowerCase();
    at = end + 1;
    if (closing) close(tag);
    else {
      open(tag);
      if (markup[end - 1] === "/") close(tag);
      else if (tag === "script" || tag === "style") {
        const last = markup.toLowerCase().indexOf(`</${tag}`, at); // what's inside isn't markup
        at = last < 0 ? markup.length : last;
      }
    }
  }
  flush();
  return out;
}

// ------------------------------------------------------------------------------------------------ podcast feeds

export interface Episode {
  guid: string;
  title: string;
  published: string | null;
  audio_url: string;
  audio_type: string;
  audio_bytes: number | null;
  duration_sec: number | null;
  image: string | null;
  number: number | null;
  description: string;
  link: string | null;
  /** the publisher's own transcripts (Podcasting 2.0 <podcast:transcript>): address and type */
  transcripts: [string, string][];
}

export interface Podcast {
  title: string;
  author: string | null;
  image: string | null;
  language: string | null;
  description: string;
  link: string | null;
  episodes: Episode[];
}

/** itunes:duration: "3725", "62:05" or "1:02:05". */
export function parseDuration(value: string | null): number | null {
  if (!value) return null;
  let seconds = 0;
  for (const part of value.trim().split(":")) {
    const n = Number(part);
    if (part.trim() === "" || !Number.isFinite(n)) return null;
    seconds = seconds * 60 + n;
  }
  return Math.trunc(seconds) || null;
}

const cdata = (s: string) => s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1");
/** The first child element with this local name (any prefix): [attributes, inner text]. */
function child(block: string, name: string): [string, string] | null {
  const m = new RegExp(`<(?:[\\w.-]+:)?${name}\\b([^>]*?)(?:/>|>([\\s\\S]*?)</(?:[\\w.-]+:)?${name}\\s*>)`, "i").exec(block);
  return m ? [m[1] ?? "", m[2] ?? ""] : null;
}
/** An element's text as an XML reader gives it: entities decoded, CDATA as it is. */
const plain = (block: string, name: string) => {
  const found = child(block, name);
  if (!found) return "";
  const inner = found[1].trim();
  return (/^<!\[CDATA\[/.test(inner) ? cdata(inner) : decodeEntities(inner)).trim();
};
const textOf = (block: string, name: string) => plain(block, name).split(/\s+/).filter(Boolean).join(" ");
const attr = (attrs: string, name: string) => decodeEntities(new RegExp(`\\b${name}=["']([^"']*)["']`, "i").exec(attrs)?.[1] ?? "");

function imageOf(block: string): string | null {
  const found = child(block, "image");
  if (!found) return null;
  const href = attr(found[0], "href");
  if (href) return href;
  const url = child(found[1], "url");
  return url && url[1].trim() ? decodeEntities(cdata(url[1]).trim()) : null;
}

/** A podcast's RSS feed: the show and its episodes (only those with an audio file). */
export function parsePodcast(xml: string): Podcast {
  const channel = /<channel\b[^>]*>([\s\S]*)<\/channel>/i.exec(xml)?.[1];
  if (!channel) throw new DocumentError("this isn't a podcast feed (no <channel>)");
  const items = [...channel.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)].map((m) => m[1]);
  const head = channel.replace(/<item\b[^>]*>[\s\S]*?<\/item>/gi, "");
  const showImage = imageOf(head);
  const episodes: Episode[] = [];
  for (const item of items) {
    const enclosure = child(item, "enclosure");
    const url = enclosure ? attr(enclosure[0], "url") : "";
    if (!url.startsWith("http")) continue;
    const guid = plain(item, "guid") || url;
    const size = Number(enclosure ? attr(enclosure[0], "length") : "") || null;
    const number = plain(item, "episode");
    const description = cleanTitle(plain(item, "summary") || plain(item, "description"));
    episodes.push({
      guid: guid.slice(0, 500),
      title: cleanTitle(plain(item, "title")) || "Episode",
      published: plain(item, "pubDate") || null,
      audio_url: url,
      audio_type: (attr(enclosure![0], "type") || "audio/mpeg").toLowerCase(),
      audio_bytes: size,
      duration_sec: parseDuration(plain(item, "duration")),
      image: imageOf(item) ?? showImage,
      number: /^\d+(\.\d+)?$/.test(number) ? Number(number) : null,
      description: description.slice(0, 2000),
      link: plain(item, "link") || null,
      transcripts: [...item.matchAll(/<(?:[\w.-]+:)?transcript\b([^>]*?)\/?>/gi)]
        .map((m): [string, string] => [attr(m[1], "url"), attr(m[1], "type").toLowerCase()])
        .filter(([address]) => /^https?:\/\//.test(address)),
    });
  }
  return {
    title: cleanTitle(plain(head, "title")) || "Podcast",
    author: textOf(head, "author") || null,
    image: showImage,
    language: plain(head, "language") || null,
    description: cleanTitle(plain(head, "summary") || plain(head, "description")).slice(0, 2000),
    link: plain(head, "link") || null,
    episodes,
  };
}

export interface FeedEntry {
  title: string;
  url: string;
  published?: string;
  site?: string | null; // when a search found it: the site it's on, and which search
  via?: string;
}

/** The articles of an RSS or Atom feed (ingest/feeds.py parse_feed). */
export function parseFeed(xml: string): FeedEntry[] {
  const blocks = [...xml.matchAll(/<(?:[\w.-]+:)?(item|entry)\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?\1\s*>/gi)].map((m) => m[2]);
  if (!blocks.length && !/<(?:[\w.-]+:)?(rss|feed|rdf)\b/i.test(xml)) throw new DocumentError("not a readable feed");
  const out: FeedEntry[] = [];
  for (const block of blocks) {
    let url = "";
    for (const m of block.matchAll(/<link\b([^>]*?)(?:\/>|>([\s\S]*?)<\/link\s*>)/gi)) {
      const href = attr(m[1], "href");
      const inner = (m[2] ?? "").trim();
      if (href && (attr(m[1], "rel") || "alternate") === "alternate") url = href;
      else if (inner) url = (/^<!\[CDATA\[/.test(inner) ? cdata(inner) : decodeEntities(inner)).trim();
    }
    const title = cleanTitle(plain(block, "title"));
    const published = plain(block, "pubDate") || plain(block, "published") || plain(block, "updated") || plain(block, "dc:date");
    if (title && url.startsWith("http")) out.push({ title, url, ...(published ? { published } : {}) });
  }
  return out;
}

const ARTICLE = /\/[^/]*(?:[^/-]+-){2,}[^/]+\/?$|\d{5,}/; // an article's address: several-words-with-hyphens, or a number
const NOT_ARTICLE = /\.(?:jpe?g|png|gif|svg|webp|pdf|mp3|mp4|xml|rss|zip|css|js)$|\/(?:tag|tags|author|autor|category|kategorie|login|search)\//i;
const WIDE = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/; // scripts that say more with fewer characters
export const isPage = (body: string) => /<html\b|<!doctype html/i.test(body.slice(0, 3000));

const lastOf = (path: string) => path.replace(/\/+$/, "").split("/").pop()!.replaceAll("_", " ");

/** The articles a site's page links to, for the many sites without a feed (ingest/feeds.py page_entries). */
export function pageEntries(page: string, base: string, links?: string): FeedEntry[] {
  const hostOf = (url: URL) => url.hostname.toLowerCase().replace(/^www\./, "");
  const from = new URL(base);
  const out = new Map<string, FeedEntry>();
  for (const [, attributes, inside] of page.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)) {
    const href = /(?:^|\s)href\s*=\s*["']([^"'#]+)/i.exec(attributes)?.[1].trim();
    let url: URL;
    try {
      url = new URL(decodeEntities(href ?? ""), from);
    } catch {
      continue;
    }
    if (!href || !/^https?:$/.test(url.protocol) || hostOf(url) !== hostOf(from) || url.href.replace(/\/+$/, "") === from.href.replace(/\/+$/, "")) continue;
    let path = url.pathname;
    try {
      path = decodeURIComponent(path);
    } catch { /* as it is */ }
    const named = /(?:^|\s)title\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attributes);
    let title = cleanTitle(decodeEntities(named?.[1] ?? named?.[2] ?? "")) || cleanTitle(decodeEntities(inside));
    if (links) {
      if (!new RegExp(`^(?:${links})$`).test(path) || url.search) continue;
      title ||= lastOf(path);
    } else if (!ARTICLE.test(path) || NOT_ARTICLE.test(path) || title.length < (WIDE.test(title) ? 8 : 20)) continue;
    let shown = url.href;
    try {
      shown = decodeURIComponent(shown);
    } catch { /* as it is */ }
    const before = out.get(url.href)?.title;
    // (a picture often links first, without a title)
    if (before === undefined || (title && (before === "" || before === lastOf(shown)))) out.set(url.href, { title: title.slice(0, 300), url: url.href });
  }
  return [...out.values()];
}

/** What a source has: a feed's entries, or the articles a page links to. */
export function readSource(body: string, url: string, links?: string): FeedEntry[] {
  if (!links && !isPage(body)) return parseFeed(body);
  const found = pageEntries(body, url, links);
  if (!found.length) throw new DocumentError("no articles found on the page");
  return found;
}

/** A web page or feed, fetched by the app (natively in the Android app, so any site can be read). */
export async function fetchText(url: string, timeoutMs = 20_000, headers: Record<string, string> = {}): Promise<string> {
  let answer: { status: number; text: string };
  try {
    answer = await fetchWithin(url, timeoutMs, {
      headers: { Accept: "text/html,application/xhtml+xml,application/rss+xml,application/xml;q=0.9,*/*;q=0.8", ...headers },
    });
  } catch {
    throw new DocumentError("could not download that page. Check your internet connection", true);
  }
  if (answer.status < 200 || answer.status > 299) throw new DocumentError(`the site answered ${answer.status}`);
  return answer.text;
}

/** A request and its whole answer within `timeoutMs`, also when the platform ignores the abort signal (the Android
 * app's native HTTP does). */
export async function fetchWithin(url: string, timeoutMs: number, init: RequestInit = {}): Promise<{ status: number; text: string }> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error("timed out"));
    }, timeoutMs);
  });
  const ask = async () => {
    const response = await fetch(url, { ...init, signal: controller.signal });
    return { status: response.status, text: await response.text() };
  };
  try {
    return await Promise.race([ask(), late]);
  } finally {
    clearTimeout(timer);
  }
}
