// E-books, PDFs, text files and manga added on the phone itself (docs/PEERS.md), as the computer adds them
// (backend/app/services/reading.py): a file's name in the library starts with its hash, so the same book added on two
// devices is one book. Where things are:
//
//   the file      on the device's disk (library-files.ts), under the path the computer would give it
//   its text      on the disk too, with the index to search it (textstore.ts); made again from the file if it's lost.
//                 Where the browser gives the app no disk, in your data, as an article's is
//   its words     counted a little at a time in the background (content-routes.ts), into your data
import { getItem } from "./api.ts";
import { analyseInSteps, chunksOf, pages } from "./content-routes.ts";
import type { LocalDb } from "./db.ts";
import { type Book, DocumentError, parseText } from "./documents.ts";
import { epubCover, MAX_CHARS, parseEpub, TOO_LONG } from "./epub.ts";
import { setAdding, setCounting } from "./import-progress.ts";
import { texts } from "./langstore.ts";
import { disk, DiskError, inLibrary, needRoom } from "./library-files.ts";
import { addVolumes, applyCorrections, MangaError, volumeFile, volumeHere } from "./manga.ts";
import { LocalApiError, NotHere, requireLanguage, route } from "./router.ts";
import { type Chunk, onDisk, type PagedChunk } from "./textstore.ts";
import { ZipError } from "./zip.ts";

const MB = 1024 * 1024;
const MAX_FILE = 80 * MB; // as the computer
const MAX_TEXT = 1_000_000; // a .txt file's text is in your data and syncs: kept smaller than a book
const IN_MEMORY = 1_500_000; // the longest book kept in your data, where there is no disk
const SHORT = 60_000; // counted before the import ends; longer ones in the background

// ------------------------------------------------------------------------------------------------ names

export const hex = (bytes: ArrayBuffer) => Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");

/** The name a file is stored under (services/reading.py store_upload): ten letters of its hash, then its own name. */
export async function storedName(name: string, bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const hash = hex(await crypto.subtle.digest("SHA-256", bytes)).slice(0, 10);
  let own = name.split(/[\\/]/).pop() ?? "";
  if (own.startsWith(`${hash}_`)) own = own.slice(11); // it comes from another device's library
  const safe = [...own].filter((c) => /[\p{L}\p{N}._\- ]/u.test(c)).slice(0, 120).join("");
  return `${hash}_${safe || "upload"}`;
}

const suffixOf = (name: string) => (name.includes(".") ? name.split(".").pop()!.toLowerCase() : "");

/** A book's paragraphs as the computer numbers them (services/reading.py): "s3:p0|Chapter title". */
export function chunksFrom(book: Book): Chunk[] {
  const out: Chunk[] = [];
  book.sections.forEach((section, s) =>
    section.paragraphs.forEach((text, p) =>
      out.push({ seq: out.length, locator: `s${s}:p${p}${p === 0 && section.title ? `|${section.title.slice(0, 80)}` : ""}`, text }),
    ),
  );
  return out;
}

/** The same with the reader's page each is on, for the search to open at. */
export function withPages(chunks: Chunk[]): PagedChunk[] {
  const all = pages(chunks);
  let at = 0;
  return chunks.map((chunk) => {
    while (all[at].end < chunk.seq) at++;
    return { ...chunk, page: all[at].n };
  });
}

// ------------------------------------------------------------------------------------------------ reading a book's text

const recent = new Map<string, Chunk[]>(); // the last books opened, so turning a page needn't read them again
const remember = (gid: string, chunks: Chunk[]) => {
  recent.delete(gid);
  recent.set(gid, chunks);
  if (recent.size > 2) recent.delete(recent.keys().next().value!);
  return chunks;
};
const opening = new Map<string, Promise<Chunk[] | null>>();

type BookRow = { type: string; gid: string; local_path: string | null; language_code: string; title: string };
const rowOf = (db: LocalDb, itemId: number) =>
  db.get<BookRow>("SELECT type, gid, local_path, language_code, title FROM content_items WHERE id = ?", [itemId]);
const inData = (db: LocalDb, itemId: number) => db.value("SELECT 1 FROM content_chunks WHERE content_item_id = ? LIMIT 1", [itemId]) !== null;

const readBook = (kind: string, file: Blob, name: string, bytes: Uint8Array<ArrayBuffer> | null, progress?: (done: number) => void): Promise<Book> =>
  kind === "epub" ? parseEpub(file, name, progress)
    : import("./pdf.ts").then(async ({ parsePdf }) => parsePdf(bytes ?? new Uint8Array(await file.arrayBuffer()), name, progress));

/** A book's paragraphs from the disk; null when it isn't a book kept there (or isn't on this phone). */
async function bookText(db: LocalDb, itemId: number): Promise<Chunk[] | null> {
  const row = rowOf(db, itemId);
  if (!row || (row.type !== "epub" && row.type !== "pdf") || inData(db, itemId)) return null;
  const known = recent.get(row.gid);
  if (known) return remember(row.gid, known);
  let job = opening.get(row.gid);
  if (!job) {
    job = (async () => {
      const store = texts();
      const kept = await store?.read(row.gid).catch(() => null);
      if (kept?.length) return remember(row.gid, kept);
      // the text is gone (or a backup was put back): from the book's file again
      const file = inLibrary(row.local_path) ? await disk()?.read(row.local_path) : null;
      if (!file) return null;
      const chunks = chunksFrom(await readBook(row.type, file, row.title, null));
      await store?.put(row.gid, "file", true, withPages(chunks)).catch(() => undefined);
      return remember(row.gid, chunks);
    })().finally(() => opening.delete(row.gid));
    opening.set(row.gid, job);
  }
  return job;
}

onDisk.book = async (db, itemId, ctx) => {
  let chunks: Chunk[] | null;
  try {
    chunks = await bookText(db, itemId);
  } catch (error) {
    if (!ctx) return null; // work in the background goes on with the next one
    throw said(error);
  }
  const type = db.value("SELECT type FROM content_items WHERE id = ?", [itemId]);
  if (chunks) {
    // its words weren't counted to the end (the app was closed meanwhile)
    if (ctx && db.value("SELECT 1 FROM content_analysis WHERE content_item_id = ?", [itemId]) === null) void countItem(db, itemId, ctx.live);
  } else if (ctx?.alone && (type === "epub" || type === "pdf") && !inData(db, itemId)) {
    throw new LocalApiError(404, "This book's file isn't on this phone. Add the file again to go on reading: your place is kept.");
  }
  return chunks;
};

/** Whether this phone has the book (or manga volume) itself, not only its line in the library. */
export async function bookHere(db: LocalDb, itemId: number): Promise<boolean> {
  const row = rowOf(db, itemId);
  if (!row) return false;
  if (row.type === "manga_volume") return volumeHere(db, itemId);
  if (inData(db, itemId) || recent.has(row.gid)) return true;
  if (inLibrary(row.local_path) && (await disk()?.read(row.local_path))) return true;
  return Boolean((await texts()?.list().catch(() => []))?.some((t) => t.gid === row.gid && t.kept));
}

// ------------------------------------------------------------------------------------------------ counting its words

const counting = new Map<number, Promise<void>>();
const dropped = new Set<number>(); // deleted while they were being counted
let last: Promise<unknown> = Promise.resolve();

/** Count an item's words in the background, one item after another. The screens look again when it's done. */
export function countItem(db: LocalDb, itemId: number, live: () => boolean = () => true): Promise<void> {
  let job = counting.get(itemId);
  if (!job) {
    const wanted = () => live() && !dropped.has(itemId);
    dropped.delete(itemId);
    setCounting(itemId, 0);
    job = last
      .then(async () => {
        if (!wanted()) return;
        const chunks = (await bookText(db, itemId)) ?? chunksOf(db, itemId);
        await analyseInSteps(db, itemId, chunks.map((c) => c.text), wanted, (done) => setCounting(itemId, done));
      })
      .catch((error: unknown) => console.warn("counting a text's words didn't work:", error))
      .finally(() => {
        counting.delete(itemId);
        setCounting(itemId, null);
        if (typeof window !== "undefined") window.dispatchEvent(new Event("lingo:data-changed"));
      });
    counting.set(itemId, job);
    last = job;
  }
  return job;
}

// ------------------------------------------------------------------------------------------------ adding a file

let turn: Promise<unknown> = Promise.resolve();
/** One import at a time: each may hold a whole file in memory. */
function inTurn<T>(work: () => Promise<T>): Promise<T> {
  const run = turn.then(work);
  turn = run.catch(() => undefined);
  return run.finally(() => setAdding(null));
}

/** What went wrong with a file, in a sentence for the screen. */
function said(error: unknown): unknown {
  if (error instanceof DiskError) return new LocalApiError(507, error.message);
  if (!(error instanceof DocumentError || error instanceof MangaError || error instanceof ZipError)) return error;
  const message = error.message;
  return new LocalApiError(422, message[0].toUpperCase() + message.slice(1) + (/[.!?]$/.test(message) ? "" : "."));
}

/** Back on the shelf, where it was left off (it had been deleted from this phone, or is on another device). */
const backOnShelf = (db: LocalDb, itemId: number) =>
  db.run(
    "UPDATE content_items SET status = CASE WHEN progress >= 0.98 THEN 'finished' WHEN progress > 0 THEN 'in_progress' ELSE 'library' END " +
      "WHERE id = ? AND status IN ('archived', 'dismissed', 'candidate')",
    [itemId],
  );

const putInData = (db: LocalDb, itemId: number, chunks: Chunk[]) => {
  db.run("DELETE FROM content_chunks WHERE content_item_id = ?", [itemId]);
  db.insertMany("INSERT INTO content_chunks (content_item_id, seq, locator, text) VALUES (?, ?, ?, ?)", chunks.map((c) => [itemId, c.seq, c.locator, c.text]));
};

async function addBook(db: LocalDb, lang: string, name: string, file: Blob, into: number | null, live?: () => boolean): Promise<number> {
  const kind = suffixOf(name);
  if (!["epub", "pdf", "txt"].includes(kind)) {
    throw new LocalApiError(422, /^(mobi|azw3?|kfx)$/.test(kind) ? "Kindle books can't be opened. Choose an .epub, .pdf or .txt file." : "Choose an .epub, .pdf or .txt file.");
  }
  if (file.size > MAX_FILE) throw new LocalApiError(413, "Files up to 80 MB are supported.");
  const title = name.split(/[\\/]/).pop()!.replace(/\.[^.]*$/, "") || "Book";
  const step = (done: number) => setAdding({ name: title, step: "Reading the file", done });
  step(0);
  const bytes = new Uint8Array(await file.arrayBuffer());
  const external = await storedName(name, bytes);
  // the same file under another name is the same book
  const known = into ?? db.value<number>("SELECT id FROM content_items WHERE source = 'upload' AND substr(external_id, 1, 11) = ? ORDER BY id LIMIT 1", [external.slice(0, 11)]);
  if (known !== null && (await bookHere(db, known))) {
    backOnShelf(db, known);
    return known;
  }
  const [language, gid, itsName] = known !== null
    ? db.rows("SELECT language_code, gid, external_id FROM content_items WHERE id = ?", [known])[0].map((v) => String(v ?? external))
    : [lang, String(db.value("SELECT 'x' || lower(hex('upload|' || ?))", [external])), external];
  const book: Book = kind === "txt"
    ? { title, author: null, sections: [{ title: null, paragraphs: parseText(title, new TextDecoder().decode(bytes)).paragraphs }] }
    : await readBook(kind, file, title, bytes, step);
  const chunks = chunksFrom(book);
  const characters = chunks.reduce((n, c) => n + c.text.length, 0);
  if (characters > MAX_CHARS) throw new LocalApiError(413, TOO_LONG);
  if (kind === "txt" && characters > MAX_TEXT) throw new LocalApiError(413, "That text is too long: up to a million characters. An .epub book can be longer.");

  setAdding({ name: title, step: "Saving", done: null });
  const where = disk();
  const store = texts();
  const path = kind === "txt" || !where ? null : `library/books/${language}/${itsName.replace(/[\\/]/g, "")}`;
  if (path) {
    await needRoom(file.size + characters * 6);
    await where!.write(path, file);
  }
  let inStore = false;
  try {
    if (path && store) {
      inStore = await store.put(gid, "file", true, withPages(chunks)).then(() => true, () => false);
      if (inStore) remember(gid, chunks);
    }
    if (!inStore && kind !== "txt" && characters > IN_MEMORY) throw new LocalApiError(507, "This book is too long to keep here: this device gives the app no storage of its own.");
    const id = db.tx(() => {
      const itemId = known ?? db.run(
        "INSERT INTO content_items (language_code, type, title, creator, origin, status, source, external_id, local_path, page_count) " +
          "VALUES (?, ?, ?, ?, 'user_added', 'library', 'upload', ?, ?, ?)",
        [language, kind === "txt" ? "text" : kind, book.title.slice(0, 300), book.author?.slice(0, 300) ?? null, external, path, book.sections.length],
      ).lastId;
      if (known !== null && path) db.run("UPDATE content_items SET local_path = ? WHERE id = ?", [path, known]);
      if (!inStore) putInData(db, itemId, chunks);
      return itemId;
    });
    backOnShelf(db, id);
    const counted = countItem(db, id, live);
    if (characters <= SHORT) await counted;
    return id;
  } catch (error) {
    if (path) await where!.remove(path);
    if (inStore) await store!.drop([gid]).catch(() => undefined);
    recent.delete(gid);
    throw error;
  }
}

/** A book's file, or a manga volume put together as a .cbz, as it's kept on this phone; null when it isn't here. A
 * large one stays on the disk until it's read. */
export async function bookBlob(itemId: number, from?: LocalDb): Promise<{ name: string; blob: Blob } | null> {
  const db = from ?? (await (await import("./phone.ts")).open());
  const row = rowOf(db, itemId);
  if (!row) return null;
  if (row.type === "manga_volume") return volumeFile(db, itemId);
  const blob = inLibrary(row.local_path) ? await disk()?.read(row.local_path) : null;
  return blob ? { name: row.local_path!.split("/").pop()!.replace(/^[0-9a-f]{10}_/, ""), blob } : null;
}

/** The same, read into memory. */
export async function bookFile(itemId: number, from?: LocalDb): Promise<{ name: string; bytes: Uint8Array<ArrayBuffer> } | null> {
  const found = await bookBlob(itemId, from);
  return found && { name: found.name, bytes: new Uint8Array(await found.blob.arrayBuffer()) };
}

/** Add a book's file (.epub, .pdf, .txt), or a manga volume's (.zip, .cbz), whoever gives it. The item it belongs to
 * is found by what's in it; `into` names it when that's known (its line in the library came first, with a sync).
 * Returns the item. */
export function importBookFile(
  db: LocalDb, lang: string, name: string, data: Uint8Array | Blob, into: number | null = null, live?: () => boolean,
): Promise<number> {
  const file = data instanceof Blob ? data : new Blob([data as Uint8Array<ArrayBuffer>]);
  return inTurn(async () => {
    try {
      if (!["zip", "cbz"].includes(suffixOf(name))) return await addBook(db, lang, name, file, into, live);
      const [first] = await addVolumes(db, lang, [new File([file], name)], into);
      if (first?.item_id === undefined) throw new LocalApiError(422, first?.status ?? "No manga pages found in that file.");
      void countItem(db, first.item_id, live);
      return first.item_id;
    } catch (error) {
      throw said(error);
    }
  });
}

// ------------------------------------------------------------------------------------------------ the routes

const filesIn = (body: Record<string, unknown> | null) => Object.values(body ?? {}).filter((v): v is File => v instanceof File);

route("POST", /^\/api\/content\/upload$/, async (db, _m, _q, body, ctx) => {
  const lang = requireLanguage(db, String(body?.lang ?? ""));
  const [file] = filesIn(body);
  if (!file) throw new LocalApiError(422, "Choose a file.");
  if (["zip", "cbz"].includes(suffixOf(file.name))) throw new LocalApiError(422, "Choose an .epub, .pdf or .txt file. Manga volumes are added on the Manga page.");
  const id = await importBookFile(db, lang, file.name, file, null, ctx.live);
  return { ...getItem(db, id), analysing_in_background: counting.has(id) };
}, "offline");

route("POST", /^\/api\/manga\/upload$/, async (db, _m, _q, body, ctx) => {
  const lang = requireLanguage(db, String(body?.lang ?? "ja"));
  const files = filesIn(body);
  if (!files.length) throw new LocalApiError(422, "Choose a file.");
  const results = await inTurn(() => addVolumes(db, lang, files)).catch((error: unknown) => {
    throw said(error);
  });
  for (const result of results) if (result.item_id !== undefined && result.status.startsWith("imported")) void countItem(db, result.item_id, ctx.live);
  for (const result of results) if (result.item_id !== undefined) backOnShelf(db, result.item_id);
  return { folder: "", results, imported: results.filter((r) => r.status.startsWith("imported")).length };
}, "offline");

/** Delete a book or volume from this phone: its file, text and pictures go, and it leaves the shelf. The words you
 * learned from it and the time you read stay, and adding the file again brings it back where you were. */
route("DELETE", /^\/api\/content\/(\d+)$/, async (db, m) => {
  const id = Number(m[1]);
  const row = rowOf(db, id);
  if (!row) throw new LocalApiError(404, "no such item");
  if (!["epub", "pdf", "manga_volume", "text", "article"].includes(row.type)) throw new LocalApiError(422, "only what you read can be deleted here");
  dropped.add(id);
  await counting.get(id);
  db.tx(() => {
    // (a pasted text or an article is small, and its paragraphs sync: only taken off the shelf)
    if (row.type !== "text" && row.type !== "article") {
      db.run("DELETE FROM manga_pages WHERE content_item_id = ?", [id]);
      db.run("DELETE FROM content_chunks WHERE content_item_id = ?", [id]);
    }
    db.run("UPDATE content_items SET status = 'archived' WHERE id = ?", [id]);
  });
  recent.delete(row.gid);
  await texts()?.drop([row.gid]).catch(() => undefined);
  if (inLibrary(row.local_path)) await disk()?.remove(row.local_path);
  await (await import("./file-sync.ts")).dropFile(db, id); // nor fetched from another device again
  return { deleted: true };
}, "offline");

/** An e-book's cover, out of its file. */
route("GET", /^\/api\/content\/(\d+)\/cover$/, async (db, m) => {
  const row = rowOf(db, Number(m[1]));
  const file = row?.type === "epub" && inLibrary(row.local_path) ? await disk()?.read(row.local_path) : null;
  if (!file) throw new NotHere();
  const cover = await epubCover(file).catch(() => null);
  if (!cover) throw new LocalApiError(404, "this book has no cover picture");
  return cover;
}, "offline");

/** After changes came in from another device: your corrections to manga text go over the volumes here. */
export function applyArrivals(db: LocalDb, live?: () => boolean): void {
  for (const id of applyCorrections(db)) void countItem(db, id, live);
}

/** Books whose words weren't counted to the end (the app was closed meanwhile), in the background. */
export function countWaiting(db: LocalDb, lang: string, live?: () => boolean): void {
  const waiting = db.rows(
    "SELECT ci.id FROM content_items ci WHERE ci.language_code = ? AND ci.type IN ('epub', 'pdf', 'manga_volume') " +
      "AND (ci.local_path IS NOT NULL OR EXISTS (SELECT 1 FROM content_chunks c WHERE c.content_item_id = ci.id)) AND ci.status <> 'archived' AND ci.analysis_status <> 'no_text' AND NOT EXISTS (SELECT 1 FROM content_analysis a WHERE a.content_item_id = ci.id)",
    [lang],
  );
  for (const [id] of waiting) void bookHere(db, Number(id)).then((here) => (here ? countItem(db, Number(id), live) : undefined));
}
