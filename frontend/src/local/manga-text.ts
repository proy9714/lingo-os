// The text another device read in a manga volume whose pages are on this phone (a computer with mokuro, asked through
// work-requests.ts): the file it wrote goes over the volume's own, and its bubbles into your data.
import type { LocalDb } from "./db.ts";
import { disk, inLibrary } from "./library-files.ts";
import { LANGUAGE_CATALOG } from "../generated/languages.ts";
import { applyCorrections } from "./manga.ts";
import { pyJson } from "./router.ts";

interface ReadPage {
  img_path?: unknown;
  ocr?: unknown;
  blocks?: { box?: unknown; vertical?: unknown; font_size?: unknown; lines?: unknown }[];
}

const nameOf = (path: unknown) => String(path ?? "").split(/[\\/]/).pop()!;

export async function addText(db: LocalDb, itemId: number, data: Record<string, unknown>): Promise<void> {
  const [lang, folder] = db.rows("SELECT language_code, local_path FROM content_items WHERE id = ?", [itemId])[0];
  const spaced = LANGUAGE_CATALOG.find((l) => l.code === lang)?.spaced ?? true;
  const read = new Map((Array.isArray(data.pages) ? (data.pages as ReadPage[]) : []).filter((p) => p && p.ocr !== false).map((p) => [nameOf(p.img_path), p]));
  const pages = db.rows("SELECT id, page_index, image_path FROM manga_pages WHERE content_item_id = ? ORDER BY page_index", [itemId]);
  if (!pages.some((p) => read.has(nameOf(p[2])))) throw new Error("its pages aren't the ones on this phone");

  // the volume's own file first: the bubbles are made again from it if they're ever lost
  const path = `${String(folder)}/volume.mokuro`;
  const file = inLibrary(path) ? await disk()?.read(path) : null;
  if (file) {
    const own = JSON.parse(await file.text()) as { pages: (ReadPage & Record<string, unknown>)[] };
    for (const page of own.pages) {
      const found = read.get(nameOf(page.img_path));
      if (found) Object.assign(page, { blocks: found.blocks ?? [], ocr: true });
    }
    await disk()!.write(path, new TextEncoder().encode(pyJson(own, false)));
  }

  db.tx(() => {
    db.run("DELETE FROM content_chunks WHERE content_item_id = ?", [itemId]);
    const chunks: unknown[][] = [];
    for (const [pageId, index, image] of pages) {
      const found = read.get(nameOf(image));
      if (!found) continue;
      db.run("DELETE FROM manga_text_blocks WHERE page_id = ?", [pageId]);
      const rows: unknown[][] = [];
      for (const block of Array.isArray(found.blocks) ? found.blocks : []) {
        const lines = (Array.isArray(block?.lines) ? block.lines : []).map(String).filter((line) => line.trim());
        const box = (Array.isArray(block?.box) ? block.box : [0, 0, 0, 0]).map(Number);
        if (!lines.length || box.length !== 4 || box.some((n) => !Number.isFinite(n))) continue;
        const text = lines.map((line) => line.trim()).join(spaced ? " " : "");
        chunks.push([itemId, chunks.length, `manga:p${Number(index) + 1}:b${rows.length}`, text]);
        rows.push([pageId, rows.length, ...box, block.vertical === undefined ? true : Boolean(block.vertical), Number(block.font_size) || null, pyJson(lines.map((line) => ({ text: line, coords: null })), false), text]);
      }
      db.insertMany("INSERT INTO manga_text_blocks (page_id, seq, x1, y1, x2, y2, vertical, font_size, lines_json, text) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", rows);
      db.run("UPDATE manga_pages SET ocr_status = 'done' WHERE id = ?", [pageId]);
    }
    db.insertMany("INSERT INTO content_chunks (content_item_id, seq, locator, text) VALUES (?, ?, ?, ?)", chunks);
    db.run("UPDATE content_items SET analysis_status = ? WHERE id = ?", [chunks.length ? "pending" : "no_text", itemId]);
    applyCorrections(db, itemId);
  });
}
