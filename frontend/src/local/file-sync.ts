// Whole files between this phone and your other devices (docs/PEERS.md, phase F), the phone's side of
// backend/app/sync/blobs.py, which says how it works: the change log lists files by SHA-256 and size (content_files),
// a device that has one gives it in pieces, and it's used only when its bytes make the hash.
//
// The phone lists the books and volumes added on it and gives them to a computer that lacks them. It fetches by itself
// only what is small: transcripts, and the text read in a volume whose pages are here. A book or volume comes when you
// ask for it ("keep on this phone"). What's half here stays on its disk and goes on where it stopped.
import { hex } from "./books.ts";
import type { LocalDb } from "./db.ts";
import { analyseItem, saveTranscript } from "./content-routes.ts";
import { disk } from "./library-files.ts";
import { LocalApiError, pyJson, putSetting, setting } from "./router.ts";
import { hashOf } from "./sha256.ts";
import { setTransfer } from "./transfers.ts";
import type { Folder } from "../sync/folder.ts";
import { b64d, toBase64 } from "../sync/crypto.ts";

const MB = 1024 * 1024;
export const CHUNK = MB;
const KEEP = "sync.files.keep"; // the items (by global id) whose file is to be kept here: this phone only
const PARTS = "sync.files.parts"; // {hash: the sizes of the pieces here}
const REFUSED = "sync.files.refused"; // {hash: why}: arrived whole but unusable
const LIMITS: Record<string, number> = { book: 1024 * MB, transcript: 20 * MB, mokuro: 100 * MB };
const BY_ITSELF = 60; // small files fetched in one go
const MOBILE_DATA = 5 * MB; // more than this waits for the Wi-Fi, unless you asked
const SHA = /^[0-9a-f]{64}$/;

export class FileError extends Error {}

interface Listed {
  item: number;
  gid: string;
  role: string;
  sha: string;
  bytes: number;
  name: string;
}

const listed = (db: LocalDb, where: string, params: unknown[] = []): Listed[] =>
  db.rows(
    "SELECT f.content_item_id, ci.gid, f.role, f.sha256, f.bytes, f.name FROM content_files f JOIN content_items ci ON ci.id = f.content_item_id " +
      `WHERE ${where} ORDER BY f.bytes`,
    params,
  ).map(([item, gid, role, sha, bytes, name]) => ({
    item: Number(item), gid: String(gid), role: String(role), sha: String(sha), bytes: Number(bytes), name: String(name),
  })).filter((f) => SHA.test(f.sha) && f.bytes > 0 && f.bytes <= (LIMITS[f.role] ?? 0));

const books = () => import("./books.ts");

// ------------------------------------------------------------------ what this phone has

const missingHere = new Set<string>(); // items looked at since the app opened: their file isn't on this phone

/** List the books and volumes on this phone that the log doesn't name yet. Each is read once, a little at a time. */
export async function listOwnFiles(db: LocalDb): Promise<number> {
  const { bookBlob } = await books();
  let count = 0;
  const rows = db.rows(
    "SELECT ci.id, ci.gid FROM content_items ci WHERE ci.type IN ('epub', 'pdf', 'manga_volume') AND ci.local_path IS NOT NULL " +
      "AND NOT EXISTS (SELECT 1 FROM content_files f WHERE f.content_item_id = ci.id AND f.role = 'book')",
  );
  for (const [id, gid] of rows) {
    if (missingHere.has(String(gid))) continue;
    const found = await bookBlob(Number(id), db).catch(() => null);
    if (!found || !found.blob.size || found.blob.size > LIMITS.book) {
      missingHere.add(String(gid));
      continue;
    }
    db.run(
      "INSERT INTO content_files (content_item_id, role, sha256, bytes, name, listed_at) VALUES (?, 'book', ?, ?, ?, ?) ON CONFLICT DO NOTHING",
      [id, await hashOf(found.blob), found.blob.size, found.name.slice(0, 200), new Date().toISOString()],
    );
    count++;
  }
  return count;
}

/** The file with this hash, if the log names it and it's here just so. */
async function ownFile(db: LocalDb, sha: string): Promise<{ item: number; blob: Blob } | null> {
  const { bookBlob } = await books();
  for (const file of listed(db, "f.sha256 = ? AND f.role = 'book'", [sha])) {
    const found = await bookBlob(file.item, db).catch(() => null);
    if (found && found.blob.size === file.bytes && (await hashOf(found.blob)) === sha) return { item: file.item, blob: found.blob };
  }
  return null;
}

// ------------------------------------------------------------------ what it lacks

const kept = (db: LocalDb) => new Set(setting<string[]>(db, KEEP, []));

export function keepFile(db: LocalDb, itemId: number, keep: boolean): void {
  const gid = db.value<string>("SELECT gid FROM content_items WHERE id = ?", [itemId]);
  if (gid === null) throw new LocalApiError(404, "no such item");
  const all = kept(db);
  if (keep) {
    all.add(gid);
    db.run("UPDATE content_items SET status = 'library' WHERE id = ? AND status = 'archived'", [itemId]); // deleted here before
    const refused = setting<Record<string, string>>(db, REFUSED, {});
    for (const f of listed(db, "f.content_item_id = ?", [itemId])) delete refused[f.sha]; // asked again: tried again
    putSetting(db, REFUSED, refused);
  } else all.delete(gid);
  putSetting(db, KEEP, [...all]);
}

/** Not wanted here any more: what arrived so far goes too. */
export async function dropFile(db: LocalDb, itemId: number): Promise<void> {
  keepFile(db, itemId, false);
  for (const f of listed(db, "f.content_item_id = ? AND f.role = 'book'", [itemId])) await forgetPieces(db, f.sha);
}

export interface FileState {
  /** the book or volume itself is on this phone */
  here: boolean;
  /** another device has it: how large it is */
  file: { name: string; bytes: number } | null;
  keep: boolean;
  /** how much of it arrived */
  received: number;
  error: string | null;
}

export async function fileState(db: LocalDb, itemId: number): Promise<FileState> {
  const gid = db.value<string>("SELECT gid FROM content_items WHERE id = ?", [itemId]);
  if (gid === null) throw new LocalApiError(404, "no such item");
  const file = listed(db, "f.content_item_id = ? AND f.role = 'book'", [itemId])[0];
  return {
    here: await (await books()).bookHere(db, itemId),
    file: file ? { name: file.name, bytes: file.bytes } : null,
    keep: kept(db).has(gid) && db.value("SELECT status FROM content_items WHERE id = ?", [itemId]) !== "archived",
    received: file ? receivedOf(db, file.sha) : 0,
    error: file ? (setting<Record<string, string>>(db, REFUSED, {})[file.sha] ?? null) : null,
  };
}

/** The files to fetch: results first (they're small), then the books you want kept here. */
export async function wantedFiles(db: LocalDb): Promise<Listed[]> {
  const refused = setting<Record<string, string>>(db, REFUSED, {});
  const results = listed(
    db,
    "(f.role = 'transcript' AND NOT EXISTS (SELECT 1 FROM transcripts t WHERE t.content_item_id = ci.id)) " +
      "OR (f.role = 'mokuro' AND EXISTS (SELECT 1 FROM manga_pages p WHERE p.content_item_id = ci.id) AND NOT EXISTS " +
      "(SELECT 1 FROM manga_pages p JOIN manga_text_blocks b ON b.page_id = p.id WHERE p.content_item_id = ci.id))",
  ).slice(0, BY_ITSELF);
  const wanted = kept(db);
  const { bookHere } = await books();
  const whole: Listed[] = [];
  if (wanted.size) {
    for (const file of listed(db, "f.role = 'book' AND ci.status <> 'archived'")) if (wanted.has(file.gid) && !(await bookHere(db, file.item))) whole.push(file);
  }
  return [...results, ...whole].filter((f) => !(f.sha in refused));
}

// ------------------------------------------------------------------ pieces arriving

const memory = new Map<string, Blob>(); // where the browser gives the app no disk
const piece = (sha: string, n: number) => `blobs/${sha}/${n}`;
const parts = (db: LocalDb) => setting<Record<string, number[]>>(db, PARTS, {});
const receivedOf = (db: LocalDb, sha: string) => (parts(db)[sha] ?? []).reduce((n, size) => n + size, 0);

async function readPiece(sha: string, n: number): Promise<Blob | null> {
  return memory.get(piece(sha, n)) ?? (await disk()?.read(piece(sha, n))) ?? null;
}

async function forgetPieces(db: LocalDb, sha: string): Promise<void> {
  const all = parts(db);
  for (let n = 0; n < (all[sha]?.length ?? 0); n++) memory.delete(piece(sha, n));
  await disk()?.remove(`blobs/${sha}`);
  if (sha in all) {
    delete all[sha];
    putSetting(db, PARTS, all);
  }
}

/** Keep the next bytes of a wanted file; once it's whole, check it and put it where it belongs. Returns whether it is. */
export async function takeBytes(db: LocalDb, file: Listed, offset: number, data: Uint8Array<ArrayBuffer>, live?: () => boolean): Promise<boolean> {
  const all = parts(db);
  const sizes = all[file.sha] ?? [];
  const here = sizes.reduce((n, size) => n + size, 0);
  if (offset !== here) return false;
  if (!data.length || here + data.length > file.bytes) {
    await forgetPieces(db, file.sha);
    throw new FileError("The file isn't the size it's listed with.");
  }
  const where = disk();
  if (!sizes.length && where) {
    const free = await where.free();
    if (free !== null && free < file.bytes * 2.1 + 50 * MB) throw new FileError("There isn't enough space on this phone for the file. Make some room and sync again.");
  }
  const name = piece(file.sha, sizes.length);
  if (where) await where.write(name, data);
  else memory.set(name, new Blob([data]));
  all[file.sha] = [...sizes, data.length];
  putSetting(db, PARTS, all);
  if (here + data.length < file.bytes) return false;

  const pieces: Blob[] = [];
  for (let n = 0; n < all[file.sha].length; n++) {
    const blob = await readPiece(file.sha, n);
    if (blob) pieces.push(blob);
  }
  const whole = new Blob(pieces);
  try {
    // (a piece lost from the disk, too: it starts again)
    if ((await hashOf(whole)) !== file.sha) throw new FileError("The file arrived damaged: it starts again next time.");
    if (live && !live()) return false;
    try {
      await install(db, file, whole, live);
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      if (!/space|room/i.test(why)) putSetting(db, REFUSED, { ...setting<Record<string, string>>(db, REFUSED, {}), [file.sha]: `The file couldn't be read: ${why}`.slice(0, 300) });
      throw new FileError(why);
    }
  } finally {
    await forgetPieces(db, file.sha);
  }
  return true;
}

async function install(db: LocalDb, file: Listed, whole: Blob, live?: () => boolean): Promise<void> {
  const lang = String(db.value("SELECT language_code FROM content_items WHERE id = ?", [file.item]));
  if (file.role === "book") {
    const type = db.value("SELECT type FROM content_items WHERE id = ?", [file.item]);
    await (await books()).importBookFile(db, lang, type === "manga_volume" ? "volume.cbz" : file.name, whole, file.item, live);
    return;
  }
  const data = JSON.parse(await whole.text()) as Record<string, unknown>;
  if (file.role === "transcript") {
    if (data.format !== "lingo-transcript" || data.version !== 1) throw new FileError("not a transcript this version can read");
    const cues = (data.cues as [number, number, string][]).map(([start, end, text]) => ({ start_ms: Math.trunc(Number(start)), end_ms: Math.trunc(Number(end)), text: String(text) }));
    if (!cues.length || cues.some((c) => !Number.isFinite(c.start_ms) || !Number.isFinite(c.end_ms))) throw new FileError("not a transcript this version can read");
    const kind = ["manual", "auto_caption", "whisper", "user_file"].includes(String(data.kind)) ? String(data.kind) : "user_file";
    db.tx(() => {
      saveTranscript(db, file.item, lang, { auto: false }, cues, kind === "whisper" ? "whisper" : "json");
      db.run("UPDATE transcripts SET kind = ? WHERE content_item_id = ?", [kind, file.item]);
      // a level the computer worked out stands; what it hasn't measured is measured here
      if (db.value("SELECT 1 FROM content_scores WHERE content_item_id = ?", [file.item]) === null) analyseItem(db, file.item);
    });
  } else if (file.role === "mokuro") {
    const { addText } = await import("./manga-text.ts");
    await addText(db, file.item, data);
    void (await books()).countItem(db, file.item, live);
  }
}

// ------------------------------------------------------------------ over the encrypted channel

type Call = <T>(path: string, message: Record<string, unknown>, timeoutMs: number) => Promise<T>;
const WAIT = 60_000;

/** Send the computer the files it lacks, and fetch what this phone wants. A connection that goes stops it where it is;
 * trouble with one file leaves the others be. Returns how many files moved. */
export async function moveFiles(db: LocalDb, call: Call, { mobileData = false, live = () => true }: { mobileData?: boolean; live?: () => boolean } = {}): Promise<{ sent: number; fetched: number; problems: string[] }> {
  const out = { sent: 0, fetched: 0, problems: [] as string[] };
  let asked: { files: { sha256: string; bytes: number; have: number }[] };
  try {
    asked = await call("/sync/blobs/want", {}, WAIT);
  } catch (error) {
    if ((error as { status?: number }).status === 404) return out; // a computer not updated yet
    throw error;
  }
  for (const file of await wantedFiles(db)) {
    if (file.role !== "book" && mobileData && file.bytes > MOBILE_DATA) continue;
    try {
      for (let whole = false; !whole && live(); ) {
        const offset = receivedOf(db, file.sha);
        setTransfer(file.item, { done: offset / file.bytes, direction: "here" });
        const got = await call<{ b64?: string; bytes?: number; error?: string }>("/sync/blobs/get", { sha256: file.sha, offset }, WAIT);
        if (got.error || got.b64 === undefined || got.bytes !== file.bytes) throw new FileError(got.error ?? "The file isn't the size it's listed with.");
        whole = await takeBytes(db, file, offset, b64d(got.b64), live);
        if (whole) out.fetched++;
      }
    } catch (error) {
      if (!(error instanceof FileError)) throw error;
      out.problems.push(error.message);
    } finally {
      setTransfer(file.item, null);
    }
  }
  for (const want of asked.files) {
    if (!live() || (mobileData && want.bytes > MOBILE_DATA) || !SHA.test(want.sha256)) continue;
    const own = await ownFile(db, want.sha256);
    if (!own || own.blob.size !== want.bytes) continue;
    try {
      for (let at = want.have, done = false; !done && live(); ) {
        setTransfer(own.item, { done: at / want.bytes, direction: "away" });
        const data = new Uint8Array(await own.blob.slice(at, at + CHUNK).arrayBuffer());
        const answer = await call<{ received?: number; done?: boolean; error?: string }>("/sync/blobs/put", { sha256: want.sha256, offset: at, b64: toBase64(data) }, WAIT * 3);
        if (answer.error) throw new FileError(answer.error);
        done = Boolean(answer.done);
        if (done) out.sent++;
        else if (answer.received === at) throw new FileError("The computer couldn't keep the file.");
        else at = Number(answer.received);
      }
    } catch (error) {
      if (!(error instanceof FileError)) throw error;
      out.problems.push(error.message);
    } finally {
      setTransfer(own.item, null);
    }
  }
  return out;
}

// ------------------------------------------------------------------ through a shared folder (blobs.py sync_folder)

const ROOT = "lingo-sync";
const PART = 4 * MB;
const FOLDER_LIMIT = 300 * MB;
const FOLDER_PER_SYNC = 64 * MB;
const PART_NAME = /^([0-9a-f]{64})\.(\d{5})$/;
const PLAIN = new TextEncoder();

/** One device's files/ folder: how things in it are named and sealed. */
class Shelf {
  private keys: { seal: CryptoKey; name: CryptoKey } | null = null;
  readonly folder: Folder;
  readonly at: string;
  constructor(folder: Folder, at: string) {
    this.folder = folder;
    this.at = at;
  }

  async open(passphrase: string | null): Promise<this> {
    if (!passphrase) return this;
    const salt = new Uint8Array(await this.folder.read(`${this.at}/salt`));
    const base = await crypto.subtle.importKey("raw", PLAIN.encode(passphrase), "PBKDF2", false, ["deriveBits"]);
    const bits = new Uint8Array(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: 210_000 }, base, 512));
    this.keys = {
      seal: await crypto.subtle.importKey("raw", bits.slice(0, 32), "AES-GCM", false, ["encrypt", "decrypt"]),
      name: await crypto.subtle.importKey("raw", bits.slice(32), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]),
    };
    return this;
  }

  async name(sha: string): Promise<string> {
    return this.keys ? hex(await crypto.subtle.sign("HMAC", this.keys.name, PLAIN.encode(sha))) : sha;
  }

  async write(name: string, data: Uint8Array<ArrayBuffer>): Promise<void> {
    let out = data;
    if (this.keys) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: PLAIN.encode(name) }, this.keys.seal, data));
      out = new Uint8Array(12 + sealed.length);
      out.set(iv);
      out.set(sealed, 12);
    }
    await this.folder.write(`${this.at}/${name}`, out);
  }

  /** null when it isn't there, or not whole yet */
  async read(name: string): Promise<Uint8Array<ArrayBuffer> | null> {
    try {
      const data = new Uint8Array(await this.folder.read(`${this.at}/${name}`));
      if (!this.keys) return data;
      return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: data.slice(0, 12), additionalData: PLAIN.encode(name) }, this.keys.seal, data.slice(12)));
    } catch {
      return null;
    }
  }

  async wants(): Promise<string[]> {
    try {
      const list: unknown = JSON.parse(new TextDecoder().decode((await this.read("wants")) ?? PLAIN.encode("[]")));
      return Array.isArray(list) ? list.filter((s): s is string => typeof s === "string" && SHA.test(s)) : [];
    } catch {
      return [];
    }
  }
}

/** Take from the folder what this phone wants, say what it still wants, and put there what others want. */
export async function shareFiles(db: LocalDb, folder: Folder, me: string, passphrase: string | null, live?: () => boolean): Promise<{ files: number; parts_put: number }> {
  const names = async (dir: string) => (await folder.list(dir).catch(() => [])).map((f) => f.name);
  const mineAt = `${ROOT}/${me}/files`;
  const mineHas = new Set(await names(mineAt));
  if (!mineHas.has("salt")) await folder.write(`${mineAt}/salt`, crypto.getRandomValues(new Uint8Array(16)));
  const mine = await new Shelf(folder, mineAt).open(passphrase);
  const others: { shelf: Shelf; has: Set<string> }[] = [];
  for (const dir of await folder.list(ROOT)) {
    if (!dir.dir || dir.name === me || dir.name.startsWith(".")) continue;
    const at = `${ROOT}/${dir.name}/files`;
    const has = new Set(await names(at));
    if (has.has("salt")) others.push({ shelf: await new Shelf(folder, at).open(passphrase), has });
  }

  let files = 0;
  for (const want of await wantedFiles(db)) {
    let whole = false;
    for (const { shelf, has } of others) {
      const name = await shelf.name(want.sha);
      try {
        while (!whole) {
          const have = receivedOf(db, want.sha);
          const n = Math.floor(have / PART);
          const part = `${name}.${String(n).padStart(5, "0")}`;
          const data = has.has(part) ? await shelf.read(part) : null;
          if (!data || data.length !== Math.min(PART, want.bytes - n * PART)) break;
          whole = await takeBytes(db, want, have, data.slice(have % PART), live);
          if (live && !live()) return { files, parts_put: 0 };
        }
      } catch (error) {
        if (!(error instanceof FileError)) throw error;
        break; // noted; the others go on
      }
      if (whole) break;
    }
    if (whole) files++;
  }
  const still = (await wantedFiles(db)).filter((f) => f.bytes <= FOLDER_LIMIT).map((f) => f.sha).sort();
  const said = (await mine.wants()).sort();
  if (!mineHas.has("wants") || pyJson(said) !== pyJson(still)) await mine.write("wants", PLAIN.encode(pyJson(still)));

  let put = 0;
  let room = FOLDER_PER_SYNC;
  const asked = new Map<string, string>();
  for (const { shelf } of others) for (const sha of await shelf.wants()) asked.set(await mine.name(sha), sha);
  for (const [name, sha] of asked) {
    let given = false; // another device is giving it
    for (const { shelf, has } of others) given ||= has.has(`${await shelf.name(sha)}.00000`);
    const own = given || room <= 0 ? null : await ownFile(db, sha);
    if (!own || own.blob.size > FOLDER_LIMIT) continue;
    for (let n = 0; n * PART < own.blob.size && room > 0; n++) {
      const part = `${name}.${String(n).padStart(5, "0")}`;
      if (mineHas.has(part)) continue;
      const data = new Uint8Array(await own.blob.slice(n * PART, (n + 1) * PART).arrayBuffer());
      await mine.write(part, data);
      room -= data.length;
      put++;
    }
  }
  for (const name of mineHas) {
    const match = PART_NAME.exec(name);
    if (match && !asked.has(match[1])) await folder.remove(`${mineAt}/${name}`).catch(() => undefined);
  }
  return { files, parts_put: put };
}
