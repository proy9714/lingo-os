// The language store (docs/PEERS.md, phase A): dictionaries kept on the device's own disk, in SQLite's WebAssembly
// build on the browser's private file system (OPFS, through the "opfs-sahpool" VFS, which needs no special headers).
// It runs in this worker because only a worker can hold OPFS files open for SQLite, and so a dictionary's import
// (hundreds of thousands of entries) never stalls the app. langstore.ts talks to it.
//
// One database file per language ("/de.<when>.db"), with the computer's dictionary schema: removing a language's
// dictionary is deleting its file, at once, and a new copy is imported into a new file that replaces the old one only
// once it's complete (lookups carry on from the old one meanwhile). A file cut off halfway (the app closed) is
// deleted the next time the store opens.
//
// One more file, "/texts.db", holds the texts of the books added on the phone and the index to search in all its texts
// (textstore.ts).
import sqlite3InitModule, { type SAHPoolUtil, type Sqlite3Static } from "@sqlite.org/sqlite-wasm";

import { LANGUAGE_CATALOG } from "../generated/languages.ts";
import { LocalDb, migrate, type Migration } from "./db.ts";
import { importDictionary, listDictionaries, lookupWord, type InstalledDictionary, type LookupResult } from "./dictionary.ts";
import { fromOo1 } from "./sqlite.ts";
import { TextStore, TEXTS_SCHEMA, type PagedChunk, type SearchRequest } from "./textstore.ts";
import { entries, type ZipEntry } from "./zip.ts";

// the computer's own schema for dictionaries.db, carried in the app
const files = import.meta.glob("../../../backend/app/db/migrations/dict/*.sql", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
const MIGRATIONS: Migration[] = Object.entries(files).map(([path, sql]) => ({ version: path.split("/").pop()!.replace(/\.sql$/, ""), sql }));

export type Request =
  | { id: number; op: "lookup"; lang: string; forms: string[]; reading: string }
  | { id: number; op: "install"; lang: string; source: string; bytes: ArrayBuffer }
  | { id: number; op: "list" }
  | { id: number; op: "remove"; lang: string }
  | { id: number; op: "texts"; ask: TextsAsk };

export type TextsAsk =
  | { do: "list" }
  | { do: "put"; gid: string; version: string; kept: boolean; chunks: PagedChunk[] }
  | { do: "read"; gid: string }
  | { do: "drop"; gids: string[] }
  | { do: "search"; request: SearchRequest };

export type Reply =
  | { id: number; ok: true; result: unknown }
  | { id: number; ok: false; error: string }
  | { id: number; progress: number; message: string };

// a dedicated worker's own scope (the app's TypeScript settings describe a page's)
const scope = self as unknown as { postMessage(reply: Reply): void; onmessage: ((event: MessageEvent<Request>) => void) | null };

const FILE = /^\/([a-z]{2,3})\.(\d+)\.db$/;
const TEXTS = "/texts.db";
const SLOTS = LANGUAGE_CATALOG.length * 2 + 8; // a file per language, the texts, room for journals and one import

interface Store {
  sqlite3: Sqlite3Static;
  pool: SAHPoolUtil;
  open: Map<string, { db: LocalDb; file: string }>; // language → its dictionary file
}

function openFile(store: Store, file: string): LocalDb {
  const db = new LocalDb(fromOo1(store.sqlite3, new store.pool.OpfsSAHPoolDb(file)));
  db.exec("PRAGMA cache_size = -2048"); // lookups touch a few pages; an import raises it
  migrate(db, MIGRATIONS);
  return db;
}

/** A file whose import finished: its dictionary's entry count is set at the very end. */
function complete(db: LocalDb): boolean {
  return Number(db.value("SELECT COUNT(*) FROM dictionaries WHERE entry_count > 0")) > 0;
}

function discard(store: Store, file: string, db?: LocalDb): void {
  try {
    db?.close();
  } catch {
    // already closed
  }
  store.pool.unlink(file);
  store.pool.unlink(`${file}-journal`);
}

let opened: Promise<Store> | null = null;

function open(): Promise<Store> {
  opened ??= (async () => {
    if (typeof FileSystemFileHandle === "undefined" || !("createSyncAccessHandle" in FileSystemFileHandle.prototype)) {
      throw new Error("this browser can't keep dictionaries on the device");
    }
    const sqlite3 = await sqlite3InitModule();
    // its own folder in OPFS: nothing else of the app's is in there
    const pool = await sqlite3.installOpfsSAHPoolVfs({ name: "lingo-languages", directory: ".lingo-languages", initialCapacity: SLOTS });
    await pool.reserveMinimumCapacity(SLOTS);
    const store: Store = { sqlite3, pool, open: new Map() };
    // each language's newest complete file; the rest (older copies, imports cut off) are deleted
    const names = pool.getFileNames();
    const found = names
      .map((name) => ({ name, match: FILE.exec(name) }))
      .filter((f) => f.match)
      .sort((a, b) => Number(b.match![2]) - Number(a.match![2]));
    for (const { name, match } of found) {
      const lang = match![1];
      if (store.open.has(lang)) {
        discard(store, name);
        continue;
      }
      let db: LocalDb | undefined;
      try {
        db = openFile(store, name);
        if (complete(db)) store.open.set(lang, { db, file: name });
        else discard(store, name, db);
      } catch {
        discard(store, name, db);
      }
    }
    for (const name of names) if (!FILE.test(name) && name !== TEXTS && !name.endsWith("-journal")) pool.unlink(name); // not this store's
    return store;
  })();
  opened.catch(() => (opened = null)); // another tab may hold the store: try again next time
  return opened;
}

const languageName = (code: string) => LANGUAGE_CATALOG.find((s) => s.code === code)?.name ?? code;

/** A dictionary file you chose must be for the language it's added to (its index says which, when it says). */
async function checkLanguage(zip: ZipEntry[], lang: string): Promise<void> {
  const index = zip.find((f) => f.name === "index.json");
  if (!index) throw new Error("that file isn't a Yomitan dictionary (it has no index.json)");
  const source = (JSON.parse(new TextDecoder().decode(await index.read())) as { sourceLanguage?: unknown }).sourceLanguage;
  if (typeof source === "string" && source && source !== lang) {
    throw new Error(`that's a dictionary for ${languageName(source)}, not ${languageName(lang)}`);
  }
}

async function install(store: Store, request: Extract<Request, { op: "install" }>): Promise<unknown> {
  const zip = entries(new Uint8Array(request.bytes));
  await checkLanguage(zip, request.lang);
  const file = `/${request.lang}.${Date.now()}.db`;
  let db: LocalDb | undefined;
  try {
    db = openFile(store, file);
    // a new file of its own: nothing to roll back to, so no journal (a cut-off import is deleted whole)
    db.exec("PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF; PRAGMA cache_size = -16384");
    const result = await importDictionary(db, zip, {
      source: request.source,
      language: request.lang,
      progress: (done, total) => scope.postMessage({ id: request.id, progress: done / total, message: `Adding the dictionary (${done}/${total})` }),
    });
    db.exec("PRAGMA cache_size = -2048");
    const old = store.open.get(request.lang);
    store.open.set(request.lang, { db, file });
    if (old) discard(store, old.file, old.db);
    return result;
  } catch (error) {
    discard(store, file, db);
    throw error;
  }
}

let texts: TextStore | null = null;

function openTexts(store: Store): TextStore {
  if (texts) return texts;
  const start = () => {
    const db = new LocalDb(fromOo1(store.sqlite3, new store.pool.OpfsSAHPoolDb(TEXTS)));
    db.exec("PRAGMA cache_size = -4096");
    migrate(db, TEXTS_SCHEMA);
    return new TextStore(db);
  };
  try {
    texts = start();
  } catch {
    // damaged: begun again. The books' texts come back from their files, the rest from your data
    discard(store, TEXTS);
    texts = start();
  }
  return texts;
}

async function onTexts(store: Store, ask: TextsAsk): Promise<unknown> {
  const here = openTexts(store);
  switch (ask.do) {
    case "list": return here.list();
    case "read": return here.read(ask.gid);
    case "drop": return here.drop(ask.gids);
    case "search": return here.search(ask.request);
    case "put": return here.put(ask.gid, ask.version, ask.kept, ask.chunks, () => new Promise((resolve) => setTimeout(resolve, 0)));
  }
}
let onText: Promise<unknown> = Promise.resolve(); // one thing at a time with the texts

// one import at a time; lookups carry on meanwhile
let installing: Promise<unknown> = Promise.resolve();

async function handle(request: Request): Promise<unknown> {
  const store = await open();
  switch (request.op) {
    case "lookup": {
      const here = store.open.get(request.lang);
      if (!here) return { entries: [], inflections: [], missing_dictionary: true } satisfies LookupResult;
      return lookupWord(here.db, request.lang, request.forms, request.reading);
    }
    case "list":
      return [...store.open.values()].flatMap(({ db }) => listDictionaries(db)) satisfies InstalledDictionary[];
    case "remove": {
      const here = store.open.get(request.lang);
      if (!here) return 0;
      store.open.delete(request.lang);
      discard(store, here.file, here.db);
      return 1;
    }
    case "install": {
      const run = installing.then(() => install(store, request));
      installing = run.catch(() => undefined);
      return run;
    }
    case "texts": {
      const run = onText.then(() => onTexts(store, request.ask));
      onText = run.catch(() => undefined);
      return run;
    }
  }
}

scope.onmessage = (event) => {
  const request = event.data;
  handle(request).then(
    (result) => scope.postMessage({ id: request.id, ok: true, result }),
    (error: unknown) => scope.postMessage({ id: request.id, ok: false, error: error instanceof Error ? error.message : String(error) }),
  );
};
