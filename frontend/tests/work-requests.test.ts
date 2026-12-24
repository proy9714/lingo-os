// Asking a computer for work, and whole files between devices (src/local/work-requests.ts, file-sync.ts): run with `npm test`.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

import { answer, LocalApiError } from "../src/local/api.ts";
import { missing, receive, start, versions } from "../src/local/changelog.ts";
import type { LocalDb } from "../src/local/db.ts";
import { CHUNK, keepFile, listOwnFiles, moveFiles, wantedFiles } from "../src/local/file-sync.ts";
import { importBookFile } from "../src/local/books.ts";
import { type Disk, setDisk } from "../src/local/library-files.ts";
import { hashOf, Sha256 } from "../src/local/sha256.ts";
import { statusOf, type WorkRequest } from "../src/local/work-requests.ts";
import { zip } from "../src/local/zip.ts";
import { fromBase64, memoryDisk } from "./tools/files.ts";
import { addGerman, phone } from "./helpers.ts";

const sha = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");
const text = (value: string) => new Uint8Array(new TextEncoder().encode(value));
const call = async <T>(db: LocalDb, method: string, path: string, body: Record<string, unknown> | null = null) => {
  const url = new URL(path, "http://phone");
  return (await answer(db, method, url.pathname, url.searchParams, body, { alone: true, offline: true })) as T;
};

function setUp(): { db: LocalDb; disk: Disk & { files: Map<string, Blob> } } {
  const disk = memoryDisk();
  setDisk(disk);
  const db = phone();
  addGerman(db);
  return { db, disk };
}

const add = (db: LocalDb, type: string, external: string, title = "Etwas") =>
  db.run(
    "INSERT INTO content_items (language_code, type, title, origin, source, external_id, status) VALUES ('de', ?, ?, 'user_added', ?, ?, 'library')",
    [type, title, type === "youtube" ? "youtube" : "upload", external],
  ).lastId;

const list = (db: LocalDb, item: number, role: string, data: Uint8Array, name = "file", as = sha(data)) =>
  db.run("INSERT INTO content_files (content_item_id, role, sha256, bytes, name, listed_at) VALUES (?, ?, ?, ?, ?, '2026-01-01')", [item, role, as, data.length, name]);

/** A computer that has these files and lacks those. */
function computer(has: Uint8Array[], lacks: { sha256: string; bytes: number; have: number }[] = []) {
  const files = new Map(has.map((data) => [sha(data), data]));
  const got = new Map<string, Uint8Array>();
  const log: { path: string; offset?: number }[] = [];
  let breakAfter = Infinity;
  const hub = {
    log, got, files,
    breakAfter: (n: number) => (breakAfter = n),
    call: async <T>(path: string, message: Record<string, unknown>): Promise<T> => {
      if (log.length >= breakAfter) throw new Error("the connection was lost");
      log.push({ path, offset: message.offset as number });
      if (path.endsWith("/want")) return { files: lacks } as T;
      const [name, offset] = [String(message.sha256), Number(message.offset)];
      if (path.endsWith("/get")) {
        const data = files.get(name);
        if (!data) return { error: "this device doesn't have that file" } as T;
        return { bytes: data.length, b64: Buffer.from(data.subarray(offset, offset + CHUNK)).toString("base64") } as T;
      }
      const before = got.get(name) ?? new Uint8Array();
      const data = fromBase64(String(message.b64));
      if (offset === before.length) got.set(name, new Uint8Array([...before, ...data]));
      return { received: got.get(name)!.length, done: got.get(name)!.length === lacks.find((l) => l.sha256 === name)!.bytes } as T;
    },
  };
  return hub;
}

const TRANSCRIPT = text(JSON.stringify({ format: "lingo-transcript", version: 1, language: "de", kind: "whisper", cues: [[0, 1500, "Das Haus ist groß."], [1500, 3000, "Ich gehe heim."]] }));

async function epub(words = 200): Promise<Uint8Array<ArrayBuffer>> {
  const chapter = `<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Eins</title></head><body><h1>Eins</h1>${"<p>Das Haus ist groß und der Hund schläft.</p>".repeat(words)}</body></html>`;
  return zip({
    mimetype: text("application/epub+zip"),
    "META-INF/container.xml": text('<?xml version="1.0"?><container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0"><rootfiles><rootfile full-path="c.opf" media-type="application/oebps-package+xml"/></rootfiles></container>'),
    "c.opf": text('<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="i"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="i">x</dc:identifier><dc:title>Das Buch</dc:title><dc:language>de</dc:language></metadata><manifest><item id="a" href="a.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="a"/></spine></package>'),
    "a.xhtml": text(chapter),
  }, new Date(2026, 0, 1));
}

test("a hash made a piece at a time is the same", async () => {
  for (const size of [0, 1, 55, 56, 63, 64, 65, 1000, 100_000]) {
    const data = Uint8Array.from({ length: size }, (_, i) => (i * 7 + size) & 255);
    assert.equal(await hashOf(new Blob([data])), sha(data), String(size));
    assert.equal(new Sha256().update(data.subarray(0, size >> 1)).update(data.subarray(size >> 1)).hex(), sha(data), String(size));
  }
});

test("asking works offline, can be taken back, and asked again", async () => {
  const { db } = setUp();
  const item = add(db, "youtube", "abcdefghijk");
  const asked = await call<WorkRequest>(db, "POST", "/api/work-requests", { item_id: item, what: "transcribe" });
  assert.equal(asked.status, "waiting");
  assert.equal((await call<WorkRequest>(db, "POST", "/api/work-requests", { item_id: item, what: "transcribe" })).id, asked.id);
  const found = await call<{ requests: WorkRequest[]; abilities: Record<string, { computers: number }> }>(db, "GET", `/api/work-requests?item_id=${item}`);
  assert.equal(found.requests.length, 1);
  assert.equal(found.abilities.transcribe.computers, 0); // no computer has said what it can do: the screen says one is needed
  assert.equal((await call<WorkRequest>(db, "POST", `/api/work-requests/${asked.id}/cancel`)).status, "cancelled");
  assert.equal((await call<WorkRequest>(db, "POST", `/api/work-requests/${asked.id}/retry`)).status, "waiting");
  assert.equal(db.value("SELECT attempt FROM work_requests"), 2);
  for (const [body, status] of [[{ item_id: item, what: "run-a-command" }, 400], [{ item_id: item, what: "manga-ocr" }, 400], [{ item_id: 99, what: "transcribe" }, 404]] as const) {
    await assert.rejects(call(db, "POST", "/api/work-requests", body), (e: unknown) => e instanceof LocalApiError && e.status === status);
  }
  assert.ok(missing(db, {}, 1000).entries.some((e) => e.entity === "work_requests")); // it goes with the next sync
});

test("of two computers that took it, the earlier by clock has it", () => {
  const claim = (device: string, claimed: string, state: string, error: string | null = null) => ({ device, claimed, state, error });
  assert.deepEqual(statusOf(false, [claim("B", "2", "taken"), claim("A", "1", "taken")]), ["working", null, "A"]);
  assert.deepEqual(statusOf(false, [claim("B", "2", "blocked", "no tool"), claim("A", "1", "taken")]), ["working", null, "A"]);
  assert.deepEqual(statusOf(false, [claim("B", "2", "blocked", "no tool")]), ["waiting", "no tool", "B"]);
  assert.deepEqual(statusOf(true, [claim("A", "1", "taken")]), ["cancelled", null, null]);
  assert.deepEqual(statusOf(false, [claim("A", "1", "failed", "why")]), ["failed", "why", "A"]);
});

test("a transcript made on the computer arrives, with its level", async () => {
  const { db } = setUp();
  const item = add(db, "youtube", "abcdefghijk");
  list(db, item, "transcript", TRANSCRIPT);
  assert.deepEqual(await moveFiles(db, computer([TRANSCRIPT]).call), { sent: 0, fetched: 1, problems: [] });
  assert.equal(db.value("SELECT COUNT(*) FROM transcript_cues"), 2);
  assert.equal(db.value("SELECT kind FROM transcripts"), "whisper");
  assert.equal(db.value("SELECT word_count FROM content_items WHERE id = ?", [item]), 7); // its words are counted: a level follows from them
  assert.deepEqual(await wantedFiles(db), []);
});

test("a book comes only when asked for, and a broken transfer goes on where it stopped", async () => {
  const { db, disk } = setUp();
  const book = await epub();
  // larger than one piece: what follows a zip's end is not its business
  const large = new Uint8Array(CHUNK * 2 + book.length);
  large.set(crypto.getRandomValues(new Uint8Array(1000)));
  large.set(book, CHUNK * 2);
  const item = add(db, "epub", "0123456789_Buch.epub", "Das Buch");
  list(db, item, "book", book, "Buch.epub");
  const hub = computer([book]);
  assert.equal((await moveFiles(db, hub.call)).fetched, 0);
  keepFile(db, item, true);
  assert.deepEqual(await moveFiles(db, hub.call), { sent: 0, fetched: 1, problems: [] });
  const state = await call<{ here: boolean; keep: boolean }>(db, "GET", `/api/files/${item}`);
  assert.deepEqual([state.here, state.keep], [true, true]);
  assert.equal(db.value("SELECT COUNT(*) FROM content_items WHERE type = 'epub'"), 1); // it joined the item that came with the sync
  assert.equal([...disk.files.keys()].filter((k) => k.startsWith("blobs/")).length, 0);

  // one in three pieces, cut off after the first
  const other = add(db, "epub", "9876543210_Zwei.epub", "Zwei");
  list(db, other, "book", large, "Zwei.epub");
  keepFile(db, other, true);
  const slow = computer([large]);
  slow.breakAfter(2);
  await assert.rejects(moveFiles(db, slow.call), /lost/);
  assert.equal((await call<{ received: number }>(db, "GET", `/api/files/${other}`)).received, CHUNK);
  slow.breakAfter(Infinity);
  await moveFiles(db, slow.call);
  assert.deepEqual(slow.log.filter((l) => l.path.endsWith("/get")).map((l) => l.offset), [0, CHUNK, CHUNK * 2]);
});

test("wrong bytes are refused and start again; an unreadable file isn't asked for again", async () => {
  const { db } = setUp();
  const item = add(db, "youtube", "abcdefghijk");
  list(db, item, "transcript", TRANSCRIPT);
  const lying = computer([]);
  const forged = TRANSCRIPT.slice();
  forged[forged.length - 10] ^= 1;
  lying.files.set(sha(TRANSCRIPT), forged);
  const moved = await moveFiles(db, lying.call);
  assert.match(moved.problems[0], /damaged/);
  assert.equal(db.value("SELECT COUNT(*) FROM transcripts"), 0);
  assert.equal((await wantedFiles(db)).length, 1);
  const rubbish = text("not a transcript");
  db.run("DELETE FROM content_files");
  list(db, item, "transcript", rubbish);
  assert.equal((await moveFiles(db, computer([rubbish]).call)).problems.length, 1);
  assert.deepEqual(await wantedFiles(db), []);
});

test("a book added on the phone is listed, and given to a computer that lacks it", async () => {
  const { db } = setUp();
  const book = await epub();
  const item = await importBookFile(db, "de", "Buch.epub", book);
  assert.equal(await listOwnFiles(db), 1);
  assert.equal(await listOwnFiles(db), 0);
  assert.equal(db.value("SELECT sha256 FROM content_files WHERE content_item_id = ?", [item]), sha(book));
  // no path leaves the phone
  assert.ok(missing(db, {}, 1000).entries.every((e) => !("local_path" in (e.data ?? {}))));
  const lacks = [{ sha256: sha(book), bytes: book.length, have: 0 }, { sha256: sha("other"), bytes: 5, have: 0 }];
  const hub = computer([], lacks);
  assert.equal((await moveFiles(db, hub.call)).sent, 1);
  assert.equal(sha(hub.got.get(sha(book))!), sha(book));
  assert.equal(hub.got.size, 1); // a hash the log doesn't name isn't answered
});

test("a computer not updated yet is left alone", async () => {
  const { db } = setUp();
  const old = async () => {
    throw Object.assign(new Error("Not Found"), { status: 404 });
  };
  assert.deepEqual(await moveFiles(db, old), { sent: 0, fetched: 0, problems: [] });
});

test("changes kept from before the update make their rows", () => {
  const { db } = setUp();
  const other = phone("COMPUTER");
  addGerman(other);
  receive(db, missing(other, versions(db), 1000).entries);
  other.run("INSERT INTO device_abilities (device, machine, name, updated_at) VALUES ('COMPUTER', 'M', 'Desk', '2026-01-01')");
  // as an app without the table leaves it: in the log, with a note that it couldn't be merged
  receive(db, missing(other, versions(db), 1000).entries);
  db.run("UPDATE sync_clock SET capture = 0");
  db.run("DELETE FROM device_abilities");
  db.run("UPDATE sync_clock SET capture = 1");
  const errors = { count: 1, recent: [{ hlc: "1", error: "unknown entity or op device_abilities insert", at: "x" }] };
  db.run("INSERT INTO app_settings (key, value_json, updated_at) VALUES ('sync.merge_errors', ?, 'x')", [JSON.stringify(errors)]);
  assert.equal(start(db, "PHONE").caught_up, 1);
  assert.equal(db.value("SELECT name FROM device_abilities"), "Desk");
  assert.equal(start(db, "PHONE").caught_up, 0);
});

test("a book deleted from the phone doesn't come back by itself", async () => {
  const { db } = setUp();
  const book = await epub();
  const item = add(db, "epub", "0123456789_Buch.epub", "Das Buch");
  list(db, item, "book", book, "Buch.epub");
  keepFile(db, item, true);
  await moveFiles(db, computer([book]).call);
  await call(db, "DELETE", `/api/content/${item}`);
  assert.deepEqual(await wantedFiles(db), []);
  keepFile(db, item, true); // asked for again: it does
  assert.equal((await wantedFiles(db)).length, 1);
});

test("text read on the computer goes onto the pages here, under your corrections", async () => {
  const { db } = setUp();
  db.run("INSERT INTO languages (code, name, native_name, position) VALUES ('ja', 'Japanese', '日本語', 2)");
  const item = db.run("INSERT INTO content_items (language_code, type, title, origin, source, external_id, status) VALUES ('ja', 'manga_volume', 'Vol', 'user_added', 'mokuro', 'u', 'library')").lastId;
  db.run("INSERT INTO manga_pages (content_item_id, page_index, image_path, width, height, ocr_status) VALUES (?, 0, 'library/manga/ja/x/volume/p1.png', 10, 10, 'pending')", [item]);
  db.run("INSERT INTO manga_corrections (content_item_id, page_index, seq, lines_json, corrected_at) VALUES (?, 0, 1, '[\"走る。\"]', 'x')", [item]);
  const read = text(JSON.stringify({ pages: [{ img_path: "p1.png", ocr: true, blocks: [{ box: [1, 1, 5, 5], vertical: true, lines: ["今日は", "晴れ。"] }, { box: [5, 5, 9, 9], lines: ["歩く。"] }] }] }));
  list(db, item, "mokuro", read, "volume.mokuro");
  assert.deepEqual(await moveFiles(db, computer([read]).call), { sent: 0, fetched: 1, problems: [] });
  assert.deepEqual(db.rows("SELECT text FROM manga_text_blocks ORDER BY seq").flat(), ["今日は晴れ。", "走る。"]);
  assert.deepEqual(db.rows("SELECT text FROM content_chunks ORDER BY seq").flat(), ["今日は晴れ。", "走る。"]);
  assert.equal(db.value("SELECT ocr_status FROM manga_pages"), "done");
});
