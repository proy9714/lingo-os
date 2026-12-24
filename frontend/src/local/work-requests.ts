// Work the phone asks a computer to do, and which whole files it keeps (docs/PEERS.md, phase F). A port of
// backend/app/services/work_requests.py: a request is a row of your data, so asking works offline and goes with the
// next sync; a computer that can do it says so in a claim of its own, and its result comes back as a file
// (file-sync.ts). The phone itself never takes a request.
import { getItem } from "./api.ts";
import { device } from "./changelog.ts";
import type { LocalDb } from "./db.ts";
import { dropFile, fileState, keepFile } from "./file-sync.ts";
import { LocalApiError, nowOf, route } from "./router.ts";

const TYPES: Record<string, string[]> = { transcribe: ["youtube", "video", "audio", "podcast_episode"], "manga-ocr": ["manga_volume"] };

export type RequestStatus = "waiting" | "working" | "done" | "failed" | "cancelled";
export interface WorkRequest {
  id: number;
  item_id: number;
  what: string;
  asked_at: string;
  title: string;
  type: string;
  language: string;
  status: RequestStatus;
  note: string | null;
  device: string | null;
}
export interface Ability {
  computers: number;
  ready: boolean;
  why: string | null;
}
interface Claim {
  device: string;
  claimed: string;
  state: string;
  error: string | null;
}

/** How a request stands, from what each computer said about it (work_requests.py status_of): of two that took it, the
 * earlier by clock has it. */
export function statusOf(cancelled: boolean, claims: Claim[]): [RequestStatus, string | null, string | null] {
  const by = (state: string) => claims.filter((c) => c.state === state).sort((a, b) => (a.claimed < b.claimed ? -1 : 1));
  const [done, taken, failed, blocked] = ["done", "taken", "failed", "blocked"].map(by);
  if (done.length) return ["done", null, done[0].device];
  if (cancelled) return ["cancelled", null, null];
  if (taken.length) return ["working", null, taken[0].device];
  if (failed.length) return ["failed", failed.at(-1)!.error, failed.at(-1)!.device];
  if (blocked.length) return ["waiting", blocked[0].error, blocked[0].device];
  return ["waiting", null, null];
}

export function requests(db: LocalDb, itemId: number | null = null): WorkRequest[] {
  const names = new Map(db.rows("SELECT device, name FROM device_abilities").map((r) => [String(r[0]), String(r[1])]));
  return db.rows(
    "SELECT r.id, r.content_item_id, r.what, r.attempt, r.asked_at, r.cancelled_at, ci.title, ci.type, ci.language_code " +
      "FROM work_requests r JOIN content_items ci ON ci.id = r.content_item_id WHERE ? IS NULL OR r.content_item_id = ? " +
      "ORDER BY r.asked_at DESC, r.id DESC",
    [itemId, itemId],
  ).map(([id, item, what, attempt, asked, cancelled, title, type, language]) => {
    const claims = db.all<Claim & Record<string, never>>(
      "SELECT device, claimed, state, error FROM work_claims WHERE content_item_id = ? AND what = ? AND attempt = ?", [item, what, attempt],
    );
    const [status, note, by] = statusOf(cancelled !== null, claims);
    return {
      id: Number(id), item_id: Number(item), what: String(what), asked_at: String(asked), title: String(title), type: String(type),
      language: String(language), status, note, device: by === null ? null : (names.get(by) ?? null),
    };
  });
}

export function abilities(db: LocalDb): Record<string, Ability> {
  const known = db.rows("SELECT abilities_json FROM device_abilities ORDER BY device").map((r) => JSON.parse(String(r[0])) as Record<string, { ready?: boolean; why?: string | null }>);
  return Object.fromEntries(
    Object.keys(TYPES).map((what) => {
      const each = known.map((a) => a[what]).filter(Boolean);
      const ready = each.some((a) => a.ready);
      return [what, { computers: known.length, ready, why: ready ? null : (each.find((a) => a.why)?.why ?? null) }];
    }),
  );
}

export function ask(db: LocalDb, itemId: number, what: string, now = new Date()): WorkRequest {
  if (!(what in TYPES)) throw new LocalApiError(400, "no device can be asked for that");
  if (!TYPES[what].includes(String(getItem(db, itemId).type))) {
    throw new LocalApiError(400, what === "transcribe" ? "this item has nothing to transcribe" : "only manga pages can be read this way");
  }
  const current = () => requests(db, itemId).find((r) => r.what === what);
  const known = current();
  if (known && (known.status === "waiting" || known.status === "working")) return known;
  db.run(
    "INSERT INTO work_requests (content_item_id, what, attempt, asked_by, asked_at) VALUES (?, ?, 1, ?, ?) ON CONFLICT(content_item_id, what) " +
      "DO UPDATE SET attempt = work_requests.attempt + 1, asked_by = excluded.asked_by, asked_at = excluded.asked_at, cancelled_at = NULL",
    [itemId, what, device(db), now.toISOString()],
  );
  return current()!;
}

function requestOf(db: LocalDb, id: number): WorkRequest {
  const found = requests(db).find((r) => r.id === id);
  if (!found) throw new LocalApiError(404, "no such request");
  return found;
}

route("GET", /^\/api\/work-requests$/, (db, _m, q) => ({ requests: requests(db, q.get("item_id") ? Number(q.get("item_id")) : null), abilities: abilities(db) }));

route("POST", /^\/api\/work-requests$/, (db, _m, _q, body, ctx) => ask(db, Number(body?.item_id), String(body?.what ?? ""), nowOf(ctx)));

route("POST", /^\/api\/work-requests\/(\d+)\/cancel$/, (db, m, _q, _b, ctx) => {
  const id = Number(m[1]);
  if (["waiting", "working"].includes(requestOf(db, id).status)) {
    db.run("UPDATE work_requests SET cancelled_at = ? WHERE id = ?", [nowOf(ctx).toISOString(), id]);
  }
  return requestOf(db, id);
});

route("POST", /^\/api\/work-requests\/(\d+)\/retry$/, (db, m, _q, _b, ctx) => {
  const row = requestOf(db, Number(m[1]));
  return ask(db, row.item_id, row.what, nowOf(ctx));
});

// the book's or volume's own file: is it on this phone, does another device have it, is it to be fetched
route("GET", /^\/api\/files\/(\d+)$/, (db, m) => fileState(db, Number(m[1])));
route("POST", /^\/api\/files\/(\d+)\/keep$/, (db, m) => (keepFile(db, Number(m[1]), true), fileState(db, Number(m[1]))));
route("DELETE", /^\/api\/files\/(\d+)\/keep$/, async (db, m) => {
  await dropFile(db, Number(m[1]));
  return fileState(db, Number(m[1]));
});
