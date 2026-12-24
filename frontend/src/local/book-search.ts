// Searching inside the books and texts on the phone (docs/PEERS.md): the same request and answer as the computer's
// (backend/app/services/text_search.py). The index is a file on the disk (textstore.ts), brought up to date just before
// each search: a text added, changed or taken away since the last one is seen here, however that happened.
import { bookHere } from "./books.ts";
import { pages } from "./content-routes.ts";
import type { LocalDb } from "./db.ts";
import { texts } from "./langstore.ts";
import { type Context, int, LocalApiError, NotHere, requireLanguage, route } from "./router.ts";
import { likePatterns, onDisk, snippet, type Chunk, type PagedChunk, type TextHits, type Texts } from "./textstore.ts";

const TYPES = "('epub', 'pdf', 'article', 'text', 'manga_volume')";
/** What's on your shelves: not a suggestion you never opened, nor what you put away. */
const YOURS =
  `ci.type IN ${TYPES} AND ci.status NOT IN ('dismissed', 'archived') AND (ci.origin != 'scraper' OR ci.last_opened_at IS NOT NULL ` +
  "OR EXISTS (SELECT 1 FROM activity_sessions s WHERE s.content_item_id = ci.id))";
const PER_TEXT = 3;

interface Shelved {
  id: number;
  gid: string;
  type: string;
  title: string;
  creator: string | null;
}

/** The paragraphs in your data with the page each is on. */
function paged(chunks: Chunk[]): PagedChunk[] {
  const all = pages(chunks);
  let at = 0;
  return chunks.map((chunk) => {
    const manga = /^manga:p(\d+):/.exec(chunk.locator);
    if (manga) return { ...chunk, page: Number(manga[1]) };
    while (all[at].end < chunk.seq) at++;
    return { ...chunk, page: all[at].n };
  });
}

const chunksOf = (db: LocalDb, id: number) =>
  db.all<Chunk & Record<string, never>>("SELECT seq, locator, text FROM content_chunks WHERE content_item_id = ? ORDER BY seq", [id]);

/** Put what's new or changed of these texts in the index, and take out what's gone from the library. */
async function bringUpToDate(db: LocalDb, store: Texts, shelf: Shelved[], ctx: Context): Promise<void> {
  const have = new Map((await store.list()).map((t) => [t.gid, t]));
  const gone = [...have.keys()].filter((gid) => db.value("SELECT 1 FROM content_items WHERE gid = ?", [gid]) === null && !have.get(gid)!.kept);
  if (gone.length) await store.drop(gone);
  for (const { id, gid, type } of shelf) {
    const [count, size, last] = db.rows("SELECT COUNT(*), COALESCE(SUM(LENGTH(text)), 0), COALESCE(MAX(id), 0) FROM content_chunks WHERE content_item_id = ?", [id])[0];
    if (Number(count)) {
      const version = `${count}:${size}:${last}`;
      if (have.get(gid)?.version !== version) await store.put(gid, version, false, paged(chunksOf(db, id)));
    } else if (!have.has(gid) && (type === "epub" || type === "pdf")) {
      // read from its file again, if that's here; one that can't be is left out, the others are still searched
      if (ctx.live?.() !== false) await onDisk.book(db, id).catch(() => null);
    }
  }
}

/** Without the index (a browser that gives the app no disk): the texts in your data are read through. */
function readThrough(db: LocalDb, shelf: Shelved[], q: string, limit: number, offset: number): TextHits[] {
  const patterns = likePatterns(q);
  const out: TextHits[] = [];
  for (const { id, gid } of shelf) {
    const seqs = new Set(
      db.rows(`SELECT seq FROM content_chunks WHERE content_item_id = ? AND (${patterns.map(() => "text LIKE ? ESCAPE '\\'").join(" OR ")}) ORDER BY seq`, [id, ...patterns]).map((r) => Number(r[0])),
    );
    if (!seqs.size) continue;
    const found = paged(chunksOf(db, id)).filter((c) => seqs.has(c.seq));
    out.push({
      gid, total: found.length,
      hits: found.slice(offset, offset + limit).map((c) => ({ page: c.page, seq: c.seq, locator: c.locator.split("|")[0], ...snippet(c.text, q) })),
    });
  }
  return out;
}

route("GET", /^\/api\/content\/(?:(\d+)\/)?search$/, async (db, m, query, _b, ctx) => {
  const q = (query.get("q") ?? "").trim().split(/\s+/).join(" ").slice(0, 100);
  if (!q) throw new LocalApiError(422, "what to look for");
  const one = m[1];
  const lang = one ? "" : requireLanguage(db, query.get("lang"));
  const limit = one ? int(query.get("limit"), 30, 1, 100) : PER_TEXT;
  const offset = one ? int(query.get("offset"), 0, 0, 100_000) : 0;
  const shelf = db.all<Shelved & Record<string, never>>(
    `SELECT ci.id, ci.gid, ci.type, ci.title, ci.creator FROM content_items ci WHERE ${one ? `ci.id = ? AND ci.type IN ${TYPES}` : `ci.language_code = ? AND ${YOURS}`} ` +
      "ORDER BY COALESCE(ci.last_opened_at, ci.added_at) DESC, ci.id DESC",
    [one ? Number(one) : lang],
  );
  // a book that isn't on this phone is searched by the computer that has it
  if (one && !shelf.length) throw ctx.alone ? new LocalApiError(404, "no such item") : new NotHere();
  if (one && !(await bookHere(db, shelf[0].id))) {
    if (ctx.alone) throw new LocalApiError(404, "This book's file isn't on this phone. Add the file again to search it.");
    throw new NotHere();
  }
  let found: TextHits[];
  const store = texts();
  try {
    if (!store) throw new Error("no store");
    await bringUpToDate(db, store, shelf, ctx);
    found = await store.search({ gids: shelf.map((s) => s.gid), q, limit, offset });
  } catch {
    found = readThrough(db, shelf, q, limit, offset);
  }
  const byGid = new Map(found.map((f) => [f.gid, f]));
  const items = shelf.filter((s) => byGid.has(s.gid)).map((s) => ({
    item: { id: s.id, type: s.type, title: s.title, creator: s.creator }, total: byGid.get(s.gid)!.total, hits: byGid.get(s.gid)!.hits,
  }));
  const total = items.reduce((n, i) => n + i.total, 0);
  return { q, total, items: items.slice(0, 40), next_offset: one && offset + limit < total ? offset + limit : null };
}, "offline");
