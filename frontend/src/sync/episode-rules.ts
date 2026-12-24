// Podcast episodes kept on the phone: the rules, apart from the phone itself (no imports, so tests can run them).

const KINDS: [RegExp, string][] = [
  [/mpeg|mp3/, "mp3"], [/x-m4a|m4a|mp4a/, "m4a"], [/aac/, "aac"], [/opus/, "opus"], [/ogg/, "ogg"], [/wav/, "wav"], [/flac/, "flac"], [/mp4/, "m4a"],
];
const ENDINGS = new Set(["mp3", "m4a", "aac", "ogg", "opus", "wav", "flac", "mp4"]);

/** The file an episode is kept in: always the same for the same address, and never made of anything the feed wrote. */
export function episodeFile(url: string, mime: string | null | undefined): string {
  let [a, b] = [0xdeadbeef, 0x41c6ce57]; // cyrb53: two addresses with one name are out of the question for a few hundred
  for (let i = 0; i < url.length; i++) {
    const c = url.charCodeAt(i);
    a = Math.imul(a ^ c, 2654435761);
    b = Math.imul(b ^ c, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  const hash = (4294967296 * (2097151 & b) + (a >>> 0)).toString(16).padStart(14, "0");
  const said = /\.([a-z0-9]{3,4})$/i.exec(url.split(/[?#]/)[0])?.[1].toLowerCase() ?? "";
  const kind = ENDINGS.has(said) ? said : KINDS.find(([type]) => type.test((mime ?? "").toLowerCase()))?.[1] ?? "mp3";
  return `ep-${hash}.${kind}`;
}

export interface KeptEpisode {
  id: number;
  bytes: number;
  /** when it was finished; null while it isn't, or when that can't be told: those are never removed by themselves */
  finished: string | null;
}

/** Room for `needed` more bytes under the limit: the finished episodes to remove first, the oldest first, and how much
 * room there is then. Nothing is removed when even that wouldn't be enough. */
export function makeRoom(kept: KeptEpisode[], limit: number, needed: number, spare: ReadonlySet<number> = new Set()): { remove: number[]; room: number } {
  let room = limit - kept.reduce((sum, e) => sum + e.bytes, 0);
  const before = room;
  const remove: number[] = [];
  const over = kept.filter((e) => e.finished !== null && !spare.has(e.id)).sort((a, b) => a.finished!.localeCompare(b.finished!));
  for (const episode of over) {
    if (room >= needed) break;
    remove.push(episode.id);
    room += episode.bytes;
  }
  return room >= needed || needed <= 0 ? { remove, room } : { remove: [], room: before };
}

/** Files that belong to nothing any more: no saved episode, and no download under way or waiting. */
export const strays = (files: { name: string }[], wanted: ReadonlySet<string>): string[] =>
  [...new Set(files.map((f) => f.name))].filter((name) => !wanted.has(name));

/** Why a download stopped, said plainly. `waits`: it goes on by itself later. */
export function explain(code: string | undefined): { text: string; waits: boolean } {
  switch (code) {
    case "wifi": return { text: "Waiting for Wi-Fi", waits: true };
    case "offline": return { text: "Waiting for a connection", waits: true };
    case "no_space": return { text: "Your phone is almost full. Free some space, then try again.", waits: false };
    case "too_large": return { text: "There isn't room for this episode. Remove some episodes, or raise the limit under Downloads.", waits: false };
    case "not_audio": return { text: "The publisher's site didn't send the recording. Try again later.", waits: false };
    default: return { text: "The publisher's site didn't answer. Try again later.", waits: false };
  }
}
