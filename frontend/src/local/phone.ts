// The phone's own copy of your data, in the browser (the Android app's WebView, or phone mode in a browser):
// loaded from IndexedDB, saved back a moment after each change, and kept in sync with the computer through the
// encrypted channel whenever it's in reach (docs/SYNC.md, phase 3).
//
// Until the first full sync has finished the app asks the computer while it's in reach; from then on the phone
// answers the app's requests itself (local/api.ts) and only asks the computer for what needs it. Out of reach, the
// phone answers from its copy as far as it got, even before that first sync finished.
//
// When: once each time the computer comes into reach (the app opening at home, the Wi-Fi coming back), and when you
// tap Sync now (Settings, or the sync screen). Not on a timer and not after every change: you see one sync, with its
// progress ring, and know when it's over.
import initSqlJs from "sql.js";
import wasmUrl from "sql.js/dist/sql-wasm.wasm?url";

import { hubCall, isNativeApp, lostConnection, onReachability, remoteConfig, stillThere, useSyncState, withTimeout } from "../sync/remote";
import { beginProgress, cancelProgress, endProgress, progressMessage, setProgress } from "../sync/progress";
import { allPacks, getPack } from "../sync/packs";
import { LANGUAGE_CATALOG } from "../generated/languages.ts";
import { answer, handles, LocalApiError, NotHere } from "./api.ts";
import { countMissing, device, missing, receive, start, versions } from "./changelog.ts";
import { LocalDb, migrate, type Migration } from "./db.ts";
import type { LookupResult } from "./dictionary.ts";
import { dictionaryStates, installDictionary, lookupHere, texts } from "./langstore.ts";
import { removeLibrary } from "./library-files.ts";
import { applyArrivals, countWaiting } from "./books.ts";
import { applyRanks, recount } from "./content-routes.ts";
import { formsOf, setForms } from "./forms.ts";
import { PACK_NAMES, packVersions, preparePacks, storePack, type PackName } from "./packs.ts";
import { hasInternet, onMobileData } from "../sync/network";
import { listOwnFiles } from "./file-sync.ts";
import { missingItems, toLocalIds } from "./item-ids.ts";
import * as backups from "./backup.ts";
import { refreshAfterUpdate } from "./engine-routes.ts";
import { putSetting, setting } from "./router.ts";
import { openFolder, type FolderFile } from "../sync/folder";
import { recordings, secrets } from "../sync/secret";

// The computer's own migration files, carried in the app.
const files = import.meta.glob("../../../backend/app/db/migrations/main/*.sql", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
const MIGRATIONS: Migration[] = Object.entries(files).map(([path, sql]) => ({ version: path.split("/").pop()!.replace(/\.sql$/, ""), sql }));

const LANGUAGE_CODES = new Set(LANGUAGE_CATALOG.map((l) => l.code));
const IDB = "lingo-local";
const STORE = "files";
const FILE = "lingo.db";
const SYNCED = "lingo.local.synced"; // the hub this copy has completed a full sync with
const STANDALONE = "lingo.local.standalone"; // used on the phone alone, before (or without) pairing
const OFF = "lingo.local.off"; // switched off: back to asking the computer for everything

export { LocalApiError };

function idb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(IDB, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function load(): Promise<Uint8Array | undefined> {
  const db = await idb();
  return new Promise((resolve, reject) => {
    const request = db.transaction(STORE).objectStore(STORE).get(FILE);
    request.onsuccess = () => resolve(request.result ? new Uint8Array(request.result as ArrayBuffer) : undefined);
    request.onerror = () => reject(request.error);
  });
}

async function store(bytes: Uint8Array, restored = false): Promise<void> {
  if (restoring && !restored) return; // the copy as it was must not land over a backup being put back
  const db = await idb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE, "readwrite");
    tx.objectStore(STORE).put(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), FILE);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

const flag = (key: string) => {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
};
const setFlag = (key: string, value: string | null) => {
  try {
    if (value === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, value);
  } catch {
    // storage unavailable
  }
};

/** Whether this device keeps its own copy: a paired phone, or a phone used on its own. */
export function wanted(): boolean {
  return flag(OFF) !== "1" && (Boolean(remoteConfig()) || flag(STANDALONE) === "1");
}

export const standalone = () => flag(STANDALONE) === "1" && !remoteConfig();

/** Use the app on this phone alone, before or without a computer. */
export function startStandalone(): void {
  setFlag(STANDALONE, "1");
}

const newDevice = () => {
  const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
  const random = crypto.getRandomValues(new Uint8Array(20));
  return "P" + Array.from(random, (b) => alphabet[b % 32]).join("");
};

let opening: Promise<LocalDb> | null = null;
let saveTimer: number | null = null;
let restoring = false; // a backup is being put back: nothing may save the copy as it was over it

function scheduleSave(db: LocalDb) {
  if (restoring) return;
  if (saveTimer !== null) window.clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => {
    saveTimer = null;
    void store(db.export()).catch(() => undefined);
  }, 1500);
}

const OPEN_MS = 45_000;

/** The copy, opened (and migrated) once. A failed opening isn't remembered: the next request tries again; one that
 * hangs is reported after a while instead of leaving every page loading. */
export function open(): Promise<LocalDb> {
  if (!opening) {
    const started = openCopy();
    opening = started;
    started.catch(() => {
      if (opening === started) opening = null;
    });
  }
  return withTimeout(opening, OPEN_MS).catch((error: unknown) => {
    const why = error instanceof Error && error.message !== "timed out" ? ` (${error.message})` : "";
    throw new LocalApiError(0, `Your data on this phone couldn't be opened${why}. Close the app completely and open it again.`);
  });
}

function openCopy(): Promise<LocalDb> {
  return (async () => {
    const SQL = await initSqlJs({ locateFile: () => wasmUrl });
    // (a read that fails must stop here: opening an empty copy instead would then be saved over yours)
    const db = new LocalDb(new SQL.Database(await load()));
    migrate(db, MIGRATIONS);
    preparePacks(db);
    start(db, device(db) || newDevice());
    if (standalone()) refreshAfterUpdate(db, {});
    await store(db.export());
    db.onWrite = () => scheduleSave(db); // changes reach the computer at the next sync (on connect, or Sync now)
    return db;
  })();
}

let lastKick = 0;

/** Whether a first sync has finished with the paired computer (or none is paired). */
export function firstSyncDone(): boolean {
  const cfg = remoteConfig();
  return !cfg || flag(SYNCED) === cfg.device;
}

/**
 * The copy, if it's ready to answer: a full sync with the paired computer has finished (or it's used alone). With
 * the computer out of reach (`offline`) the copy answers as far as it got, as long as it has something: a sync cut
 * off half-way must not leave the phone unable to open.
 */
export async function ready(offline = false): Promise<LocalDb | null> {
  if (!wanted()) return null;
  if (!firstSyncDone()) {
    if (offline) {
      const db = await open();
      return db.value("SELECT 1 FROM languages WHERE enabled = 1 LIMIT 1") === null ? null : db;
    }
    // the first sync didn't finish (it was cut off): try again now and then while the computer is in reach
    if (!syncing && Date.now() - lastKick > 60_000) {
      lastKick = Date.now();
      void syncNow().catch(() => undefined);
    }
    return null;
  }
  return open();
}

/** A word in the phone's own dictionaries (local/langstore.ts); without one for the language, the small dictionaries
 * that come with downloaded items (packs). */
async function dictionary(lang: string, forms: string[], reading: string): Promise<LookupResult> {
  const here = await lookupHere(lang, forms, reading);
  if (here && !here.missing_dictionary) return here;
  const key = `${forms[0] ?? ""}|${reading}`;
  for (const pack of await allPacks()) {
    if (pack.item.language === lang && pack.dictionary[key]) {
      const entries = pack.dictionary[key].map((e) => ({ ...e, dictionary: "offline pack", note: null, via_inflection: false }));
      return { entries, inflections: [] };
    }
  }
  return { entries: [], inflections: [], missing_dictionary: true };
}

const dictionaries = {
  states: dictionaryStates,
  install: (code: string) => void installDictionary(code),
};

const putting = new WeakMap<LocalDb, Map<string, Promise<void>>>(); // per copy: a restored one may lack them again

/** The language's table of word forms (public/forms): which word "ging" is. Read once each time the app opens. */
const reading = new Map<string, Promise<void>>();
function ensureForms(lang: string): Promise<void> {
  if (formsOf(lang)) return Promise.resolve();
  let job = reading.get(lang);
  if (!job) {
    job = (async () => {
      const response = await fetch(`${import.meta.env.BASE_URL}forms/${lang}.txt`);
      const text = response.ok ? await response.text() : "";
      if (text.length < 10_000 || text.startsWith("<")) throw new Error("no word forms in the app");
      setForms(lang, text);
    })().finally(() => reading.delete(lang));
    reading.set(lang, job);
  }
  return job;
}

/** Texts counted by an earlier version, counted again in the background. */
const recountOnce = (db: LocalDb, lang: string, live: () => boolean) =>
  recount(db, lang, live)
    .then(() => live() && countWaiting(db, lang, live)) // and books the app was closed on
    .catch((error: unknown) => console.warn("counting words again didn't work:", error));

/** The language's frequency list, from the app itself (public/ranks) when no computer has sent one: levels need it. */
function ensureRanks(db: LocalDb, lang: string): Promise<void> {
  const jobs = putting.get(db) ?? new Map<string, Promise<void>>();
  putting.set(db, jobs);
  let job = jobs.get(lang);
  if (!job) {
    job = (async () => {
      const current = opening;
      const live = () => opening === current && !restoring;
      const forms = ensureForms(lang).then(() => true, () => false); // (without it, words are counted as they're written)
      if (packVersions(db, lang).ranks) {
        if (await forms) void recountOnce(db, lang, live);
        return;
      }
      const response = await fetch(`${import.meta.env.BASE_URL}ranks/${lang}.txt`);
      const text = response.ok ? await response.text() : "";
      const words = text.split("\n").map((w) => w.trim()).filter(Boolean);
      // (a server without the file may answer with the app's page)
      if (words.length < 1000 || text.startsWith("<")) throw new Error("no frequency list in the app");
      if ((await opening) !== db || packVersions(db, lang).ranks) return;
      storePack(db, "ranks", lang, "app", { words });
      applyRanks(db, lang);
      if (await forms) void recountOnce(db, lang, live);
    })();
    jobs.set(lang, job);
    job.catch(() => jobs.delete(lang));
  }
  return job;
}

const saved = async (id: number) => Boolean(await getPack(id).catch(() => null));

/** Answer a request from the copy, or say it can't (undefined): the request then goes to the paired computer, if there
 * is one. The phone answers everything it can itself, whether or not a computer is in reach: the two only meet when
 * they sync (docs/PEERS.md). Only until the first sync has brought your study over does the computer answer for it.
 * `offline`: the computer just couldn't be reached. */
export async function localAnswer(
  method: string, path: string, query: URLSearchParams, body: Record<string, unknown> | null, offline = false,
): Promise<{ data: unknown } | undefined> {
  const alone = standalone();
  const unreachable = offline || useSyncState.getState().online === false;
  const itself = alone || unreachable || firstSyncDone();
  const where = { alone, offline: itself };
  if (!handles(method, path, where)) return undefined;
  const db = await ready(unreachable);
  if (!db) return undefined;
  // (a text's or video's own address doesn't name its language)
  const item = /^\/api\/content\/(\d+)(?:\/|$)/.exec(path)?.[1];
  const lang = query.get("lang") ?? body?.lang ?? (item && db.value<string>("SELECT language_code FROM content_items WHERE id = ?", [Number(item)]));
  if (itself && typeof lang === "string" && LANGUAGE_CODES.has(lang)) await ensureRanks(db, lang).catch(() => undefined);
  try {
    const current = opening;
    return {
      data: await answer(db, method, path, query, body, {
        dictionary, dictionaries, saved, alone, offline: itself, unreachable, secrets, recordings,
        ranks: (code) => ensureRanks(db, code).catch(() => undefined), // without one: found, but with no level
        internet: hasInternet, mobileData: onMobileData, live: () => opening === current && !restoring && wanted(),
      }),
    };
  } catch (error) {
    if (error instanceof NotHere) return undefined;
    throw error;
  }
}

/** A content item's global id (asking the computer about it uses that, as their row numbers may differ). */
export async function gidOf(itemId: number): Promise<string | null> {
  if (!wanted()) return null;
  const db = await open();
  const gid = db.value<string>("SELECT gid FROM content_items WHERE id = ?", [itemId]);
  return gid ?? null;
}

/** An answer from the computer with this copy's own item numbers in it (local/item-ids.ts). An item that isn't here
 * yet arrives with a sync, which is done at most once per answer. */
export async function withLocalIds<T>(path: string, data: T): Promise<T> {
  const db = await ready();
  if (!db) return data;
  if (missingItems(db, data) && !syncing) await syncNow().catch(() => undefined);
  return toLocalIds(db, path, data);
}

let syncing: Promise<void> | null = null;

// how a sync's time is shared out on the progress ring
const RECEIVE = 0.7;
const SEND = 0.15; // then the packs, to 1
const PAGE = 500; // entries a request: small enough that a page arrives (and is kept) well before the connection may go
const WATCH_MS = 4_000; // while syncing, check this often that the computer still answers

/** The connection went while syncing: stops the sync at once, so the phone carries on with what it has. */
class Interrupted extends Error {
  constructor() {
    super("The connection to your computer was lost. What arrived is kept; the rest comes at the next sync.");
  }
}

/** Swap change-log entries with the paired computer: get what this copy lacks, then send what it lacks, then the
 * packs. Shows its progress (sync/progress.ts) and tells the computer, so both show when it's safe to disconnect. */
export function syncNow(): Promise<void> {
  const cfg = remoteConfig();
  if (!cfg || !wanted()) return Promise.resolve();
  syncing ??= (async () => {
    const db = await open();
    beginProgress();
    // a watchdog: if the computer stops answering mid-sync, stop waiting for it (and answer from the phone)
    let cut: (error: Error) => void = () => undefined;
    const lost = new Promise<never>((_, reject) => (cut = reject));
    lost.catch(() => undefined);
    let misses = 0;
    const watch = window.setInterval(() => {
      void stillThere().then((ok) => {
        misses = ok ? 0 : misses + 1;
        if (misses >= 2) {
          lostConnection();
          cut(new Interrupted());
        }
      });
    }, WATCH_MS);
    const call = <T>(path: string, message: Record<string, unknown>, timeoutMs: number) =>
      Promise.race([hubCall<T>(path, { ...message, progress: progressMessage() }, timeoutMs), lost]);
    let savedAt = Date.now();
    let reached = false; // the computer answered at least once
    const keep = async () => {
      // what arrived so far is kept on the phone now and then, so a sync cut off half-way loses nothing
      if (Date.now() - savedAt > 8_000) {
        savedAt = Date.now();
        await store(db.export());
      }
    };
    try {
      let theirs: Record<string, string> = {};
      let total = 0;
      let got = 0;
      for (let first = true; ; first = false) {
        const page = await call<{ entries: Parameters<typeof receive>[1]; more: boolean; versions: Record<string, string>; remaining?: number }>(
          "/sync/log/pull", { have: versions(db), limit: PAGE, ...(first ? { count: true, copy: device(db) } : {}) }, 60_000,
        );
        reached = true;
        if (first) total = page.remaining ?? (page.more ? PAGE * 4 : page.entries.length);
        if (page.entries.length) receive(db, page.entries);
        got += page.entries.length;
        total = Math.max(total, got + (page.more ? PAGE : 0));
        setProgress(total ? (RECEIVE * got) / total : RECEIVE, "receiving");
        theirs = page.versions;
        await keep();
        if (!page.more) break;
      }
      setProgress(RECEIVE, "sending");
      await listOwnFiles(db).catch(() => 0); // books added here: the computer learns there's a file to ask for
      const toSend = countMissing(db, theirs);
      let sent = 0;
      for (;;) {
        const batch = missing(db, theirs, PAGE);
        if (!batch.entries.length) break;
        const pushed = await call<{ versions: Record<string, string> }>("/sync/log/push", { entries: batch.entries }, 60_000);
        theirs = pushed.versions;
        sent += batch.entries.length;
        setProgress(RECEIVE + (SEND * sent) / Math.max(toSend, sent), "sending");
        if (!batch.more) break;
      }
      setFlag(SYNCED, cfg.device);
      setProgress(RECEIVE + SEND, "packs");
      await store(db.export());
      savedAt = Date.now();
      // the light engine's packs: best effort (asked again next time), but a lost connection still ends the sync
      await fetchPacks(db, call).catch((error: unknown) => {
        if (error instanceof Interrupted) throw error;
      });
      await store(db.export());
      applyArrivals(db, () => !restoring && wanted());
      useSyncState.getState().set({ lastSync: new Date().toISOString() });
      endProgress(true);
      void hubCall("/sync/log/done", { ok: true }, 5_000).catch(() => undefined);
      window.dispatchEvent(new Event(DATA_CHANGED));
      void transferFiles().catch(() => undefined); // after the sync, so a large book never holds it up
    } catch (error) {
      await store(db.export()).catch(() => undefined); // keep what arrived
      if (!reached) cancelProgress(); // it never started: the computer is out of reach, nothing to show
      else {
        endProgress(false, error instanceof Error ? error.message : String(error));
        void hubCall("/sync/log/done", { ok: false }, 5_000).catch(() => undefined);
      }
      throw error;
    } finally {
      window.clearInterval(watch);
    }
  })().finally(() => {
    syncing = null;
  });
  return syncing;
}

let transferring: Promise<string[]> | null = null;

/** Books, transcripts and other whole files, between this phone and the paired computer (local/file-sync.ts). What's
 * cut off goes on after the next sync. Returns what went wrong with single files. */
export function transferFiles(): Promise<string[]> {
  if (!remoteConfig() || !wanted() || !firstSyncDone()) return Promise.resolve([]);
  transferring ??= (async () => {
    const db = await open();
    const current = opening;
    const live = () => opening === current && !restoring && wanted();
    const { moveFiles } = await import("./file-sync.ts");
    try {
      const moved = await moveFiles(db, hubCall, { mobileData: onMobileData(), live });
      if (moved.fetched && live()) window.dispatchEvent(new Event(DATA_CHANGED));
      return moved.problems;
    } finally {
      if (live()) await store(db.export()).catch(() => undefined);
    }
  })().finally(() => {
    transferring = null;
  });
  return transferring;
}

/** A sync is going on now. */
export const isSyncing = () => syncing !== null;

type Call = <T>(path: string, message: Record<string, unknown>, timeoutMs: number) => Promise<T>;

/** Ask the computer for the packs this copy lacks or that changed (frequency list, suggestions). */
async function fetchPacks(db: LocalDb, call: Call): Promise<void> {
  const codes = db.rows("SELECT code FROM languages WHERE enabled = 1").map((r) => String(r[0]));
  for (const [i, lang] of codes.entries()) {
    const answer = await call<{ packs: Record<string, { version: string | null; body: unknown } | null> }>(
      "/sync/phone/packs", { lang, have: packVersions(db, lang) }, 180_000,
    );
    setProgress(RECEIVE + SEND + ((1 - RECEIVE - SEND) * (i + 1)) / codes.length, "packs");
    db.tx(() => {
      for (const name of PACK_NAMES) {
        const sent = answer.packs[name];
        if (sent) storePack(db, name as PackName, lang, sent.version, sent.body);
      }
    });
  }
}

/** Forget the copy (disconnecting from a computer starts clean, like its saved answers). */
export async function forget(): Promise<void> {
  setFlag(SYNCED, null);
  setFlag(STANDALONE, null);
  opening = null;
  // the books' files and texts too
  await removeLibrary().catch(() => undefined);
  await (async () => {
    const store = texts();
    if (store) await store.drop((await store.list()).map((t) => t.gid));
  })().catch(() => undefined);
  const db = await idb();
  await new Promise<void>((resolve) => {
    const tx = db.transaction(STORE, "readwrite");
    tx.objectStore(STORE).delete(FILE);
    tx.oncomplete = () => resolve();
    tx.onerror = () => resolve();
  });
}

if (typeof window !== "undefined") {
  // once each time the computer comes into reach (including when the app opens and finds it); after that, on demand
  onReachability((online) => {
    if (online) void syncNow().catch(() => undefined);
  });
  // changes are saved a moment after they're made (scheduleSave); leaving the app or the page saves at once, so a word
  // saved just before the app is swiped away or the page reloads isn't lost
  const saveNow = () => {
    if (!opening || restoring) return;
    if (saveTimer !== null) {
      window.clearTimeout(saveTimer);
      saveTimer = null;
    }
    void opening.then((db) => store(db.export())).catch(() => undefined);
  };
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") saveNow();
  });
  window.addEventListener("pagehide", saveNow);
}

/** A sync file with all of this copy's changes, to take to the computer any way you like (docs/SYNC.md, phase 6). */
export async function makeSyncFile(passphrase: string | null): Promise<{ data: Uint8Array<ArrayBuffer>; entries: number; name: string }> {
  const db = await open();
  const { exportBundle } = await import("./bundle.ts");
  const out = await exportBundle(db, { passphrase });
  return { ...out, name: `lingo-phone-${new Date().toISOString().slice(0, 10)}.lingosync` };
}

/** Merge a sync file the computer (or another phone) wrote; changes already here are skipped. */
export async function readSyncFile(data: Uint8Array, passphrase: string | null) {
  const db = await open();
  const { importBundle } = await import("./bundle.ts");
  const result = await importBundle(db, data, passphrase);
  await store(db.export());
  return result;
}

// ------------------------------------------------------------------------------------------------ backups (phase 7)

const appVersion = () => (typeof __APP_VERSION__ === "undefined" ? "" : __APP_VERSION__);
const storage = () => {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
};

function backupPlan(db: LocalDb): { schedule: backups.Schedule; last: backups.LastBackup | null } {
  const saved = setting<Partial<backups.Schedule>>(db, backups.SCHEDULE, {});
  return { schedule: { ...backups.DEFAULT_SCHEDULE, ...saved }, last: setting<backups.LastBackup | null>(db, backups.LAST, null) };
}

function backupFolder(schedule: backups.Schedule) {
  return openFolder(schedule.folder, schedule.folder_name);
}

export interface PhoneBackups {
  available: boolean; // false: this device keeps no copy of its own to back up
  schedule: backups.Schedule;
  last: backups.LastBackup | null;
  next_at: string | null;
  where: string;
  backups: { name: string; bytes: number; modified: number; mine: boolean }[];
  error: string | null;
}

/** When this phone backs itself up, where to, and the backups there. */
export async function backupInfo(): Promise<PhoneBackups> {
  if (!wanted()) {
    return { available: false, schedule: backups.DEFAULT_SCHEDULE, last: null, next_at: null, where: "", backups: [], error: null };
  }
  const db = await open();
  const { schedule, last } = backupPlan(db);
  const folder = backupFolder(schedule);
  let files: FolderFile[] = [];
  let error: string | null = null;
  try {
    files = (await folder.list()).filter((f) => !f.dir && f.name.endsWith(backups.SUFFIX));
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
  }
  const mine = new Set(backups.ownBackups(files.map((f) => f.name), device(db)));
  return {
    available: true, schedule, last, next_at: backups.nextAt(schedule, last), where: folder.where, error,
    backups: files.map((f) => ({ ...f, mine: mine.has(f.name) })).sort((a, b) => (a.name < b.name ? 1 : -1)),
  };
}

export async function setBackupSchedule(change: Partial<Pick<backups.Schedule, "every_hours" | "keep">> & { folder?: { folder: string; name: string } | null }): Promise<PhoneBackups> {
  const db = await open();
  const { schedule } = backupPlan(db);
  if (change.every_hours !== undefined) {
    if (!backups.EVERY_CHOICES.includes(change.every_hours)) throw new Error("choose how often from the list");
    schedule.every_hours = change.every_hours;
  }
  if (change.keep !== undefined) {
    if (!(change.keep >= 1 && change.keep <= 365)) throw new Error("keep between 1 and 365 backups");
    schedule.keep = Math.round(change.keep);
  }
  if (change.folder !== undefined) {
    schedule.folder = change.folder?.folder ?? null;
    schedule.folder_name = change.folder?.name ?? null;
  }
  putSetting(db, backups.SCHEDULE, schedule);
  await store(db.export());
  return backupInfo();
}

let backingUp: Promise<backups.LastBackup | null> | null = null;

/** Back up now (or only if one is due), into the chosen folder, and tidy up this phone's older ones there. */
export function backUp(force = true): Promise<backups.LastBackup | null> {
  backingUp ??= (async () => {
    if (restoring) return null;
    const db = await ready(); // a paired phone's copy before its first full sync isn't worth keeping yet
    if (!db) return null;
    const { schedule, last } = backupPlan(db);
    if (!force && !backups.isDue(schedule, last)) return null;
    const at = new Date().toISOString().replace(/\.\d+Z$/, "Z");
    const next: backups.LastBackup = { ...(last ?? {}), at, ok: false };
    try {
      const made = await backups.makeBackup(db, device(db), backups.localState(storage()), { appVersion: appVersion() });
      const folder = backupFolder(schedule);
      await folder.write(made.name, made.data);
      const names = (await folder.list()).filter((f) => !f.dir).map((f) => f.name);
      const old = backups.ownBackups(names, device(db)).slice(0, -schedule.keep);
      for (const name of old) await folder.remove(name).catch(() => undefined);
      Object.assign(next, { ok: true, ok_at: at, name: made.name, bytes: made.data.length, removed: old.length, error: null });
    } catch (e) {
      next.error = `Couldn't back up to ${backupFolder(schedule).where}: ${e instanceof Error ? e.message : String(e)}`;
    }
    putSetting(db, backups.LAST, next);
    await store(db.export());
    return next;
  })().finally(() => {
    backingUp = null;
  });
  return backingUp;
}

/** Put a backup back: this phone is then exactly as it was when the backup was made. The app starts again. */
export async function restoreBackup(data: Uint8Array): Promise<backups.BackupManifest> {
  const found = await backups.readBackup(data);
  if (wanted()) {
    // what's here now, in case this wasn't what you wanted
    const db = await open();
    const { schedule } = backupPlan(db);
    const safety = await backups.makeBackup(db, device(db), backups.localState(storage()), { appVersion: appVersion(), note: "before-restore" });
    await backupFolder(schedule).write(safety.name, safety.data);
  }
  const SQL = await initSqlJs({ locateFile: () => wasmUrl });
  const fresh = new LocalDb(new SQL.Database(found.db));
  migrate(fresh, MIGRATIONS);
  // from now on this phone's changes go under a new name, so devices that kept changes made after this backup send
  // them back instead of taking them for ones it has (backend/app/services/backup.py says more)
  start(fresh, newDevice());
  restoring = true;
  if (saveTimer !== null) window.clearTimeout(saveTimer);
  await store(fresh.export(), true);
  const local = storage();
  if (local) backups.putLocalState(local, found.local);
  return found.manifest;
}

/** Restore one of the backups backupInfo() lists. */
export async function restoreListedBackup(name: string): Promise<backups.BackupManifest> {
  const db = await open();
  return restoreBackup(await backupFolder(backupPlan(db).schedule).read(name));
}

// ------------------------------------------------------------------------------------- a shared folder (phase 6)

export interface PhoneFolderSync {
  available: boolean; // false: this device keeps no copy of its own
  native: boolean; // in the Android app: a folder can be chosen
  folder: string | null;
  name: string | null;
  protected: boolean;
  files_read: number;
  last: { at: string; ok: boolean; applied?: number; sent?: number; waiting?: number; packs?: number; error?: string } | null;
}

/** Changes that came in on their own (from the folder): the pages should look again. */
export const DATA_CHANGED = "lingo:data-changed";

export async function folderSyncInfo(): Promise<PhoneFolderSync> {
  const off: PhoneFolderSync = { available: false, native: isNativeApp(), folder: null, name: null, protected: false, files_read: 0, last: null };
  if (!wanted()) return off;
  const db = await open();
  const fs = await import("./folder-sync.ts");
  const place = setting<{ folder: string; name: string } | null>(db, fs.PLACE, null);
  const state = setting<{ folder: string; read: Record<string, unknown> } | null>(db, fs.STATE, null);
  return {
    ...off, available: true, folder: place?.folder ?? null, name: place?.name ?? null,
    protected: Boolean(setting<string | null>(db, fs.PASSPHRASE, null)),
    files_read: place && state?.folder === place.folder ? Object.keys(state.read).length : 0,
    last: setting(db, fs.LAST, null),
  };
}

/** Sync with this folder from now on (null: stop). Kept on this phone only, the passphrase too. */
export async function setSyncFolder(place: { folder: string; name: string } | null, passphrase: string | null): Promise<PhoneFolderSync> {
  const db = await open();
  const fs = await import("./folder-sync.ts");
  db.tx(() => {
    putSetting(db, fs.PLACE, place);
    putSetting(db, fs.PASSPHRASE, place ? passphrase || null : null);
    if (!place) putSetting(db, fs.LAST, null);
  });
  await store(db.export());
  return folderSyncInfo();
}

let folderSyncing: Promise<import("./folder-sync.ts").FolderSyncResult | null> | null = null;

/** One sync with the chosen folder, if there is one: read what's new there, write what it lacks. */
export function syncWithFolder(): Promise<import("./folder-sync.ts").FolderSyncResult | null> {
  folderSyncing ??= (async () => {
    if (restoring || !wanted()) return null;
    const db = await open();
    const fs = await import("./folder-sync.ts");
    const place = setting<{ folder: string; name: string } | null>(db, fs.PLACE, null);
    if (!place) return null;
    const at = new Date().toISOString().replace(/\.\d+Z$/, "Z");
    let result: import("./folder-sync.ts").FolderSyncResult | null = null;
    try {
      const [folder, passphrase] = [openFolder(place.folder, place.name), setting<string | null>(db, fs.PASSPHRASE, null)];
      await listOwnFiles(db).catch(() => 0);
      result = await fs.syncFolder(db, folder, place.folder, passphrase);
      // books and transcripts through the folder too: trouble with them leaves the sync itself as it went
      const { shareFiles } = await import("./file-sync.ts");
      const shared = await shareFiles(db, folder, device(db).replace(/[^A-Za-z0-9_]/g, "_"), passphrase, () => !restoring && wanted()).catch(() => null);
      if (shared?.files) window.dispatchEvent(new Event(DATA_CHANGED));
      putSetting(db, fs.LAST, { at, ok: true, applied: result.applied, sent: result.sent, waiting: result.waiting.length, packs: result.packs });
    } catch (e) {
      putSetting(db, fs.LAST, { at, ok: false, error: e instanceof Error ? e.message : String(e) });
    }
    await store(db.export());
    if (result?.applied) applyArrivals(db, () => !restoring && wanted());
    if (result && (result.applied || result.packs)) window.dispatchEvent(new Event(DATA_CHANGED));
    return result;
  })().finally(() => {
    folderSyncing = null;
  });
  return folderSyncing;
}
