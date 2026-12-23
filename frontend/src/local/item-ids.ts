// The computer numbers content items its own way; its answers name each item by its global id too (`_gid`,
// `content_item_gid`, `item_gid`: backend/app/sync/item_ids.py). Here those become this copy's own numbers, so opening,
// hiding or saving something the computer found acts on the same item on the phone.
import type { LocalDb } from "./db.ts";

const KEYS = [["_gid", "id"], ["item_gid", "item_id"], ["content_item_gid", "content_item_id"]] as const;
const GONE = new Set(["dismissed", "archived", "finished"]);

type Entry = Record<string, unknown>;

function find(db: LocalDb, gid: unknown): { id: number; status: string } | null {
  return db.get<{ id: number; status: string }>("SELECT id, status FROM content_items WHERE gid = ?", [String(gid)]) ?? null;
}

/** Whether the answer has an item this copy doesn't have yet. */
export function missingItems(db: LocalDb, data: unknown): boolean {
  if (Array.isArray(data)) return data.some((entry) => missingItems(db, entry));
  if (!data || typeof data !== "object") return false;
  const entry = data as Entry;
  if (KEYS.some(([gid]) => entry[gid] !== undefined && !find(db, entry[gid]))) return true;
  return Object.values(entry).some((value) => missingItems(db, value));
}

/** The answer with this copy's numbers. An item this copy hasn't got is left out (null) rather than opening another
 * one; suggestions beside a video also leave out what you've since finished or hidden here. */
export function toLocalIds<T>(db: LocalDb, path: string, data: T): T {
  const suggestions = /\/related$/.test(path);
  const DROP = Symbol("drop");
  const walk = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(walk).filter((entry) => entry !== DROP);
    if (!value || typeof value !== "object") return value;
    const out: Entry = {};
    for (const [key, inner] of Object.entries(value as Entry)) {
      const next = walk(inner);
      out[key] = next === DROP ? null : next;
    }
    for (const [gid, id] of KEYS) {
      if (out[gid] === undefined) continue;
      const here = find(db, out[gid]);
      delete out[gid];
      if (id === "id" && (!here || (suggestions && GONE.has(here.status)))) return DROP;
      out[id] = here?.id ?? null;
    }
    return out;
  };
  const result = walk(data);
  return (result === DROP ? null : result) as T;
}
