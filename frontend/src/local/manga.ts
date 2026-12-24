// Manga on the phone itself (docs/PEERS.md): volumes that already carry their text, as mokuro writes it (a .mokuro file
// beside the page pictures), added from a .zip or .cbz or from the files themselves. Ports of the computer's
// (backend/app/ingest/mokuro.py, services/manga.py): the same names and ids, so a volume added on both is one volume.
//
// The pictures are on the device's disk (library-files.ts), laid out as in the computer's library folder:
//   library/manga/<lang>/<series>/<volume-id>/volume.mokuro and volume/<page pictures>
// Where each bubble is and what it says is in your data, like the computer's.
import { getItem } from "./api.ts";
import type { LocalDb } from "./db.ts";
import { pause } from "./epub.ts";
import { LANGUAGE_CATALOG } from "../generated/languages.ts";
import { setAdding } from "./import-progress.ts";
import { texts } from "./langstore.ts";
import { disk, inLibrary, needRoom } from "./library-files.ts";
import { int, LocalApiError, NotHere, pyJson, route } from "./router.ts";
import { annotateSegments } from "./words.ts";
import { fileEntries, storedZip } from "./zip.ts";

export class MangaError extends Error {}

const GB = 1024 * 1024 * 1024;
const MAX_FILE = GB; // as the computer
const MAX_UNPACKED = 2 * GB;
const MAX_PICTURE = 60 * 1024 * 1024;
const MAX_TEXT = 100 * 1024 * 1024;
const MAX_PAGES = 3000;
const PICTURES: Record<string, string> = {
  jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp", gif: "image/gif", avif: "image/avif",
};

// ------------------------------------------------------------------------------------------------ files and volumes

/** A file inside a zip, or one that was picked. */
interface Source {
  path: string;
  size: number;
  read(): Promise<Uint8Array<ArrayBuffer>>;
}
interface Block {
  box: [number, number, number, number];
  vertical: boolean;
  font_size: number | null;
  lines: string[];
  lines_coords: unknown[];
}
interface Page {
  picture: Source;
  name: string; // the name it's stored under
  width: number | null;
  height: number | null;
  blocks: Block[] | null; // null: nobody has read this page's text yet
}
interface Volume {
  series: string;
  title: string;
  uid: string;
  pages: Page[];
  mokuro: Uint8Array<ArrayBuffer> | null; // the file as it came, when it's already the library's own
}

const baseName = (path: string) => path.split("/").pop()!;
const folderOf = (path: string) => path.split("/").slice(0, -1).join("/");
const suffixOf = (path: string) => (baseName(path).includes(".") ? baseName(path).split(".").pop()!.toLowerCase() : "");
const stemOf = (path: string) => baseName(path).replace(/\.[^.]*$/, "");
const isPicture = (path: string) => suffixOf(path) in PICTURES;

/** "page10" after "page9" (mokuro.py natural_key). */
export function naturalOrder(a: string, b: string): number {
  const [x, y] = [a, b].map((name) => name.split(/(\d+)/));
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    if (i % 2) {
      const difference = Number(x[i]) - Number(y[i]);
      if (difference) return difference;
    } else {
      const [p, q] = [x[i].toLowerCase(), y[i].toLowerCase()];
      if (p !== q) return p < q ? -1 : 1;
    }
  }
  return x.length - y.length;
}

/** Width and height from a picture's first bytes (PNG, JPEG, WebP, GIF), as mokuro.py image_size. */
export function pictureSize(bytes: Uint8Array): [number, number] | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const letters = (from: number, to: number) => String.fromCharCode(...bytes.subarray(from, to));
  if (bytes.length < 32) return null;
  if (letters(1, 4) === "PNG") return [view.getUint32(16), view.getUint32(20)];
  if (/^GIF8[79]a$/.test(letters(0, 6))) return [view.getUint16(6, true), view.getUint16(8, true)];
  if (letters(0, 4) === "RIFF" && letters(8, 12) === "WEBP") {
    const chunk = letters(12, 16);
    const three = (at: number) => bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16);
    if (chunk === "VP8X") return [three(24) + 1, three(27) + 1];
    if (chunk === "VP8 ") return [view.getUint16(26, true) & 0x3fff, view.getUint16(28, true) & 0x3fff];
    if (chunk === "VP8L") {
      const bits = view.getUint32(21, true);
      return [(bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1];
    }
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    let at = 2;
    while (at + 9 < bytes.length && bytes[at] === 0xff) {
      const marker = bytes[at + 1];
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        at += 2;
        continue;
      }
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return [view.getUint16(at + 7), view.getUint16(at + 5)];
      at += 2 + view.getUint16(at + 2);
    }
  }
  return null;
}

/** A name that stays inside the folder it's unpacked to; one that points elsewhere means the file is refused. */
function safePath(name: string): string {
  const path = name.replaceAll("\\", "/");
  if (path.startsWith("/") || /^[a-z]:/i.test(path) || path.split("/").includes("..")) throw new MangaError("this file has unsafe names in it, so it wasn't opened");
  return path.split("/").filter((part) => part && part !== ".").join("/");
}

function blocksOf(raw: unknown): Block[] {
  const out: Block[] = [];
  for (const b of (Array.isArray(raw) ? raw : []) as Record<string, unknown>[]) {
    const lines = (Array.isArray(b?.lines) ? b.lines : []).map(String).filter((line) => line.trim());
    const box = (Array.isArray(b?.box) ? b.box : [0, 0, 0, 0]).map(Number);
    if (!lines.length || box.length !== 4 || box.some((n) => !Number.isFinite(n))) continue;
    out.push({
      box: box as Block["box"], vertical: b.vertical === undefined ? true : Boolean(b.vertical), font_size: Number(b.font_size) || null, lines,
      lines_coords: Array.isArray(b.lines_coords) ? b.lines_coords : [],
    });
  }
  return out;
}

const parseJson = async (file: Source): Promise<Record<string, unknown>> => {
  if (file.size > MAX_TEXT) throw new MangaError(`${baseName(file.path)} is too big`);
  try {
    const data: unknown = JSON.parse(new TextDecoder().decode(await file.read()));
    if (data && typeof data === "object") return data as Record<string, unknown>;
  } catch {
    // said below
  }
  throw new MangaError(`${baseName(file.path)} is not a readable .mokuro file`);
};
const measure = (value: unknown) => (Number(value) > 0 ? Math.trunc(Number(value)) : null);

/** Each picture's name in the library: its own, or with its page's number in front when two are called the same. */
function named(pages: Omit<Page, "name">[]): Page[] {
  const taken = new Set<string>();
  return pages.map((page, i) => {
    let name = baseName(page.picture.path);
    if (taken.has(name)) name = `${i + 1}_${name}`;
    taken.add(name);
    return { ...page, name };
  });
}

/** The volumes in these files (mokuro.py find_volumes): .mokuro files with their pictures, and folders of pictures. */
async function* volumesIn(files: Source[], archive: string): AsyncGenerator<Volume | MangaError> {
  const pictures = files.filter((f) => isPicture(f.path));
  const claimed = new Set<Source>();
  let any = false;
  for (const file of files.filter((f) => suffixOf(f.path) === "mokuro").sort((a, b) => naturalOrder(a.path, b.path))) {
    any = true;
    const folder = file.path.replace(/\.mokuro$/i, "");
    // in a folder of the same name; or, when the files were picked one by one, right beside it
    const beside = folderOf(file.path);
    const inside = pictures.filter((p) => p.path.startsWith(`${folder}/`));
    const own = inside.length ? inside : pictures.filter((p) => folderOf(p.path) === beside);
    try {
      const raw = await parseJson(file);
      const byPath = new Map(own.map((p) => [inside.length ? p.path.slice(folder.length + 1) : baseName(p.path), p]));
      const byName = new Map(own.map((p) => [baseName(p.path), p]));
      const pages: Omit<Page, "name">[] = [];
      for (const page of (Array.isArray(raw.pages) ? raw.pages : []) as Record<string, unknown>[]) {
        const path = String(page?.img_path ?? "").replaceAll("\\", "/");
        const picture = byPath.get(path) ?? byName.get(baseName(path));
        if (picture) pages.push({ picture, width: measure(page.img_width), height: measure(page.img_height), blocks: page.ocr === false ? null : blocksOf(page.blocks) });
      }
      own.forEach((p) => claimed.add(p));
      if (!pages.length) throw new MangaError(`the pictures for ${baseName(file.path)} aren't here. Choose them together with it, or a .zip or .cbz with both`);
      const title = String(raw.volume || stemOf(file.path));
      const series = String(raw.title || baseName(beside) || title);
      yield {
        series, title, uid: String(raw.volume_uuid || `${series}/${title}`), pages: named(pages),
        mokuro: file.path === "volume.mokuro" ? await file.read() : null,
      };
    } catch (error) {
      if (!(error instanceof MangaError)) throw error;
      yield error;
    }
  }
  const folders = new Map<string, Source[]>();
  for (const picture of pictures) {
    if (claimed.has(picture) || picture.path.split("/").includes("_ocr")) continue;
    const folder = folderOf(picture.path);
    folders.set(folder, [...(folders.get(folder) ?? []), picture]);
  }
  if (folders.size > (folders.has("") ? 1 : 0) || any) folders.delete(""); // loose pictures are a volume only on their own
  for (const [folder, own] of [...folders].sort((a, b) => naturalOrder(a[0], b[0]))) {
    const title = baseName(folder) || archive;
    const series = baseName(folderOf(folder)) || title;
    const pages: Omit<Page, "name">[] = [];
    for (const picture of own.sort((a, b) => naturalOrder(baseName(a.path), baseName(b.path)))) {
      // what an older mokuro wrote: a file per page, in _ocr/<volume>/
      const beside = folderOf(folder);
      const read = files.find((f) => f.path === `${beside ? `${beside}/` : ""}_ocr/${title}/${stemOf(picture.path)}.json`);
      const raw = read ? await parseJson(read) : null;
      pages.push({ picture, width: measure(raw?.img_width), height: measure(raw?.img_height), blocks: raw ? blocksOf(raw.blocks) : null });
    }
    yield { series, title, uid: `${series}/${title}`, pages: named(pages), mokuro: null };
  }
}

/** What was picked, as one set of files: the contents of zips, and loose files. */
async function sourcesOf(picked: File[]): Promise<Source[]> {
  const out: Source[] = [];
  for (const file of picked) {
    if (["zip", "cbz"].includes(suffixOf(file.name))) {
      if (file.size > MAX_FILE) throw new LocalApiError(413, "Volumes up to 1 GB are supported.");
      // several files together: each zip is as a folder of its name, so "Vol 1.mokuro" finds the pages in "Vol 1.cbz"
      const inside = picked.length > 1 ? `${stemOf(file.name)}/` : "";
      for (const entry of await fileEntries(file, MAX_UNPACKED)) {
        const path = safePath(entry.name);
        if (path.split("/").some((part) => part === "__MACOSX" || part.startsWith("."))) continue; // the system's own notes
        out.push({ path: inside + path, size: entry.size, read: () => entry.read() });
      }
    } else out.push({ path: baseName(safePath(file.name)), size: file.size, read: async () => new Uint8Array(await file.arrayBuffer()) });
  }
  return out;
}

// ------------------------------------------------------------------------------------------------ adding

export interface Added {
  title: string;
  status: string;
  item_id?: number;
  pages?: number;
}

const safe = (name: string, limit = 60) =>
  // eslint-disable-next-line no-control-regex
  [...name.replace(/[<>:"/\\|?*\x00-\x1f]/g, "").replace(/^[ .]+|[ .]+$/g, "")].slice(0, limit).join("") || "untitled";

async function folderFor(lang: string, volume: Volume): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(volume.uid));
  const id = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("").slice(0, 6);
  return `library/manga/${lang}/${safe(volume.series)}/${safe(volume.title, 40)}-${id}`;
}

const spaced = (lang: string) => LANGUAGE_CATALOG.find((l) => l.code === lang)?.spaced ?? true;
/** A bubble's lines as one text: Japanese and Chinese lines join directly (mokuro.py block_text). */
const blockText = (lines: string[], lang: string) => lines.map((line) => line.trim()).join(spaced(lang) ? " " : "");

function collection(db: LocalDb, lang: string, series: string): number {
  return (
    db.value<number>("SELECT id FROM collections WHERE language_code = ? AND kind = 'manga_series' AND title = ?", [lang, series]) ??
    db.run("INSERT INTO collections (language_code, kind, title) VALUES (?, 'manga_series', ?)", [lang, series]).lastId
  );
}

interface Sized extends Page {
  width: number;
  height: number;
}

/** Write a volume's pages, bubbles and texts (services/manga.py fill_volume), over what the item had. */
function fill(db: LocalDb, itemId: number, lang: string, folder: string, pages: Sized[]): void {
  db.run("DELETE FROM manga_pages WHERE content_item_id = ?", [itemId]);
  db.run("DELETE FROM content_chunks WHERE content_item_id = ?", [itemId]);
  const chunks: unknown[][] = [];
  pages.forEach((page, index) => {
    const pageId = db.run(
      "INSERT INTO manga_pages (content_item_id, page_index, image_path, width, height, ocr_status) VALUES (?, ?, ?, ?, ?, ?)",
      [itemId, index, `${folder}/volume/${page.name}`, page.width, page.height, page.blocks ? "done" : "pending"],
    ).lastId;
    db.insertMany(
      "INSERT INTO manga_text_blocks (page_id, seq, x1, y1, x2, y2, vertical, font_size, lines_json, text) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      (page.blocks ?? []).map((block, seq) => {
        const text = blockText(block.lines, lang);
        chunks.push([itemId, chunks.length, `manga:p${index + 1}:b${seq}`, text]);
        // (each letter's place stays in volume.mokuro: nothing here shows it, and this is kept in the phone's memory)
        return [pageId, seq, ...block.box, block.vertical, block.font_size, pyJson(block.lines.map((line) => ({ text: line, coords: null })), false), text];
      }),
    );
  });
  db.insertMany("INSERT INTO content_chunks (content_item_id, seq, locator, text) VALUES (?, ?, ?, ?)", chunks);
  db.run("UPDATE content_items SET page_count = ?, analysis_status = CASE WHEN ? THEN 'no_text' WHEN analysis_status = 'no_text' THEN 'pending' ELSE analysis_status END WHERE id = ?", [
    pages.length, !chunks.length, itemId,
  ]);
  applyCorrections(db, itemId);
}

async function addVolume(db: LocalDb, lang: string, volume: Volume, into: number | null): Promise<Added> {
  const hasText = volume.pages.some((p) => p.blocks?.length);
  const known = into ?? db.value<number>("SELECT id FROM content_items WHERE source = 'mokuro' AND external_id = ?", [volume.uid]);
  if (known !== null && (await volumeHere(db, known))) {
    texts()?.drop([String(db.value("SELECT gid FROM content_items WHERE id = ?", [known]))]).catch(() => undefined);
    return { title: volume.title, status: "already in library", item_id: known };
  }
  const where = disk();
  if (!where) throw new MangaError("this device gives the app no storage of its own, which manga pictures need");
  if (volume.pages.length > MAX_PAGES) throw new MangaError("this volume has too many pages");
  const language = known === null ? lang : String(db.value("SELECT language_code FROM content_items WHERE id = ?", [known]));
  await needRoom(volume.pages.reduce((n, p) => n + p.picture.size, 0));
  const folder = await folderFor(language, volume);
  await where.remove(folder); // an earlier try that was cut off
  try {
    const pages: Sized[] = [];
    for (const [i, page] of volume.pages.entries()) {
      setAdding({ name: volume.title, step: `Page ${i + 1} of ${volume.pages.length}`, done: i / volume.pages.length });
      if (page.picture.size > MAX_PICTURE) throw new MangaError(`the picture ${page.name} is too big`);
      const bytes = await page.picture.read();
      const size = page.width && page.height ? [page.width, page.height] : pictureSize(bytes);
      if (!size || !size[0] || !size[1]) throw new MangaError(`can't read the size of ${page.name}`);
      await where.write(`${folder}/volume/${page.name}`, bytes);
      pages.push({ ...page, width: size[0], height: size[1] });
      await pause();
    }
    const mokuro = volume.mokuro ?? new TextEncoder().encode(
      pyJson({
        title: volume.series, volume: volume.title, volume_uuid: volume.uid,
        pages: pages.map((p) => ({ img_path: p.name, img_width: p.width, img_height: p.height, blocks: p.blocks ?? [], ocr: p.blocks !== null })),
      }, false),
    );
    await where.write(`${folder}/volume.mokuro`, mokuro);
    const id = db.tx(() => {
      const cover = `${folder}/volume/${pages[0].name}`;
      const number = /(\d+(?:\.\d+)?)/.exec(volume.title);
      const itemId = known ?? db.run(
        "INSERT INTO content_items (language_code, type, title, collection_id, collection_index, origin, status, source, external_id, " +
          "page_count, metadata_json) VALUES (?, 'manga_volume', ?, ?, ?, 'user_added', 'library', 'mokuro', ?, ?, ?)",
        [language, volume.title !== volume.series ? `${volume.series} · ${volume.title}` : volume.title, collection(db, language, volume.series),
          number ? Number(number[1]) : null, volume.uid, pages.length, pyJson({ series: volume.series, volume: volume.title }, false)],
      ).lastId;
      db.run("UPDATE content_items SET local_path = ?, cover_path = ? WHERE id = ?", [folder, cover, itemId]);
      fill(db, itemId, language, folder, pages);
      return itemId;
    });
    return { title: volume.title, status: hasText ? "imported" : "imported (no text in it yet)", item_id: id, pages: pages.length };
  } catch (error) {
    await where.remove(folder);
    throw error;
  }
}

/** Add the volumes in these files: a .zip or .cbz, or pictures picked together with their .mokuro file. `into`: the
 * item the (first) volume belongs to, when that's known. */
export async function addVolumes(db: LocalDb, lang: string, picked: File[], into: number | null = null): Promise<Added[]> {
  setAdding({ name: stemOf(picked[0]?.name ?? "Manga"), step: "Opening the file", done: null });
  const sources = await sourcesOf(picked);
  const zipped = picked.some((f) => ["zip", "cbz"].includes(suffixOf(f.name)));
  if (!zipped && !sources.some((s) => suffixOf(s.path) === "mokuro")) {
    throw new MangaError("choose a .zip or .cbz of the volume, or its pictures together with its .mokuro file");
  }
  const results: Added[] = [];
  for await (const volume of volumesIn(sources, stemOf(picked[0].name))) {
    if (volume instanceof MangaError) results.push({ title: stemOf(picked[0].name), status: `skipped: ${volume.message}` });
    else {
      results.push(await addVolume(db, lang, volume, into));
      if (into !== null) break;
    }
  }
  if (!results.length) throw new MangaError("no manga pages found in that file");
  return results;
}

/** Your corrections (from any device) over the text of the volumes here (services/manga.py apply_corrections).
 * Returns the volumes whose text changed: their words are to be counted again. */
export function applyCorrections(db: LocalDb, itemId: number | null = null): number[] {
  if (db.value("SELECT 1 FROM sqlite_master WHERE name = 'manga_corrections'") === null) return [];
  const rows = db.rows(
    "SELECT b.id, p.content_item_id, b.lines_json, c.lines_json FROM manga_corrections c JOIN manga_pages p ON p.content_item_id = c.content_item_id " +
      "AND p.page_index = c.page_index JOIN manga_text_blocks b ON b.page_id = p.id AND b.seq = c.seq WHERE ? IS NULL OR c.content_item_id = ?",
    [itemId, itemId],
  );
  const changed = new Set<number>();
  for (const [blockId, item, now, corrected] of rows) {
    const lines: unknown = JSON.parse(String(corrected));
    if (!Array.isArray(lines) || !lines.some((line) => String(line).trim())) continue;
    if (JSON.stringify((JSON.parse(String(now)) as { text: string }[]).map((l) => l.text)) === JSON.stringify(lines)) continue;
    setLines(db, Number(blockId), lines.map(String));
    changed.add(Number(item));
  }
  return [...changed];
}

/** A bubble's text as you corrected it. (A trigger keeps the correction for your other devices.) */
function setLines(db: LocalDb, blockId: number, lines: string[]): { item: number; text: string } {
  const row = db.rows(
    "SELECT b.seq, p.content_item_id, p.page_index, ci.language_code FROM manga_text_blocks b JOIN manga_pages p ON p.id = b.page_id " +
      "JOIN content_items ci ON ci.id = p.content_item_id WHERE b.id = ?",
    [blockId],
  )[0];
  if (!row) throw new LocalApiError(404, "no such text block");
  const clean = lines.map((line) => line.trim()).filter(Boolean);
  if (!clean.length) throw new LocalApiError(422, "a text block needs at least one line");
  const text = blockText(clean, String(row[3]));
  db.run("UPDATE manga_text_blocks SET lines_json = ?, text = ?, user_corrected = 1 WHERE id = ?", [
    pyJson(clean.map((line) => ({ text: line, coords: null })), false), text, blockId,
  ]);
  db.run("UPDATE content_chunks SET text = ? WHERE content_item_id = ? AND locator = ?", [text, row[1], `manga:p${Number(row[2]) + 1}:b${row[0]}`]);
  return { item: Number(row[1]), text };
}

// ------------------------------------------------------------------------------------------------ reading

const pathOf = (db: LocalDb, itemId: number, page: number) =>
  db.value<string>("SELECT image_path FROM manga_pages WHERE content_item_id = ? AND page_index = ?", [itemId, page - 1]);

async function picture(db: LocalDb, itemId: number, page: number): Promise<Blob | null> {
  const path = pathOf(db, itemId, page);
  const file = inLibrary(path) ? await disk()?.read(path) : null;
  return file ? file.slice(0, file.size, PICTURES[suffixOf(path!)] ?? "") : null;
}

/** Whether this phone has the volume's pages and pictures. */
export const volumeHere = async (db: LocalDb, itemId: number) => Boolean(await picture(db, itemId, 1));

/** The volume as a .cbz with its text, as the computer puts it together (backend/app/sync/blobs.py). */
export async function volumeFile(db: LocalDb, itemId: number): Promise<{ name: string; blob: Blob } | null> {
  const folder = db.value<string>("SELECT local_path FROM content_items WHERE id = ?", [itemId]);
  const mokuro = inLibrary(folder) ? await disk()?.read(`${folder}/volume.mokuro`) : null;
  if (!mokuro) return null;
  const files: [string, Blob][] = [["volume.mokuro", mokuro]];
  const paths = db.rows("SELECT image_path FROM manga_pages WHERE content_item_id = ?", [itemId]).map((r) => String(r[0]));
  for (const path of paths.sort((a, b) => naturalOrder(baseName(a), baseName(b)))) {
    const file = inLibrary(path) ? await disk()?.read(path) : null;
    if (!file) return null;
    files.push([`volume/${baseName(path)}`, file]);
  }
  return { name: "volume.cbz", blob: await storedZip(files) };
}

/** Its pages are in this phone's data; else the request goes to the computer, which may have them. */
function needPages(db: LocalDb, itemId: number, alone: boolean | undefined): number {
  const total = Number(db.value("SELECT COUNT(*) FROM manga_pages WHERE content_item_id = ?", [itemId]));
  if (total) return total;
  if (alone) throw new LocalApiError(404, "This volume's file isn't on this phone. Add the file again to go on reading: your place is kept.");
  throw new NotHere();
}

route("GET", /^\/api\/manga\/(\d+)\/pages$/, (db, m, _q, _b, ctx) => {
  const id = Number(m[1]);
  const total = needPages(db, id, ctx.alone);
  const pages = db.rows(
    "SELECT p.id, p.page_index, p.width, p.height, p.ocr_status, COUNT(b.id) FROM manga_pages p LEFT JOIN manga_text_blocks b ON b.page_id = p.id " +
      "WHERE p.content_item_id = ? GROUP BY p.id ORDER BY p.page_index",
    [id],
  ).map((r) => ({ id: r[0], n: Number(r[1]) + 1, width: r[2], height: r[3], ocr: r[4], blocks: r[5] }));
  return { total, pages, ocr_job: null };
});

route("GET", /^\/api\/manga\/(\d+)\/page\/(\d+)$/, (db, m, q, _b, ctx) => {
  const id = Number(m[1]);
  const total = needPages(db, id, ctx.alone);
  const item = getItem(db, id);
  const lang = String(item.language);
  const number = Math.max(1, Math.min(Number(m[2]), total));
  const [pageId, width, height, ocr] = db.rows("SELECT id, width, height, ocr_status FROM manga_pages WHERE content_item_id = ? AND page_index = ?", [id, number - 1])[0];
  const blocks: Record<string, unknown>[] = db.rows(
    "SELECT id, seq, x1, y1, x2, y2, vertical, font_size, lines_json, text, user_corrected FROM manga_text_blocks WHERE page_id = ? ORDER BY seq",
    [pageId],
  ).map((r) => {
    let at = 0;
    const lines = (JSON.parse(String(r[8])) as { text: string }[]).map((line) => {
      const start = at;
      at += line.text.trim().length + (spaced(lang) ? 1 : 0);
      return { text: line.text.trim(), start };
    });
    // the phone's own bubbles have a minus in front: the computer numbers its own
    return { id: -Number(r[0]), seq: r[1], box: r.slice(2, 6), vertical: Boolean(r[6]), font_size: r[7], lines, text: r[9], corrected: Boolean(r[10]) };
  });
  let summary = null;
  if (blocks.length) {
    const read = annotateSegments(db, lang, blocks.map((b) => String(b.text)));
    blocks.forEach((block, i) => (block.tokens = read.tokens[i]));
    summary = read.summary;
  }
  if (q.get("peek") !== "true") {
    db.run("UPDATE content_items SET position_ref = ?, last_opened_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?", [`page:${number}`, id]);
  }
  return { item, page: number, pages: total, width, height, ocr, blocks, summary };
});

route("GET", /^\/api\/manga\/(\d+)\/image\/(\d+)$/, async (db, m, _q, _b, ctx) => {
  const found = await picture(db, Number(m[1]), Number(m[2]));
  if (found) return found;
  if (ctx.alone) throw new LocalApiError(404, "page image is missing");
  throw new NotHere();
});

/** The volume's words you probably don't know yet, most frequent first (services/manga.py volume_vocab). */
route("GET", /^\/api\/manga\/(\d+)\/vocab$/, async (db, m, q, _b, ctx) => {
  const id = Number(m[1]);
  needPages(db, id, ctx.alone);
  const lang = String(getItem(db, id).language);
  const chunks = db.rows("SELECT locator, text FROM content_chunks WHERE content_item_id = ? ORDER BY seq", [id]);
  type Word = { lemma: string; reading: string; display: string; pos: string; status: string; rank: number | null; count: number; first_page: number; example: string; on: Set<number> };
  const words = new Map<string, Word>();
  for (let i = 0; i < chunks.length; i += 60) {
    const some = chunks.slice(i, i + 60);
    const { tokens } = annotateSegments(db, lang, some.map((c) => String(c[1])));
    some.forEach(([locator, sentence], n) => {
      const page = Number(String(locator).split(":")[1].slice(1));
      for (const token of tokens[n]) {
        if (!token.learnable || !["new", "learning", "familiar"].includes(token.status)) continue;
        const key = `${token.lemma}|${token.reading}`;
        let word = words.get(key);
        if (!word) {
          const { lemma, reading, display, pos, status, rank } = token;
          words.set(key, (word = { lemma, reading, display, pos, status, rank, count: 0, first_page: page, example: String(sentence), on: new Set() }));
        }
        word.count += 1;
        word.on.add(page);
      }
    });
    await pause();
  }
  const sorted = [...words.values()].sort((a, b) => b.count - a.count || (a.rank ?? 1e6) - (b.rank ?? 1e6));
  return {
    item_id: id, total_unknown: sorted.length,
    words: sorted.slice(0, int(q.get("limit"), 80, 1, 500)).map(({ on, ...word }) => ({ ...word, pages: on.size })),
  };
});

route("PUT", /^\/api\/manga\/blocks\/-(\d+)$/, async (db, m, _q, body, ctx) => {
  const lines = Array.isArray(body?.lines) ? body.lines.map(String).slice(0, 40) : [];
  const { item, text } = db.tx(() => setLines(db, Number(m[1]), lines));
  await texts()?.drop([String(db.value("SELECT gid FROM content_items WHERE id = ?", [item]))]).catch(() => undefined);
  void import("./books.ts").then((books) => books.countItem(db, item, ctx.live));
  return { id: -Number(m[1]), text };
});

// a phone has no inbox folder to look in: volumes are picked
route("GET", /^\/api\/manga\/inbox$/, () => ({ folder: "", ocr_available: false }), "alone");
route("POST", /^\/api\/manga\/scan$/, () => ({ folder: "", results: [], imported: 0 }), "alone");
