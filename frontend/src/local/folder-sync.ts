// Sync through a shared folder on the phone (docs/SYNC.md, phase 6): the same folder layout and steps as the
// computer's (backend/app/sync/folder.py), over the app's Folder plugin (sync/folder.ts), so a phone and a computer
// that never meet stay in sync through any folder both see a copy of (Syncthing, Google Drive, a USB stick...).
//
// Inside it, `lingo-sync/<device>/` holds the sync files that device wrote; a device only ever writes into its own.
// A sync reads every other file it hasn't read yet and merges the entries in, then writes one new file with what the
// folder lacks. A computer also keeps `packs.lingosync` in its folder: the phone's offline packs (word ranks, the
// Level Lab pool, suggestions), read again whenever it changes.
import { BundleError, pack, storePacks, unpack, type Bundle } from "./bundle.ts";
import { device, missing, receive, versions, type Entry } from "./changelog.ts";
import type { LocalDb } from "./db.ts";
import { putSetting, setting } from "./router.ts";
import type { Folder } from "../sync/folder.ts";

export const ROOT = "lingo-sync";
export const SUFFIX = ".lingosync";
export const PACKS = `packs${SUFFIX}`;
export const STATE = "sync.folder.state"; // {folder, read: {path: versions it carries}, packs: {device dir: size and time}}
export const PLACE = "sync.folder.place"; // {folder: Android's address for it, name}: the folder you chose
export const PASSPHRASE = "sync.folder.passphrase";
export const LAST = "sync.folder.last";

export interface FolderState {
  folder: string;
  read: Record<string, Record<string, string>>;
  packs?: Record<string, string>;
}

export interface FolderSyncResult {
  read_files: number;
  waiting: string[];
  received: number;
  applied: number;
  duplicates: number;
  errors: unknown[];
  written: string | null;
  sent: number;
  packs: number;
}

const safe = (name: string) => name.replace(/[^A-Za-z0-9_]/g, "_");

/** What the folder holds: for each device, the latest of its entries any file there carries. */
function versionsOf(state: FolderState): Record<string, string> {
  const out: Record<string, string> = {};
  for (const carried of Object.values(state.read)) {
    for (const [dev, hlc] of Object.entries(carried)) if (hlc > (out[dev] ?? "")) out[dev] = hlc;
  }
  return out;
}

function carried(entries: Entry[], base: Record<string, string> = {}): Record<string, string> {
  const out = { ...base };
  for (const e of entries) if (e.hlc > (out[e.device] ?? "")) out[e.device] = e.hlc;
  return out;
}

/** One sync with the folder: read what's new there, then write what it lacks. `key` names the folder, so a
 * different one starts over (merging is harmless to repeat). */
export async function syncFolder(db: LocalDb, folder: Folder, key: string, passphrase?: string | null): Promise<FolderSyncResult> {
  const me = device(db);
  const mine = safe(me);
  let state = setting<FolderState | null>(db, STATE, null);
  if (!state || state.folder !== key) state = { folder: key, read: {}, packs: {} };
  const read = state.read;
  const packsSeen = (state.packs ??= {});

  // 1. read the files written since the last sync, and a computer's packs if they changed
  const bodies: [string, Bundle][] = [];
  const waiting: string[] = [];
  const packFiles: [string, string, Bundle][] = [];
  const dirs = (await folder.list(ROOT)).filter((f) => f.dir && !f.name.startsWith(".")).map((f) => f.name).sort();
  for (const dir of dirs) {
    const found = (await folder.list(`${ROOT}/${dir}`)).filter((f) => !f.dir && f.name.endsWith(SUFFIX) && !f.name.startsWith("."));
    for (const file of found.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const name = `${dir}/${file.name}`;
      const isPacks = file.name === PACKS;
      if (isPacks && (dir === mine || packsSeen[dir] === `${file.bytes}:${file.modified}`)) continue;
      if (!isPacks && name in read) continue;
      let body: Bundle;
      try {
        body = await unpack(await folder.read(`${ROOT}/${name}`), passphrase);
      } catch (error) {
        if (error instanceof BundleError && /passphrase/.test(error.message)) throw error;
        waiting.push(name); // still being copied in, most likely: tried again next time
        continue;
      }
      if (isPacks) packFiles.push([dir, `${file.bytes}:${file.modified}`, body]);
      else bodies.push([name, body]);
    }
  }
  const entries = bodies
    .flatMap(([, body]) => body.entries)
    .filter((e) => e && e.hlc)
    .sort((a, b) => (a.hlc < b.hlc ? -1 : a.hlc > b.hlc ? 1 : 0));
  const received = entries.length ? receive(db, entries) : { applied: 0, duplicates: 0, skipped: 0, errors: [] };
  for (const [name, body] of bodies) read[name] = carried(body.entries.filter((e) => e && e.hlc));
  let packs = 0;
  for (const [dir, seen, body] of packFiles) {
    packs += storePacks(db, body.packs);
    packsSeen[dir] = seen;
  }

  // 2. write what the folder lacks
  const have = versionsOf(state);
  const out: Entry[] = [];
  for (;;) {
    const batch = missing(db, carried(out, have), 20_000);
    out.push(...batch.entries);
    if (!batch.more) break;
  }
  let written: string | null = null;
  if (out.length) {
    const stamp = out.reduce((m, e) => (e.hlc > m ? e.hlc : m), "").split("-")[0];
    written = `${mine}/${stamp}-${String(Object.keys(read).length).padStart(6, "0")}${SUFFIX}`;
    await folder.write(`${ROOT}/${written}`, await pack(me, versions(db), out, passphrase));
    read[written] = carried(out);
  }
  db.tx(() => putSetting(db, STATE, state));
  return {
    read_files: bodies.length, waiting, received: entries.length, applied: received.applied, duplicates: received.duplicates,
    errors: received.errors.slice(0, 20), written, sent: out.length, packs,
  };
}
