// The texts on the phone's disk, and the search inside them: a SQLite file of its own beside the dictionaries
// (langstore.worker.ts), because your data's own SQLite lives in the phone's memory and has no full-text search.
//
//   a book's or PDF's text is kept only here (`kept`): a long one would weigh on the memory for good. It can be made
//   again from the book's file (books.ts).
//   an article, a pasted text or a manga's bubbles are in your data; here is a copy to search, renewed when it changes
//   (book-search.ts).
//
// Texts are named by their item's global id, the same after a backup is put back. The index is of three-letter pieces
// (trigrams), as the computer's content_fts, so it finds words inside Japanese and Chinese too.
import type { LocalDb, Migration } from "./db.ts";
import type { Context } from "./router.ts";

/** A paragraph of a text: its place in it, and its page in the reader. */
export interface Chunk {
  seq: number;
  locator: string;
  text: string;
}
export interface PagedChunk extends Chunk {
  page: number;
}

export interface Hit {
  page: number;
  seq: number;
  locator: string;
  before: string;
  match: string;
  after: string;
}
export interface TextHits {
  gid: string;
  total: number;
  hits: Hit[];
}
export interface SearchRequest {
  gids: string[];
  q: string;
  /** how many places to show of each text, and from which one */
  limit: number;
  offset: number;
}

/** The store as the app asks it (from the worker, or in the tests directly). */
export interface Texts {
  list(): Promise<{ gid: string; version: string; kept: boolean }[]>;
  put(gid: string, version: string, kept: boolean, chunks: PagedChunk[]): Promise<void>;
  read(gid: string): Promise<Chunk[] | null>;
  drop(gids: string[]): Promise<void>;
  search(request: SearchRequest): Promise<TextHits[]>;
}

/** How a book's or PDF's paragraphs are read when they're kept here and not in your data: books.ts puts it in. */
export const onDisk: { book(db: LocalDb, itemId: number, ctx?: Context): Promise<Chunk[] | null> } = { book: async () => null };

export const TEXTS_SCHEMA: Migration[] = [{
  version: "0001_texts",
  sql: `
CREATE TABLE texts (gid TEXT PRIMARY KEY, version TEXT NOT NULL, kept INTEGER NOT NULL, complete INTEGER NOT NULL DEFAULT 0);
CREATE TABLE chunks (id INTEGER PRIMARY KEY, gid TEXT NOT NULL, seq INTEGER NOT NULL, page INTEGER NOT NULL, locator TEXT NOT NULL,
  text TEXT NOT NULL, UNIQUE (gid, seq));
CREATE VIRTUAL TABLE chunks_fts USING fts5(text, content='chunks', content_rowid='id', tokenize='trigram');
CREATE TRIGGER chunks_ai AFTER INSERT ON chunks BEGIN INSERT INTO chunks_fts(rowid, text) VALUES (new.id, new.text); END;
CREATE TRIGGER chunks_ad AFTER DELETE ON chunks BEGIN INSERT INTO chunks_fts(chunks_fts, rowid, text) VALUES ('delete', old.id, old.text); END;`,
}];

const [BEFORE, AFTER] = [50, 90];

/** The place found, with what stands around it. */
export function snippet(text: string, q: string): { before: string; match: string; after: string } {
  const lower = text.toLowerCase();
  // (a few letters change length in lower case: the place can't be shown exactly then, only the paragraph's start)
  const at = lower.length === text.length ? lower.indexOf(q.toLowerCase()) : text.indexOf(q);
  if (at < 0) return { before: "", match: "", after: text.slice(0, BEFORE + AFTER) + (text.length > BEFORE + AFTER ? "…" : "") };
  const [from, end, to] = [Math.max(0, at - BEFORE), at + q.length, Math.min(text.length, at + q.length + AFTER)];
  return { before: (from ? "…" : "") + text.slice(from, at), match: text.slice(at, end), after: text.slice(end, to) + (to < text.length ? "…" : "") };
}

/** One or two letters are too short for the index: the texts are read through, in the ways the letters may be written. */
export function likePatterns(q: string): string[] {
  const written = new Set([q, q.toLowerCase(), q.toUpperCase(), q.slice(0, 1).toUpperCase() + q.slice(1).toLowerCase()]);
  return [...written].map((form) => `%${form.replace(/[\\%_]/g, "\\$&")}%`);
}
export const isShort = (q: string) => [...q].length < 3;
export const ftsPhrase = (q: string) => `"${q.replaceAll('"', '""')}"`;

const BATCH = 500;
const MOST_PLACES = 20_000;

export class TextStore {
  private readonly db: LocalDb;
  constructor(db: LocalDb) {
    this.db = db;
    // texts cut off while they were written (the app was closed)
    this.drop(db.rows("SELECT gid FROM texts WHERE complete = 0").map((r) => String(r[0])));
  }

  list(): { gid: string; version: string; kept: boolean }[] {
    return this.db.rows("SELECT gid, version, kept FROM texts WHERE complete = 1").map(([gid, version, kept]) => ({ gid: String(gid), version: String(version), kept: Boolean(kept) }));
  }

  /** In steps, so a dictionary lookup needn't wait for a whole book. `rest`: between two steps. */
  async put(gid: string, version: string, kept: boolean, chunks: PagedChunk[], rest: () => Promise<void> = async () => undefined): Promise<void> {
    this.drop([gid]);
    this.db.run("INSERT INTO texts (gid, version, kept) VALUES (?, ?, ?)", [gid, version, kept]);
    for (let i = 0; i < chunks.length; i += BATCH) {
      this.db.tx(() =>
        this.db.insertMany(
          "INSERT INTO chunks (gid, seq, page, locator, text) VALUES (?, ?, ?, ?, ?)",
          chunks.slice(i, i + BATCH).map((c) => [gid, c.seq, c.page, c.locator, c.text]),
        ),
      );
      await rest();
    }
    this.db.run("UPDATE texts SET complete = 1 WHERE gid = ?", [gid]);
  }

  read(gid: string): Chunk[] | null {
    if (this.db.value("SELECT 1 FROM texts WHERE gid = ? AND complete = 1", [gid]) === null) return null;
    return this.db.all<Chunk & Record<string, never>>("SELECT seq, locator, text FROM chunks WHERE gid = ? ORDER BY seq", [gid]);
  }

  drop(gids: string[]): void {
    this.db.tx(() => {
      for (const gid of gids) {
        this.db.run("DELETE FROM chunks WHERE gid = ?", [gid]);
        this.db.run("DELETE FROM texts WHERE gid = ?", [gid]);
      }
    });
  }

  search({ gids, q, limit, offset }: SearchRequest): TextHits[] {
    const wanted = JSON.stringify(gids);
    const found = isShort(q)
      ? this.db.rows(
          `SELECT gid, id FROM chunks WHERE gid IN (SELECT value FROM json_each(?)) AND (${likePatterns(q).map(() => "text LIKE ? ESCAPE '\\'").join(" OR ")}) ` +
            `ORDER BY gid, seq LIMIT ${MOST_PLACES}`,
          [wanted, ...likePatterns(q)],
        )
      : this.db.rows(
          "SELECT c.gid, c.id FROM chunks_fts f JOIN chunks c ON c.id = f.rowid WHERE chunks_fts MATCH ? " +
            `AND c.gid IN (SELECT value FROM json_each(?)) ORDER BY c.gid, c.seq LIMIT ${MOST_PLACES}`,
          [ftsPhrase(q), wanted],
        );
    const places = new Map<string, number[]>();
    for (const [gid, id] of found) {
      const ids = places.get(String(gid));
      if (ids) ids.push(Number(id));
      else places.set(String(gid), [Number(id)]);
    }
    return [...places].map(([gid, ids]) => ({
      gid,
      total: ids.length,
      hits: ids.slice(offset, offset + limit).map((id) => {
        const row = this.db.get<PagedChunk & Record<string, never>>("SELECT seq, page, locator, text FROM chunks WHERE id = ?", [id])!;
        return { page: row.page, seq: row.seq, locator: row.locator.split("|")[0], ...snippet(row.text, q) };
      }),
    }));
  }
}
