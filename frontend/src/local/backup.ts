// The phone's backups (docs/SYNC.md, phase 7): the same kind of `.lingo` file the computer writes
// (backend/app/services/backup.py), a zip with manifest.json and lingo.db, plus files/phone.json with what the app
// keeps beside the database (pairing, whether the copy is ready, the outbox, reader preferences). Restoring one puts
// the phone back exactly as it was then. A computer's backup isn't restored here, nor a phone's on a computer.
import type { LocalDb } from "./db.ts";
import { unzip, zip, ZipError } from "./zip.ts";

export const FORMAT = 1;
export const KIND = "phone";
export const SUFFIX = ".lingo";
const KEEP_PREFIX = "lingo.";
const NOT_KEPT = ["lingo.cache.", "lingo.query-cache"]; // caches: made again from the data

export class BackupError extends Error {}

export interface BackupManifest {
  format: number;
  app: string;
  app_version: string;
  created_at: string;
  kind: string;
  device: string;
  languages: string[];
  words: number;
  sessions: number;
  items: number;
}

export interface PhoneBackup {
  manifest: BackupManifest;
  db: Uint8Array;
  local: Record<string, string>;
}

const iso = (when: Date) => when.toISOString().replace(/\.\d+Z$/, "Z");
const pad = (n: number) => String(n).padStart(2, "0");

/** lingo-os-2026-12-05-093000-phone-7KQ2MZ.lingo, like the computer's (they sort by date, and each device tidies up
 * only its own). `note` marks one that isn't part of the schedule, such as "before-restore". */
export function fileName(deviceId: string, when = new Date(), note = ""): string {
  const stamp = `${when.getFullYear()}-${pad(when.getMonth() + 1)}-${pad(when.getDate())}-${pad(when.getHours())}${pad(when.getMinutes())}${pad(when.getSeconds())}`;
  return `lingo-os-${stamp}${note ? `-${note}` : ""}-${KIND}-${deviceId.slice(-6)}${SUFFIX}`;
}

/** This device's scheduled backups among `names`, oldest first. */
export function ownBackups(names: string[], deviceId: string): string[] {
  const tag = deviceId.slice(-6).replace(/[^A-Za-z0-9]/g, "");
  const mine = new RegExp(`^lingo-os-\\d{4}-\\d{2}-\\d{2}-\\d{6}-${KIND}-${tag}\\${SUFFIX}$`);
  return names.filter((n) => mine.test(n)).sort();
}

/** What the app keeps beside the database, worth bringing back. */
export function localState(storage: Storage | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!storage) return out;
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i);
    if (!key?.startsWith(KEEP_PREFIX) || NOT_KEPT.some((p) => key.startsWith(p))) continue;
    const value = storage.getItem(key);
    if (value !== null) out[key] = value;
  }
  return out;
}

/** Put back what localState() saved: every key of the app's goes, then the saved ones return. */
export function putLocalState(storage: Storage, saved: Record<string, string>): void {
  const ours: string[] = [];
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i);
    if (key?.startsWith(KEEP_PREFIX)) ours.push(key);
  }
  for (const key of ours) storage.removeItem(key);
  for (const [key, value] of Object.entries(saved)) storage.setItem(key, value);
}

function summary(db: LocalDb): Pick<BackupManifest, "languages" | "words" | "sessions" | "items"> {
  const count = (sql: string) => Number(db.value(sql) ?? 0);
  return {
    languages: db.rows("SELECT code FROM languages WHERE enabled = 1 ORDER BY position").map((r) => String(r[0])),
    words: count("SELECT COUNT(*) FROM user_words"),
    sessions: count("SELECT COUNT(*) FROM activity_sessions"),
    items: count("SELECT COUNT(*) FROM content_items"),
  };
}

export async function makeBackup(db: LocalDb, deviceId: string, local: Record<string, string>, options: { appVersion?: string; when?: Date; note?: string } = {}): Promise<{ name: string; data: Uint8Array<ArrayBuffer>; manifest: BackupManifest }> {
  const when = options.when ?? new Date();
  const manifest: BackupManifest = {
    format: FORMAT, app: "Lingo OS", app_version: options.appVersion ?? "", created_at: iso(when), kind: KIND, device: deviceId,
    ...summary(db),
  };
  const encoder = new TextEncoder();
  const data = await zip(
    {
      "manifest.json": encoder.encode(JSON.stringify(manifest, null, 2)),
      "lingo.db": db.export(),
      "files/phone.json": encoder.encode(JSON.stringify(local, null, 2)),
    },
    when,
  );
  return { name: fileName(deviceId, when, options.note), data, manifest };
}

/** Only what a backup's manifest says, or BackupError saying why it can't be used. */
export async function readBackup(data: Uint8Array): Promise<PhoneBackup> {
  let files: Record<string, Uint8Array>;
  try {
    files = await unzip(data);
  } catch (error) {
    if (error instanceof ZipError) throw new BackupError(`That file isn't a Lingo OS backup (${error.message}).`);
    throw error;
  }
  if (!files["manifest.json"] || !files["lingo.db"]) throw new BackupError("That isn't a Lingo OS backup (it has no manifest or database).");
  let manifest: BackupManifest;
  try {
    manifest = JSON.parse(new TextDecoder().decode(files["manifest.json"])) as BackupManifest;
  } catch {
    throw new BackupError("That backup's manifest is damaged.");
  }
  if (manifest.app !== "Lingo OS" || typeof manifest.format !== "number") throw new BackupError("That isn't a Lingo OS backup.");
  if (manifest.format > FORMAT) throw new BackupError("That backup comes from a newer Lingo OS: update the app first.");
  if ((manifest.kind ?? "computer") !== KIND) {
    throw new BackupError("That's a backup of a computer: restore it there (Settings → Backups). The phone gets your data from the computer when they sync.");
  }
  let local: Record<string, string> = {};
  if (files["files/phone.json"]) {
    try {
      local = JSON.parse(new TextDecoder().decode(files["files/phone.json"])) as Record<string, string>;
    } catch {
      throw new BackupError("That backup's app settings are damaged.");
    }
  }
  return { manifest, db: files["lingo.db"], local };
}

// ------------------------------------------------------------------ the schedule (a setting of this device's own)

export const SCHEDULE = "backup.auto";
export const LAST = "backup.last";
export const EVERY_CHOICES = [0, 1, 6, 12, 24, 72, 168];

export interface Schedule {
  every_hours: number;
  folder: string | null; // a folder you chose (an Android content:// address), or null: the phone's Documents/Lingo OS
  folder_name: string | null;
  keep: number;
}

export interface LastBackup {
  at: string;
  ok: boolean;
  ok_at?: string;
  name?: string;
  bytes?: number;
  removed?: number;
  error?: string | null;
}

export const DEFAULT_SCHEDULE: Schedule = { every_hours: 24, folder: null, folder_name: null, keep: 10 };

export function nextAt(schedule: Schedule, last: LastBackup | null, now = new Date()): string | null {
  if (!schedule.every_hours) return null;
  if (!last?.ok_at) return iso(now);
  return iso(new Date(Date.parse(last.ok_at) + schedule.every_hours * 3600_000));
}

export function isDue(schedule: Schedule, last: LastBackup | null, now = new Date()): boolean {
  const next = nextAt(schedule, last, now);
  return next !== null && Date.parse(next) <= now.getTime();
}
