// Books, PDFs and manga added on the phone itself, and searching inside them (src/local/books.ts, manga.ts,
// book-search.ts). The disk and the text store are kept in memory here.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";

import { answer } from "../src/local/api.ts";
import { applyArrivals, bookBlob, bookFile, countItem, countWaiting, importBookFile, storedName } from "../src/local/books.ts";
import { recount } from "../src/local/content-routes.ts";
import { LocalDb, migrate } from "../src/local/db.ts";
import { parseEpub } from "../src/local/epub.ts";
import { setTexts } from "../src/local/langstore.ts";
import { type Disk, setDisk } from "../src/local/library-files.ts";
import { pictureSize } from "../src/local/manga.ts";
import { pageParagraphs, parsePdf } from "../src/local/pdf.ts";
import { TextStore, TEXTS_SCHEMA, type Texts } from "../src/local/textstore.ts";
import { fileEntries, zip } from "../src/local/zip.ts";
import { fromOo1 } from "../src/local/sqlite.ts";
import { setForms } from "../src/local/forms.ts";
import { storePack } from "../src/local/packs.ts";
import { NotHere } from "../src/local/router.ts";
import { addGerman, phone } from "./helpers.ts";

const sqlite3 = await (await import("@sqlite.org/sqlite-wasm")).default();
const bytes = (text: string) => new TextEncoder().encode(text);

let files: Map<string, Blob>;
let free: number | null;
const memory: Disk = {
  write: async (path, data) => void files.set(path, data instanceof Blob ? data : new Blob([data])),
  read: async (path) => files.get(path) ?? null,
  remove: async (path) => {
    for (const key of files.keys()) if (key === path || key.startsWith(`${path}/`)) files.delete(key);
  },
  free: async () => free,
};
function store(): Texts {
  const db = new LocalDb(fromOo1(sqlite3, new sqlite3.oo1.DB(":memory:")));
  migrate(db, TEXTS_SCHEMA);
  const kept = new TextStore(db);
  return {
    list: async () => kept.list(), read: async (gid) => kept.read(gid), drop: async (gids) => kept.drop(gids),
    put: (gid, version, own, chunks) => kept.put(gid, version, own, chunks), search: async (request) => kept.search(request),
  };
}
beforeEach(() => {
  files = new Map();
  free = null;
  setDisk(memory);
  setTexts(store());
});
afterEach(() => {
  setDisk(undefined);
  setTexts(undefined);
});

const alone = { alone: true, offline: true };
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const call = (db: LocalDb, method: string, path: string, body: Record<string, unknown> | null = null, ctx: object = alone): Promise<any> => {
  const url = new URL(path, "http://phone");
  return answer(db, method, url.pathname, url.searchParams, body, ctx);
};
const user = () => {
  const db = phone();
  addGerman(db);
  db.run("INSERT INTO languages (code, name, native_name, position) VALUES ('ja', 'Japanese', '日本語', 2) ON CONFLICT DO NOTHING");
  return db;
};

const CHAPTERS = ["Der Fuchs lief durch den Wald.", "Am Abend schlief der Fuchs im Gras.", "Der Bär kam später."];
function epub(chapters = CHAPTERS, extra: Record<string, Uint8Array> = {}) {
  const parts: Record<string, Uint8Array> = {
    "META-INF/container.xml": bytes('<container><rootfiles><rootfile full-path="OEBPS/b.opf"/></rootfiles></container>'),
    "OEBPS/b.opf": bytes(
      `<package xmlns:dc="x"><metadata><dc:title>Waldtiere &amp; mehr</dc:title><dc:creator>A. Autor</dc:creator></metadata><manifest>` +
        `<item id="img" href="cover.png" properties="cover-image"/>${chapters.map((_, i) => `<item id="c${i}" href="c%20${i}.xhtml"/>`).join("")}</manifest>` +
        `<spine>${chapters.map((_, i) => `<itemref idref="c${i}"/>`).join("")}</spine></package>`,
    ),
    "OEBPS/cover.png": png(4, 6),
    ...extra,
  };
  chapters.forEach((text, i) => {
    parts[`OEBPS/c ${i}.xhtml`] = bytes(`<html><head><title>no</title><script>bad()</script></head><body><h1>Kapitel ${i + 1}</h1><p onclick="bad()">${text}</p></body></html>`);
  });
  return zip(parts);
}
function png(width: number, height: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(40);
  out.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  new DataView(out.buffer).setUint32(16, width);
  new DataView(out.buffer).setUint32(20, height);
  return out;
}

test("an e-book becomes the item the computer would make, with its text and file on the disk", async () => {
  const db = user();
  const data = await epub();
  const book = await call(db, "POST", "/api/content/upload", { lang: "de", file: new File([data], "Wald (2).epub") });
  assert.equal(book.title, "Waldtiere & mehr");
  assert.equal(book.creator, "A. Autor");
  assert.equal(book.page_count, 3);
  const [type, source, external, path] = db.rows("SELECT type, source, external_id, local_path FROM content_items WHERE id = ?", [book.id])[0];
  assert.deepEqual([type, source, external], ["epub", "upload", await storedName("Wald (2).epub", data)]);
  assert.match(String(external), /^[0-9a-f]{10}_Wald 2\.epub$/);
  assert.equal(path, `library/books/de/${external}`);
  assert.ok(files.has(String(path)));
  assert.equal(db.value("SELECT COUNT(*) FROM content_chunks"), 0, "not in the data that's held in memory");
  assert.ok(Number(db.value("SELECT token_count FROM content_analysis WHERE content_item_id = ?", [book.id])) > 10, "its words are counted");

  const list = await call(db, "GET", `/api/content/${book.id}/pages`);
  assert.deepEqual(list.pages.map((p: { title: string }) => p.title), ["Kapitel 1", "Kapitel 2", "Kapitel 3"]);
  const page = await call(db, "GET", `/api/content/${book.id}/page/2`);
  assert.deepEqual(page.paragraphs.map((p: { text: string }) => p.text), ["Kapitel 2", CHAPTERS[1]]);
  assert.equal(db.value("SELECT position_ref FROM content_items WHERE id = ?", [book.id]), "page:2");
  const cover = await call(db, "GET", `/api/content/${book.id}/cover`);
  assert.equal(cover.type, "image/png");

  // the same file again, under another name, is the same book
  assert.equal(await importBookFile(db, "de", "other name.epub", data), book.id);
  // what another device gets, and what it makes of it
  const out = (await bookFile(book.id, db))!;
  assert.equal(out.name, "Wald 2.epub");
  assert.deepEqual(out.bytes, data);
});

test("a book whose text was lost is read from its file again, and counted if it wasn't", async () => {
  const db = user();
  const id = await importBookFile(db, "de", "w.epub", await epub());
  db.run("DELETE FROM content_analysis WHERE content_item_id = ?", [id]);
  setTexts(store());
  // (its paragraphs are remembered while the app is open: another book or two pushes them out)
  for (const n of [1, 2]) await importBookFile(db, "de", `${n}.epub`, await epub([`Buch ${n} hat einen Satz.`]));
  assert.equal((await call(db, "GET", `/api/content/${id}/page/1`)).paragraphs[1].text, CHAPTERS[0]);
  await countItem(db, id);
  assert.notEqual(db.value("SELECT 1 FROM content_analysis WHERE content_item_id = ?", [id]), null);
  db.run("DELETE FROM content_analysis WHERE content_item_id = ?", [id]);
  countWaiting(db, "de");
  await new Promise((resolve) => setTimeout(resolve, 50));
  await countItem(db, id);
  assert.notEqual(db.value("SELECT 1 FROM content_analysis WHERE content_item_id = ?", [id]), null);
});

test("words are counted again after an update, for books on the disk too", async () => {
  const db = user();
  const id = await importBookFile(db, "de", "w.epub", await epub());
  const before = db.value("SELECT token_count FROM content_analysis WHERE content_item_id = ?", [id]);
  db.run("UPDATE content_analysis SET analyzer_version = 'phone-1', token_count = 1 WHERE content_item_id = ?", [id]);
  setForms("de", "geht\tgehen\n");
  await recount(db, "de", () => true);
  assert.equal(db.value("SELECT token_count FROM content_analysis WHERE content_item_id = ?", [id]), before);
});

test("without a disk the text is in the data", async () => {
  setDisk(null);
  setTexts(null);
  const db = user();
  const id = await importBookFile(db, "de", "w.epub", await epub());
  assert.equal(db.value("SELECT COUNT(*) FROM content_chunks WHERE content_item_id = ?", [id]), 6);
  assert.equal((await call(db, "GET", `/api/content/${id}/page/3`)).paragraphs[1].text, CHAPTERS[2]);
  assert.equal((await call(db, "GET", "/api/content/search?lang=de&q=fuchs")).total, 2);
});

test("deleting a book frees its place; added again, it's back where you were", async () => {
  const db = user();
  const data = await epub();
  const id = await importBookFile(db, "de", "w.epub", data);
  await call(db, "POST", `/api/content/${id}/read-progress`, { page: 2, total: 3 });
  await call(db, "DELETE", `/api/content/${id}`);
  assert.equal(files.size, 0);
  assert.equal((await call(db, "GET", "/api/content/search?lang=de&q=fuchs")).total, 0);
  assert.equal(db.value("SELECT status FROM content_items WHERE id = ?", [id]), "archived");
  await assert.rejects(call(db, "GET", `/api/content/${id}/page/1`), /isn't on this phone/);
  assert.equal(await importBookFile(db, "de", "w.epub", data), id);
  assert.deepEqual(db.rows("SELECT status, position_ref FROM content_items WHERE id = ?", [id]), [["in_progress", "page:2"]]);
  assert.equal((await call(db, "GET", `/api/content/${id}/page/2`)).page, 2);
});

test("files that can't be read say why, and leave nothing behind", async () => {
  const db = user();
  const add = (name: string, data: Uint8Array<ArrayBuffer>) => call(db, "POST", "/api/content/upload", { lang: "de", file: new File([data], name) });
  const enc = (algorithm: string) => ({ "META-INF/encryption.xml": bytes(`<encryption><e:EncryptedData><e:EncryptionMethod Algorithm="${algorithm}"/></e:EncryptedData></encryption>`) });
  await assert.rejects(add("a.epub", await epub(CHAPTERS, enc("http://www.w3.org/2001/04/xmlenc#aes128-cbc"))), /copy-protected \(DRM\)/);
  assert.equal((await parseEpub(new Blob([await epub(CHAPTERS, enc("http://www.idpf.org/2008/embedding"))]), "a")).sections.length, 3, "scrambled fonts are fine");
  await assert.rejects(add("a.epub", bytes("not a book")), /valid EPUB/);
  await assert.rejects(add("a.mobi", bytes("x")), /Kindle/);
  await assert.rejects(add("a.pdf", bytes("%PDF-nonsense")), /PDF/);
  free = 10;
  await assert.rejects(add("a.epub", await epub()), /enough space/);
  assert.equal(files.size, 0);
  assert.equal(db.value("SELECT COUNT(*) FROM content_items"), 0);
});

test("a zip that lies about its size is refused", async () => {
  const bomb = await zip({ "a.txt": new Uint8Array(3_000_000) });
  await assert.rejects(fileEntries(new Blob([bomb]), 1_000_000));
  // the size it names is smaller than what comes out
  const view = new DataView(bomb.buffer);
  for (let at = 0; at + 4 < bomb.length; at++) {
    if (view.getUint32(at, true) === 0x02014b50) view.setUint32(at + 24, 100, true);
  }
  const [entry] = await fileEntries(new Blob([bomb]), 1_000_000);
  await assert.rejects(entry.read());
});

// ------------------------------------------------------------------------------------------------ PDF

function pdf(pages: string[][]): Uint8Array<ArrayBuffer> {
  const objects: string[] = ["<< /Type /Catalog /Pages 2 0 R >>", "", "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>", "<< /Title (Kleines Heft) >>"];
  const kids: string[] = [];
  for (const lines of pages) {
    const stream = lines.length ? `BT /F1 12 Tf 14 TL 72 700 Td ${lines.map((l) => (l ? `(${l}) Tj T*` : "T*")).join(" ")} ET` : "";
    objects.push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents ${objects.length} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`);
    kids.push(`${objects.length} 0 R`);
  }
  objects[1] = `<< /Type /Pages /Kids [${kids.join(" ")}] /Count ${kids.length} >>`;
  let out = "%PDF-1.4\n";
  const at: number[] = [];
  objects.forEach((body, i) => {
    at.push(out.length);
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${at.map((n) => `${String(n).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Info 4 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return bytes(out);
}

test("a PDF's lines become paragraphs, a page at a time", async () => {
  const doc = await parsePdf(pdf([["Der Hund schlief im Gar-", "ten und die Katze sah", "ihm dabei zu.", "", "Dann kam der Regen."], ["Zweite Seite."]]), "x");
  assert.equal(doc.title, "Kleines Heft");
  assert.deepEqual(doc.sections, [
    { title: "Page 1", paragraphs: ["Der Hund schlief im Garten und die Katze sah ihm dabei zu.", "Dann kam der Regen."] },
    { title: "Page 2", paragraphs: ["Zweite Seite."] },
  ]);
  await assert.rejects(parsePdf(pdf([[], []]), "x"), /scan/i);
  assert.deepEqual(pageParagraphs([]), []);
});

test("a PDF is added and read like a book", async () => {
  const db = user();
  const id = await importBookFile(db, "de", "heft.pdf", pdf([["Ein kurzer Satz."], ["Noch ein Satz."]]));
  assert.equal(db.value("SELECT type FROM content_items WHERE id = ?", [id]), "pdf");
  assert.equal((await call(db, "GET", `/api/content/${id}/page/2`)).paragraphs[0].text, "Noch ein Satz.");
});

// ------------------------------------------------------------------------------------------------ search

test("a search finds places in every text, each on the page it opens at", async () => {
  const db = user();
  const id = await importBookFile(db, "de", "w.epub", await epub());
  const note = await call(db, "POST", "/api/content/text", { lang: "de", title: "Notiz", text: "Ein FUCHS im Garten.\n\n50% \"Rabatt\" im Ärmel." });
  const ja = await call(db, "POST", "/api/content/text", { lang: "ja", title: "話", text: "週末は公園を散歩します。" });
  const search = (q: string, lang = "de") => call(db, "GET", `/api/content/search?lang=${lang}&q=${encodeURIComponent(q)}`);
  const found = await search(" fuchs ");
  assert.equal(found.total, 3);
  assert.deepEqual(new Set(found.items.map((i: { item: { id: number } }) => i.item.id)), new Set([id, note.id]));
  const inside = await call(db, "GET", `/api/content/${id}/search?q=Fuchs`);
  assert.deepEqual(inside.items[0].hits.map((h: { page: number }) => h.page), [1, 2]);
  const hit = inside.items[0].hits[1];
  assert.deepEqual([hit.before, hit.match], ["Am Abend schlief der ", "Fuchs"]);
  assert.ok((await call(db, "GET", `/api/content/${id}/page/${hit.page}`)).paragraphs.some((p: { seq: number }) => p.seq === hit.seq));
  const first = await call(db, "GET", `/api/content/${id}/search?q=Fuchs&limit=1`);
  assert.deepEqual([first.total, first.next_offset], [2, 1]);
  assert.equal((await search("公園", "ja")).items[0].item.id, ja.id);
  assert.equal((await search("園", "ja")).total, 1);
  assert.deepEqual([(await search("0%")).total, (await search("_%")).total, (await search("är")).total, (await search("fuchs OR x")).total], [1, 0, 2, 0]);
  await assert.rejects(search("  "), /look for/);
  // a text put away isn't found; one that's changed is found by its new words
  db.run("UPDATE content_items SET status = 'dismissed' WHERE id = ?", [note.id]);
  assert.equal((await search("fuchs")).total, 2);
});

test("a book that's on the computer only is left to the computer", async () => {
  const db = user();
  const id = db.run("INSERT INTO content_items (language_code, type, title, origin, status, source, external_id) VALUES ('de', 'epub', 'B', 'user_added', 'library', 'upload', 'abc_b.epub')").lastId;
  const paired = { alone: false, offline: true };
  for (const path of ["page/1", "pages", "search?q=x", "cover"]) await assert.rejects(call(db, "GET", `/api/content/${id}/${path}`, null, paired), NotHere, path);
});

// ------------------------------------------------------------------------------------------------ manga

const MOKURO = {
  title: "よつばと", volume: "Vol 1", volume_uuid: "uuid-1",
  pages: [
    { img_path: "p1.png", img_width: 1000, img_height: 1500, blocks: [{ box: [600, 100, 700, 400], vertical: true, font_size: 30, lines: ["今日は", "公園に行きます。"] }] },
    { img_path: "p2.png", img_width: 1000, img_height: 1500, blocks: [{ box: [50, 50, 150, 300], lines: ["公園で遊ぶ。"] }] },
  ],
};

test("a manga volume with its text is added, read, searched, corrected and deleted on the phone", async () => {
  const db = user();
  const cbz = await zip({ "Vol 1.mokuro": bytes(JSON.stringify(MOKURO)), "Vol 1/p1.png": png(20, 30), "Vol 1/p2.png": png(20, 30) });
  const added = await call(db, "POST", "/api/manga/upload", { lang: "ja", file: new File([cbz], "x.zip") });
  assert.equal(added.imported, 1);
  const id = added.results[0].item_id;
  assert.deepEqual(db.rows("SELECT source, external_id, title, page_count, collection_index FROM content_items WHERE id = ?", [id]), [["mokuro", "uuid-1", "よつばと · Vol 1", 2, 1]]);
  assert.equal([...files.keys()].filter((f) => f.startsWith("library/manga/ja/よつばと/Vol 1-")).length, 3);
  const page = await call(db, "GET", `/api/manga/${id}/page/1`);
  assert.deepEqual([page.pages, page.width, page.ocr, page.blocks[0].text, page.blocks[0].vertical], [2, 1000, "done", "今日は公園に行きます。", true]);
  assert.deepEqual(page.blocks[0].lines, [{ text: "今日は", start: 0 }, { text: "公園に行きます。", start: 3 }]);
  assert.ok(page.blocks[0].tokens.length && page.blocks[0].id < 0);
  assert.equal((await call(db, "GET", `/api/manga/${id}/image/2`)).type, "image/png");
  assert.equal((await call(db, "GET", `/api/content/${id}/search?q=遊ぶ`)).items[0].hits[0].page, 2);
  await countItem(db, id);
  storePack(db, "ranks", "ja", "test", { words: [...Array.from({ length: 15_000 }, (_, i) => `x${i}`), "公園"] });
  const { words } = await call(db, "GET", `/api/manga/${id}/vocab`);
  assert.deepEqual(words.filter((w: { display: string }) => w.display === "公園").map((w: { count: number; pages: number; first_page: number }) => [w.count, w.pages, w.first_page]), [[2, 2, 1]]);

  await call(db, "PUT", `/api/manga/blocks/${page.blocks[0].id}`, { lines: ["明日は", "学校に行く。"] });
  assert.equal((await call(db, "GET", `/api/content/${id}/search?q=学校`)).total, 1);
  assert.equal(db.value("SELECT lines_json FROM manga_corrections"), '["明日は","学校に行く。"]');
  // as a file for another device: the same volume, with its pages
  const out = (await bookBlob(id, db))!;
  assert.deepEqual((await fileEntries(out.blob, 1e6)).map((f) => f.name), ["volume.mokuro", "volume/p1.png", "volume/p2.png"]);
  const other = user();
  files = new Map();
  assert.ok(await importBookFile(other, "ja", out.name, out.blob));
  assert.equal(other.value("SELECT external_id FROM content_items"), "uuid-1");
  other.run("INSERT INTO manga_corrections (content_item_id, page_index, seq, lines_json, corrected_at) VALUES (1, 1, 0, '[\"海で遊ぶ。\"]', '2026-01-01')");
  applyArrivals(other);
  assert.equal((await call(other, "GET", "/api/manga/1/page/2")).blocks[0].text, "海で遊ぶ。");
  await countItem(other, 1);

  await call(other, "DELETE", "/api/content/1");
  assert.equal(files.size, 0);
  assert.equal(other.value("SELECT COUNT(*) FROM manga_pages"), 0);
});

test("pages picked together with their .mokuro file, and pages with no text", async () => {
  const db = user();
  const picked = [new File([JSON.stringify(MOKURO)], "Vol 1.mokuro"), new File([png(20, 30)], "p1.png"), new File([png(20, 30)], "p2.png")];
  const added = await call(db, "POST", "/api/manga/upload", Object.fromEntries([["lang", "ja"], ...picked.map((f, i) => [`file-${i}`, f])]));
  assert.equal(added.results[0].status, "imported");
  const flat = await call(db, "POST", "/api/manga/upload", { lang: "ja", file: new File([await zip({ "10.png": png(5, 7), "9.png": png(5, 6) })], "Band 3.cbz") });
  assert.equal(flat.results[0].status, "imported (no text in it yet)");
  const id = flat.results[0].item_id;
  assert.deepEqual(db.rows("SELECT external_id, title, analysis_status FROM content_items WHERE id = ?", [id]), [["Band 3/Band 3", "Band 3", "no_text"]]);
  const page = await call(db, "GET", `/api/manga/${id}/page/1`);
  assert.deepEqual([page.height, page.ocr], [6, "pending"], "9 comes before 10");
  // the volume's text in one file and its pages in another
  const split = await call(db, "POST", "/api/manga/upload", {
    lang: "ja", file: new File([JSON.stringify({ ...MOKURO, volume_uuid: "u2" })], "V2.mokuro"),
    "file-1": new File([await zip({ "p1.png": png(20, 30), "p2.png": png(20, 30) })], "V2.cbz"),
  });
  assert.deepEqual(split.results.map((r: { status: string }) => r.status), ["imported"]);
  await assert.rejects(call(db, "POST", "/api/manga/upload", { lang: "ja", file: new File([await zip({ "../evil.png": png(1, 1) })], "e.zip") }), /unsafe/);
  await assert.rejects(call(db, "POST", "/api/manga/upload", { lang: "ja", file: new File([await zip({ "a.txt": bytes("x") })], "e.zip") }), /[Nn]o manga pages/);
  assert.deepEqual(pictureSize(png(3, 4)), [3, 4]);
});
