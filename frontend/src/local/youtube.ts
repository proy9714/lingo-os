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
  videoDetails?: { title?: string; author?: string; lengthSeconds?: string };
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

const SEARCH = "https://www.youtube.com/youtubei/v1/search?prettyPrint=false";
// the mobile website's client: the same results as the others in a fifth of the data or less
const SEARCH_CLIENT = { clientName: "MWEB", clientVersion: "2.20251201.01.00" };
const VIDEOS_ONLY = "EgIQAQ==";

type Json = { [key: string]: unknown };

/** Every value kept under `key`, wherever it is: YouTube moves its lists around, the entries stay the same. */
function collect(value: unknown, key: string, out: Json[] = []): Json[] {
  if (value && typeof value === "object") {
    for (const [k, inner] of Object.entries(value)) {
      if (k === key && inner && typeof inner === "object") out.push(inner as Json);
      else collect(inner, key, out);
    }
  }
  return out;
}

const textIn = (value: unknown): string => {
  const v = value as { simpleText?: string; runs?: { text?: string }[] } | undefined;
  return v?.simpleText ?? (v?.runs ?? []).map((r) => r.text ?? "").join("");
};

/** "43:17" or "1:02:05" in seconds. */
function seconds(value: string): number | null {
  if (!/^\d+(:\d{2}){1,2}$/.test(value.trim())) return null;
  return value.trim().split(":").reduce((sum, part) => sum * 60 + Number(part), 0);
}

/** A page of YouTube's own search, as its mobile site asks for it (no key), in the language's region; `next` asks for
 * the page after. Live streams are left out: they have no length and no finished subtitles. */
export async function searchVideos(query: string, locale: string, next: string | null = null): Promise<{ videos: Listing[]; next: string | null }> {
  const [hl, gl] = locale.split("-");
  let answer: { status: number; text: string };
  try {
    answer = await fetchWithin(SEARCH, 20_000, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        context: { client: { ...SEARCH_CLIENT, hl, ...(gl ? { gl } : {}) } },
        ...(next ? { continuation: next } : { query, params: VIDEOS_ONLY }),
      }),
    });
  } catch {
    throw new YouTubeError("YouTube: couldn't reach it. Check your internet connection", "offline");
  }
  if (answer.status !== 200) throw new YouTubeError(`YouTube: it answered ${answer.status}`, answer.status === 429 ? "refused" : "other");
  let data: unknown;
  try {
    data = JSON.parse(answer.text);
  } catch {
    throw new YouTubeError("YouTube: its answer couldn't be read");
  }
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
  const token = collect(data, "continuationCommand").map((c) => c.token).find((t) => typeof t === "string");
  return { videos: [...found.values()], next: (token as string | undefined) ?? null };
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
