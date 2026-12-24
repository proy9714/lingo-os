// Podcast episodes kept on the phone for offline (docs/PEERS.md), with no computer: downloaded from the publisher into a
// file, on Wi-Fi unless you allow mobile data, within a limit you choose. When the room runs out the episodes you
// finished go first, the oldest of them first; one you haven't finished is never removed by itself.
//
// A download that waits (for Wi-Fi, or because the connection broke) is remembered, and goes on where it stopped when
// it can, also after the app was closed.
import { api } from "../api/client";
import { useAudio } from "../state/audio";
import { cancelFile, downloadFile, keepsFiles, listFiles, removeFile } from "./episode-files";
import { episodeFile, explain, makeRoom, strays, type KeptEpisode } from "./episode-rules";
import { hasInternet, onMobileData } from "./network";
import { allMedia, allPacks, deletePack, savePack, type Pack } from "./packs";
import { withTimeout } from "./remote";

const [LIMIT, MOBILE, WAITING] = ["lingo.episodes.limit_mb", "lingo.episodes.mobile_data", "lingo.episodes.waiting"];
export const LIMITS_MB = [512, 1024, 2048, 5120, 10240];
const DEFAULT_LIMIT_MB = 2048;
const MB = 1024 * 1024;
const LARGEST = 600 * MB; // five hours of good sound; more isn't an episode
const GUESS = 60 * MB; // when the feed doesn't say how large it is

const read = (key: string): string | null => {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
};
const write = (key: string, value: string) => {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // storage unavailable: the setting lasts until the app closes
  }
};

export const episodeLimitMb = (): number => {
  const kept = Number(read(LIMIT));
  return LIMITS_MB.includes(kept) ? kept : DEFAULT_LIMIT_MB;
};
export const mobileDataAllowed = () => read(MOBILE) === "1";
export const allowMobileData = (allowed: boolean) => write(MOBILE, allowed ? "1" : "0");

export interface Waiting {
  id: number;
  title: string;
  type: string;
  file?: string;
}

export function waitingEpisodes(): Waiting[] {
  try {
    const list = JSON.parse(read(WAITING) ?? "[]") as Waiting[];
    return Array.isArray(list) ? list.filter((w) => Number.isInteger(w?.id)) : [];
  } catch {
    return [];
  }
}
const setWaiting = (id: number, entry: Waiting | null) =>
  write(WAITING, JSON.stringify([...waitingEpisodes().filter((w) => w.id !== id), ...(entry ? [entry] : [])]));

/** Stopped, with what to say; `waits`: it goes on by itself. */
export class EpisodeStopped extends Error {
  readonly waits: boolean;
  constructor(code: string | undefined) {
    const { text, waits } = explain(code);
    super(text);
    this.waits = waits;
  }
}

const reserved = new Map<number, number>(); // room promised to the downloads under way
const running = new Map<number, string | null>(); // item -> its file, once known
const cancelled = new Set<number>();

/** The episodes kept here, with when you finished them. */
async function kept(): Promise<KeptEpisode[]> {
  const [packs, media, { files }] = await Promise.all([allPacks(), allMedia(), listFiles()]);
  const sizes = new Map(files.filter((f) => !f.partial).map((f) => [f.name, f.bytes]));
  const older = new Map(media.map((m) => [m.id, m.bytes])); // saved by an earlier version, inside the page's storage
  return Promise.all(
    packs.filter((p) => p.item.type === "podcast_episode").map(async (pack) => {
      const item = await api.contentPeek(pack.item.id).catch(() => null);
      const over = item && (item.status === "finished" || (item.progress ?? 0) >= 0.95);
      return {
        id: pack.item.id, bytes: (pack.file && sizes.get(pack.file)) || older.get(pack.item.id) || 0,
        finished: over ? item.last_watched_at ?? item.last_opened_at ?? pack.saved_at ?? "" : null,
      };
    }),
  );
}

/** Make room for `needed` bytes: how many there are then. */
async function room(needed: number): Promise<number> {
  const playing = useAudio.getState().item?.id;
  const promised = [...reserved.values()].reduce((a, b) => a + b, 0);
  const plan = makeRoom(await kept(), episodeLimitMb() * MB - promised, needed, new Set(playing === undefined ? [] : [playing]));
  for (const id of plan.remove) await removeEpisode(id);
  return plan.room;
}

export async function setEpisodeLimit(mb: number): Promise<void> {
  write(LIMIT, String(mb));
  if (keepsFiles()) await room(0); // over the new limit: finished episodes go, as many as it takes (or as there are)
}

export async function removeEpisode(id: number): Promise<void> {
  const pack = (await allPacks()).find((p) => p.item.id === id);
  if (pack?.file) await removeFile(pack.file);
  await deletePack(id);
}

/** Stop a download, also one that waits, and forget its beginning. */
export async function cancelEpisode(id: number): Promise<void> {
  const file = running.get(id) ?? waitingEpisodes().find((w) => w.id === id)?.file;
  setWaiting(id, null);
  if (running.has(id)) {
    cancelled.add(id);
    if (file) await cancelFile(file);
  } else if (file) await removeFile(file).catch(() => undefined);
}

/** Keep an episode on this phone. Throws EpisodeStopped (a sentence, and whether it goes on by itself later); resolves
 * false when it was cancelled. */
export async function keepEpisode(target: Waiting, paired: boolean, onProgress: (share: number, label: string) => void): Promise<boolean> {
  if (running.has(target.id)) return false;
  running.set(target.id, null);
  cancelled.delete(target.id);
  try {
    setWaiting(target.id, target);
    const wifiOnly = !mobileDataAllowed();
    if (!hasInternet()) throw new EpisodeStopped("offline");
    if (wifiOnly && onMobileData()) throw new EpisodeStopped("wifi");
    const { item, url, bytes, mime } = await api.podcastEpisodePack(target.id);
    if (!/^https?:\/\//i.test(url)) throw new EpisodeStopped("http");
    if (cancelled.has(target.id)) return false;
    const file = episodeFile(url, mime);
    running.set(target.id, file);
    setWaiting(target.id, { ...target, file });
    const free = await room(Math.min(bytes ?? GUESS, LARGEST));
    if (free < (bytes ?? MB)) throw new EpisodeStopped("too_large");
    const most = Math.min(LARGEST, free);
    reserved.set(target.id, Math.min(bytes ?? GUESS, most));
    if (cancelled.has(target.id)) return false;
    try {
      await downloadFile({ name: file, url, maxBytes: most, wifiOnly }, (done, total) =>
        onProgress(total > 0 ? Math.min(0.99, done / total) : 0.5, "Downloading the recording"));
    } catch (error) {
      if (cancelled.has(target.id)) return false;
      throw new EpisodeStopped((error as { code?: string }).code);
    }
    if (cancelled.has(target.id)) {
      await removeFile(file).catch(() => undefined);
      return false;
    }
    // the words of its lines, when it has any; a paired computer may have transcribed it
    const lines = await withTimeout(api.transcript(target.id), paired ? 30_000 : 20_000).catch(() => undefined);
    const pack: Pack = {
      version: 2, kind: "media", pages: [], dictionary: {}, file,
      item: {
        id: item.id, language: item.language, type: item.type, title: item.title, creator: item.creator, coverage: item.coverage,
        page_count: null, word_count: item.word_count ?? null, duration_sec: item.duration_sec, source: item.source ?? undefined, external_id: item.external_id,
        image: typeof item.metadata?.image === "string" ? item.metadata.image : null,
      },
      transcript: lines?.cues.length ? lines : undefined,
      media: { available: true, via: "enclosure", bytes, mime, url },
    };
    await savePack(pack);
    setWaiting(target.id, null);
    return true;
  } catch (error) {
    if (!(error instanceof EpisodeStopped && error.waits)) setWaiting(target.id, null);
    throw error;
  } finally {
    if (cancelled.has(target.id)) setWaiting(target.id, null);
    reserved.delete(target.id);
    running.delete(target.id);
    cancelled.delete(target.id);
  }
}

/** Remove what belongs to nothing: the file of an episode no longer saved, the beginning of a download given up. */
export async function tidyEpisodes(): Promise<void> {
  if (!keepsFiles()) return;
  const { files } = await listFiles();
  if (!files.length) return;
  const wanted = new Set<string>();
  for (const pack of await allPacks()) if (pack.file) wanted.add(pack.file);
  for (const w of waitingEpisodes()) if (w.file) wanted.add(w.file);
  for (const file of running.values()) if (file) wanted.add(file);
  for (const name of strays(files, wanted)) await removeFile(name).catch(() => undefined);
}
