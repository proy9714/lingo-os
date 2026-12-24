// YouTube from the phone itself: a video's title, channel and length, and its subtitles, asked of YouTube directly as
// its own apps do. No computer and no yt-dlp. Ports of backend/app/ingest/youtube.py (which subtitles to take) and
// subtitles.py (its json3 format into lines). Only in the Android app: a web page may not ask YouTube this.
import { decodeEntities, fetchWithin } from "./documents.ts";

/** What went wrong: no connection, YouTube asking for a pause (too many requests), or this one video or answer. */
export type YouTubeProblem = "offline" | "refused" | "other";

export class YouTubeError extends Error {
  readonly problem: YouTubeProblem;
  constructor(message: string, problem: YouTubeProblem = "other") {
    super(message);
    this.problem = problem;
  }
}

// "Sign in to confirm you're not a bot": every video, for a while (an age check is about one video only)
const REFUSAL = /not a bot|unusual traffic|too many requests/i;

export interface Cue {
  start_ms: number;
  end_ms: number;
  text: string;
}

export interface Track {
  url: string;
  lang: string;
  auto: boolean;
}

export interface Video {
  id: string;
  title: string;
  channel: string | null;
  duration: number | null;
  tracks: Track[];
  channel_url?: string | null;
}

const VIDEO_ID = /(?:v=|youtu\.be\/|shorts\/|embed\/|live\/|^)([A-Za-z0-9_-]{11})(?:[?&#/]|$)/;
export const parseVideoId = (value: string): string | null => VIDEO_ID.exec(value.trim())?.[1] ?? null;

// YouTube's website client no longer answers without a token its page makes; its apps' clients do.
const CLIENTS = [
  { clientName: "ANDROID", clientVersion: "20.10.38" },
  { clientName: "IOS", clientVersion: "20.10.4" },
];
const PLAYER = "https://www.youtube.com/youtubei/v1/player?prettyPrint=false";

interface PlayerAnswer {
  playabilityStatus?: { status?: string; reason?: string };
  videoDetails?: { title?: string; author?: string; lengthSeconds?: string; channelId?: string };
  captions?: { playerCaptionsTracklistRenderer?: { captionTracks?: { baseUrl?: string; languageCode?: string; kind?: string }[] } };
}

export async function fetchVideo(id: string): Promise<Video> {
  let reason = "";
  let problem: YouTubeProblem = "offline";
  for (const client of CLIENTS) {
    let answer: PlayerAnswer;
    try {
      const { status, text } = await fetchWithin(PLAYER, 20_000, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ context: { client: { ...client, hl: "en" } }, videoId: id }),
      });
      if (status !== 200) {
        reason ||= `it answered ${status}`;
        problem = status === 429 ? "refused" : "other";
        continue;
      }
      answer = JSON.parse(text) as PlayerAnswer;
    } catch {
      reason ||= "couldn't reach it. Check your internet connection";
      continue;
    }
    if (!answer.videoDetails?.title || answer.playabilityStatus?.status !== "OK") {
      reason = answer.playabilityStatus?.reason || "this video isn't available";
      problem = REFUSAL.test(reason) ? "refused" : "other";
      continue;
    }
    const details = answer.videoDetails;
    return {
      id,
      title: details.title!,
      channel: details.author || null,
      channel_url: details.channelId ? channelUrl(details.channelId) : null,
      duration: Number(details.lengthSeconds) || null,
      tracks: (answer.captions?.playerCaptionsTracklistRenderer?.captionTracks ?? []).flatMap((t) =>
        t.baseUrl && t.languageCode ? [{ url: t.baseUrl, lang: t.languageCode, auto: t.kind === "asr" }] : [],
      ),
    };
  }
  throw new YouTubeError(`YouTube: ${reason}`, problem);
}

// ------------------------------------------------------------------------------------------------ searching

export interface Listing {
  id: string;
  title: string;
  channel: string | null;
  channel_url: string | null;
  duration: number | null;
}

const channelUrl = (id: string) => `https://www.youtube.com/channel/${id}`;
const API = "https://www.youtube.com/youtubei/v1/";
// the mobile website's client: the same results as the others in a fifth of the data or less, 20 to a page. The desktop
// one's pages hold 100, so a long playlist is a few requests instead of dozens.
const MOBILE = { clientName: "MWEB", clientVersion: "2.20251201.01.00" };
const DESKTOP = { clientName: "WEB", clientVersion: "2.20251201.01.00" };
const VIDEOS_THIS_WEEK = "EgQIAxAB"; // its "Upload date: this week" filter
const [VIDEOS_ONLY, CHANNELS_ONLY, PLAYLISTS_ONLY] = ["EgIQAQ==", "EgIQAg==", "EgIQAw=="];
const CHANGED = "YouTube: its answer couldn't be read. It may have changed how it lists videos: an app update should fix that";

/** One question to YouTube's own API, in the language's region. */
async function askYouTube(what: string, locale: string, body: Json, client = MOBILE, missing: string | null = null): Promise<unknown> {
  const [hl, gl] = locale.split("-");
  let answer: { status: number; text: string };
  try {
    answer = await fetchWithin(`${API}${what}?prettyPrint=false`, 20_000, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      // there is no YouTube in mainland China: asked for that region, it refuses
      body: JSON.stringify({ context: { client: { ...client, hl: gl === "CN" ? locale : hl, ...(gl && gl !== "CN" ? { gl } : {}) } }, ...body }),
    });
  } catch {
    throw new YouTubeError("YouTube: couldn't reach it. Check your internet connection", "offline");
  }
  if (missing && (answer.status === 400 || answer.status === 404)) throw new YouTubeError(`YouTube: ${missing}`);
  if (answer.status !== 200) throw new YouTubeError(`YouTube: it answered ${answer.status}`, answer.status === 429 ? "refused" : "other");
  try {
    return JSON.parse(answer.text);
  } catch {
    throw new YouTubeError("YouTube: its answer couldn't be read");
  }
}

type Json = { [key: string]: unknown };

/** Every value kept under one of `keys`, wherever it is, in order: YouTube moves its lists around, the entries stay the
 * same. */
function collect(value: unknown, keys: string | string[], out: Json[] = []): Json[] {
  if (value && typeof value === "object") {
    for (const [k, inner] of Object.entries(value)) {
      if ((k === keys || (Array.isArray(keys) && keys.includes(k))) && inner && typeof inner === "object") out.push(inner as Json);
      else collect(inner, keys, out);
    }
  }
  return out;
}

const textIn = (value: unknown): string => {
  const v = value as { simpleText?: string; content?: string; runs?: { text?: string }[] } | undefined;
  return v?.simpleText ?? v?.content ?? (v?.runs ?? []).map((r) => r.text ?? "").join("");
};

/** The token for the page after this one: the command holding it can sit inside another of the same name. */
function nextToken(data: unknown): string | null {
  for (const command of collect(data, "continuationCommand")) {
    if (typeof command.token === "string") return command.token;
    const inner = nextToken(Object.values(command));
    if (inner) return inner;
  }
  return null;
}

const idIn = (value: unknown): string | null => {
  const id = collect(value, "browseEndpoint").map((e) => e.browseId).find((b) => typeof b === "string" && /^UC[\w-]{22}$/.test(b));
  return (id as string | undefined) ?? null;
};
/** The video whose picture this is. */
const pictured = (value: unknown): string | null => /\/vi\/([\w-]{11})\//.exec(JSON.stringify(value ?? ""))?.[1] ?? null;
/** "1,024 videos" or "1.024 Videos" as a number. */
const countIn = (text: string): number | null => (/\d/.test(text) ? Number(/\d[\d.,\s]*/.exec(text)![0].replace(/\D/g, "")) : null);

/** "43:17" or "1:02:05" in seconds. */
function seconds(value: string): number | null {
  if (!/^\d+(:\d{2}){1,2}$/.test(value.trim())) return null;
  return value.trim().split(":").reduce((sum, part) => sum * 60 + Number(part), 0);
}

/** A page of YouTube's own search, as its mobile site asks for it (no key), in the language's region; `next` asks for
 * the page after. Live streams are left out: they have no length and no finished subtitles. */
export async function searchVideos(query: string, locale: string, next: string | null = null, thisWeek = false): Promise<{ videos: Listing[]; next: string | null }> {
  const data = await askYouTube("search", locale, next ? { continuation: next } : { query, params: thisWeek ? VIDEOS_THIS_WEEK : VIDEOS_ONLY });
  const found = new Map<string, Listing>();
  for (const v of [...collect(data, "videoWithContextRenderer"), ...collect(data, "videoRenderer")]) {
    const id = String(v.videoId ?? "");
    const title = textIn(v.headline ?? v.title);
    const duration = seconds(textIn(v.lengthText));
    if (!/^[A-Za-z0-9_-]{11}$/.test(id) || !title || duration === null || found.has(id)) continue;
    const byline = v.shortBylineText ?? v.ownerText;
    const channelId = collect(byline, "browseEndpoint")[0]?.browseId;
    found.set(id, {
      id, title, duration, channel: textIn(byline) || null,
      channel_url: typeof channelId === "string" ? `https://www.youtube.com/channel/${channelId}` : null,
    });
  }
  return { videos: [...found.values()], next: nextToken(data) };
}

// ------------------------------------------------------------------------------------------------ playlists and channels

/** What can be opened as a playlist (ingest/youtube.py PLAYLIST_ID); mixes (RD…) are made up for you and can't. */
export const PLAYLIST_ID = /^(?:PL|OLAK5uy_|UU|UL|FL|EL|OL)[A-Za-z0-9_-]{10,64}$/;

/** The playlist in a link, or an id by itself. */
export function parsePlaylistId(value: string): string | null {
  const id = /[?&]list=([A-Za-z0-9_-]+)/.exec(value.trim())?.[1] ?? value.trim();
  return PLAYLIST_ID.test(id) ? id : null;
}

/** A channel's videos, newest first, are a playlist YouTube keeps itself: UULF… without its Shorts, UU… with them. */
export const channelPlaylist = (channelId: string, shorts = false) => `${shorts ? "UU" : "UULF"}${channelId.slice(2)}`;
export const isChannelList = (playlistId: string) => /^UU(LF)?[\w-]{22}$/.test(playlistId);

const CHANNEL_LINK = /^(?:https?:\/\/)?(?:www\.|m\.)?youtube\.com\/(channel\/UC[\w-]{22}|@[^/?#\s]+|(?:c|user)\/[^/?#\s]+)|^(@[\p{L}\p{N}._-]{2,60})$/iu;
/** The channel's part of a link to it ("@name", "channel/UC…"), or of a bare @name. */
export function parseChannel(value: string): string | null {
  const m = CHANNEL_LINK.exec(value.trim());
  return m?.[1] ?? m?.[2] ?? null;
}

/** The id (UC…) behind a channel's link: a request to YouTube, unless the link says it. */
export async function resolveChannel(link: string, locale = "en"): Promise<string> {
  const channel = parseChannel(link);
  if (!channel) throw new YouTubeError("That doesn't look like a link to a YouTube channel.");
  const said = /UC[\w-]{22}$/.exec(channel)?.[0];
  if (said) return said;
  const missing = "there's no such channel";
  let path = channel;
  try {
    path = decodeURIComponent(channel);
  } catch {
    // a stray % in it: as it is
  }
  const data = await askYouTube("navigation/resolve_url", locale, { url: `https://www.youtube.com/${encodeURI(path)}` }, MOBILE, missing);
  const id = idIn(data);
  if (!id) throw new YouTubeError(`YouTube: ${missing}`);
  return id;
}

export interface PlaylistHead {
  id: string;
  title: string;
  channel: string | null;
  channel_url: string | null;
  thumbnail_video: string | null;
  count: number | null;
}
/** The videos with their places in the playlist; `places` counts the private and deleted ones too, which aren't listed. */
export interface PlaylistVideos {
  videos: [number, Listing][];
  places: number;
  next: string | null;
}

const ENTRIES = ["lockupViewModel", "playlistVideoRenderer", "videoWithContextRenderer", "compactVideoRenderer"];

function listed(data: unknown, from: number): PlaylistVideos {
  const videos: [number, Listing][] = [];
  let place = from;
  for (const v of collect(data, ENTRIES)) {
    if (typeof v.contentType === "string" && !v.contentType.endsWith("_VIDEO")) continue;
    place += 1; // private and deleted videos keep their places
    const id = String(v.contentId ?? v.videoId ?? "");
    const about = collect(v.metadata, "lockupMetadataViewModel")[0] ?? v;
    const title = textIn(about.title ?? v.headline);
    const badges = [textIn(v.lengthText), ...collect(v.contentImage, "thumbnailBadgeViewModel").map((b) => String(b.text ?? ""))];
    const duration = badges.map(seconds).find((n) => n !== null) ?? null;
    if (!/^[\w-]{11}$/.test(id) || !title || duration === null) continue;
    const byline = v.shortBylineText ?? collect(about.metadata, "metadataParts")[0];
    const channelId = idIn(byline) ?? idIn(about);
    videos.push([place, {
      id, title, duration, channel: textIn(byline) || textIn((Object.values(byline ?? {})[0] as Json | undefined)?.text) || null,
      channel_url: channelId ? channelUrl(channelId) : null,
    }]);
  }
  return { videos, places: place, next: nextToken(data) };
}

const NO_PLAYLIST = "this playlist isn't available. It may be private or deleted";

/** A playlist's title, channel and size, and its first videos (a hundred; `small`: twenty, for less data). */
export async function openPlaylist(id: string, locale: string, small = false): Promise<{ head: PlaylistHead } & PlaylistVideos> {
  // the params ask for the private and deleted ones as well, so every video keeps its place
  const data = await askYouTube("browse", locale, { browseId: `VL${id}`, params: "wgYCCAA=" }, small ? MOBILE : DESKTOP, NO_PLAYLIST);
  const { contents, header, sidebar, metadata, microformat } = data as Json;
  const page = listed(contents, 0);
  const about = collect(sidebar, "playlistSidebarPrimaryInfoRenderer")[0];
  const old = collect(header, "playlistHeaderRenderer")[0];
  const name = String(collect({ metadata }, "playlistMetadataRenderer")[0]?.title ?? "") || textIn(old?.title) ||
    String(collect({ header }, "pageHeaderRenderer")[0]?.pageTitle ?? "") || String(collect({ microformat }, "microformatDataRenderer")[0]?.title ?? "");
  if (!name && !page.places) {
    throw new YouTubeError(collect((data as Json).alerts, "alertRenderer").some((a) => a.type === "ERROR") ? `YouTube: ${NO_PLAYLIST}` : CHANGED);
  }
  const owner = collect(sidebar, "videoOwnerRenderer")[0]?.title ?? old?.ownerText;
  const first = page.videos[0]?.[1];
  // the list YouTube keeps of a channel's videos is called just "Videos", in one language or another
  const own = isChannelList(id);
  const channel = textIn(owner) || (own ? first?.channel ?? null : null);
  const channelId = own ? `UC${id.slice(-22)}` : idIn(owner);
  const stats = Array.isArray(about?.stats) ? about.stats : [old?.numVideosText];
  return {
    head: {
      id, title: (own && channel) || name || id, channel, channel_url: channelId ? channelUrl(channelId) : null,
      thumbnail_video: pictured(about?.thumbnailRenderer) ?? first?.id ?? null, count: countIn(textIn(stats[0])),
    },
    ...page,
  };
}

/** The videos after those listed so far (`places` of them). */
export async function morePlaylist(next: string, places: number, locale: string, small = false): Promise<PlaylistVideos> {
  return listed(await askYouTube("browse", locale, { continuation: next }, small ? MOBILE : DESKTOP), places);
}

/** YouTube's search with its "Playlists" filter. */
export async function searchPlaylists(query: string, locale: string, next: string | null = null): Promise<{ playlists: PlaylistHead[]; next: string | null }> {
  const data = await askYouTube("search", locale, next ? { continuation: next } : { query, params: PLAYLISTS_ONLY });
  const found = new Map<string, PlaylistHead>();
  for (const p of collect(data, ["compactPlaylistRenderer", "playlistRenderer", "lockupViewModel"])) {
    const id = String(p.playlistId ?? p.contentId ?? "");
    const about = collect(p.metadata, "lockupMetadataViewModel")[0];
    const title = textIn(about?.title ?? p.title);
    if (!PLAYLIST_ID.test(id) || !title || found.has(id)) continue;
    const rows = collect(about?.metadata, "metadataParts")[0];
    const byline = p.shortBylineText ?? p.longBylineText ?? rows;
    const channelId = idIn(byline);
    const count = textIn(p.videoCountText) || String(p.videoCount ?? "") ||
      collect(p.contentImage, "thumbnailBadgeViewModel").map((b) => String(b.text ?? "")).find((t) => /\d/.test(t)) || "";
    found.set(id, {
      // "Name · Playlist": the name is a run by itself
      id, title, channel: (byline as { runs?: { text?: string }[] } | undefined)?.runs?.[0]?.text || textIn((Object.values(rows ?? {})[0] as Json | undefined)?.text) || null,
      channel_url: channelId ? channelUrl(channelId) : null, thumbnail_video: pictured(p.thumbnail ?? p.contentImage ?? p.thumbnails), count: countIn(count),
    });
  }
  return { playlists: [...found.values()], next: nextToken(data) };
}

/** YouTube's search with its "Channels" filter: names and ids, the best match first. */
export async function searchChannels(query: string, locale: string): Promise<{ id: string; name: string }[]> {
  const data = await askYouTube("search", locale, { query, params: CHANNELS_ONLY });
  const found = new Map<string, string>();
  for (const c of collect(data, ["compactChannelRenderer", "channelRenderer"])) {
    const name = textIn(c.displayName ?? c.title);
    if (/^UC[\w-]{22}$/.test(String(c.channelId)) && name && !found.has(String(c.channelId))) found.set(String(c.channelId), name);
  }
  return [...found].map(([id, name]) => ({ id, name }));
}

/** Uploaded subtitles first (the language itself, then a variety: de-DE), then automatic ones of the spoken language. */
export function chooseTrack(tracks: Track[], lang: string): Track | null {
  const matching = tracks
    .filter((t) => t.lang === lang || t.lang.startsWith(`${lang}-`))
    .sort((a, b) => Number(a.auto) - Number(b.auto) || Number(a.lang !== lang) - Number(b.lang !== lang) || (a.lang < b.lang ? -1 : 1));
  return matching[0] ?? null;
}

export async function fetchCues(track: Track): Promise<Cue[]> {
  const url = new URL(track.url);
  url.searchParams.set("fmt", "json3");
  try {
    const { status, text } = await fetchWithin(url.toString(), 20_000);
    if (status !== 200) throw new YouTubeError(`YouTube: the subtitles didn't come (it answered ${status})`, status === 429 ? "refused" : "other");
    return text.trim() ? parseJson3(text) : [];
  } catch (error) {
    if (error instanceof YouTubeError) throw error;
    throw new YouTubeError("YouTube: the subtitles couldn't be downloaded. Check your internet connection", "offline");
  }
}

// ------------------------------------------------------------------------------------------------ json3 (subtitles.py)

const SENTENCE_END = /[.?!…。！？]['"»”)]?$/;
const NOISE = /^\s*[[(][^\])]{1,40}[\])]\s*$/; // [Musik], (Applaus)
const MAX_WORDS = 22;
const PAUSE_MS = 1200;

const clean = (text: string) => decodeEntities(text.replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();

interface Json3Event {
  tStartMs?: number;
  dDurationMs?: number;
  segs?: { utf8?: string; tOffsetMs?: number; isSpeakerChange?: unknown }[];
}

export function parseJson3(raw: string): Cue[] {
  const data = (typeof raw === "string" ? JSON.parse(raw) : raw) as { events?: Json3Event[] };
  const events = (data.events ?? []).filter((e) => e.segs?.length);
  if (!events.some((e) => e.segs!.some((s) => s.tOffsetMs !== undefined))) {
    return events.flatMap((e) => {
      const text = clean(e.segs!.map((s) => s.utf8 ?? "").join(""));
      const start = Math.trunc(e.tStartMs ?? 0);
      return text && !NOISE.test(text) ? [{ start_ms: start, end_ms: start + Math.trunc(e.dDurationMs ?? 2000), text }] : [];
    });
  }
  const words: (Cue & { speaker: boolean })[] = [];
  for (const event of events) {
    const base = Math.trunc(event.tStartMs ?? 0);
    const segs = event.segs!.filter((s) => s.utf8?.trim());
    segs.forEach((seg, i) => {
      const start = base + (seg.tOffsetMs ?? 0);
      const next = i + 1 < segs.length ? base + (segs[i + 1].tOffsetMs ?? 0) : base + Math.trunc(event.dDurationMs ?? 0);
      words.push({ start_ms: start, end_ms: Math.max(next, start + 120), text: seg.utf8!.trim(), speaker: Boolean(seg.isSpeakerChange) });
    });
  }
  words.sort((a, b) => a.start_ms - b.start_ms);

  // automatic captions come word by word: a line ends with its sentence, at a change of speaker, after a pause, or
  // once it gets too long
  const cues: Cue[] = [];
  let current: Cue[] = [];
  const flush = () => {
    if (!current.length) return;
    const text = clean(current.map((w) => w.text).join(" "));
    if (text && !NOISE.test(text)) cues.push({ start_ms: current[0].start_ms, end_ms: current[current.length - 1].end_ms, text });
    current = [];
  };
  for (const word of words) {
    const last = current[current.length - 1];
    if (last && (word.speaker || word.start_ms - last.end_ms > PAUSE_MS || current.length >= MAX_WORDS)) flush();
    current.push(word);
    if (SENTENCE_END.test(word.text)) flush();
  }
  flush();
  return cues;
}
