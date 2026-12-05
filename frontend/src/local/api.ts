// The phone answers the app's requests from its own copy of your data (docs/SYNC.md, phase 3): the same paths and the
// same answers as the computer's API (backend/app/api), for everything that doesn't need the computer's heavy tools.
// What it can't answer (AI, transcription, deep search, …) goes to the computer when it's in reach.
//
// Each handler mirrors a Python one; backend/tests/test_phone_copy.py sends the same requests to both and compares.
// Changes go into the local database, whose triggers record them in the change log: syncing sends them on.
import { LANGUAGE_CATALOG, type CatalogEntry } from "../generated/languages.ts";
import { ensureLexeme } from "./changelog.ts";
import type { LocalDb, Row } from "./db.ts";

export class LocalApiError extends Error {
  readonly status: number;
  constructor(status: number, detail: string) {
    super(detail);
    this.status = status;
  }
}

/** What the browser side provides: dictionary entries saved on the phone, and the clock (tests pin it). */
export interface Context {
  dictionary?: (lang: string, lemma: string, reading: string) => Promise<unknown[]> | unknown[];
  now?: () => Date;
  defaultGoalMinutes?: number;
}

type Query = URLSearchParams;
type Body = Record<string, unknown> | null;
type Handler = (db: LocalDb, match: RegExpMatchArray, query: Query, body: Body, ctx: Context) => unknown;

// `alone`: answered here only when the phone is used without a computer (paired, the computer does it: adding a
// language there also downloads its word splitter and dictionary)
const routes: [string, RegExp, Handler, boolean][] = [];
const route = (method: string, pattern: RegExp, handler: Handler, alone = false) => routes.push([method, pattern, handler, alone]);

/** Whether the phone answers this request itself (`alone`: it's used without a computer). */
export function handles(method: string, path: string, alone = false): boolean {
  return routes.some(([m, pattern, , onlyAlone]) => m === method && pattern.test(path) && (alone || !onlyAlone));
}

export async function answer(db: LocalDb, method: string, path: string, query: Query, body: Body, ctx: Context = {}): Promise<unknown> {
  for (const [m, pattern, handler] of routes) {
    const match = path.match(pattern);
    if (m === method && match) return await handler(db, match, query, body, ctx);
  }
  throw new LocalApiError(404, "not available on the phone");
}

// ------------------------------------------------------------------------------------------------ time and helpers

const nowOf = (ctx: Context) => (ctx.now ? ctx.now() : new Date());
export const toIso = (moment: Date) => moment.toISOString();
const pad = (n: number) => String(n).padStart(2, "0");
/** The local calendar day of a stored UTC time, as YYYY-MM-DD. */
export const localDay = (value: string | Date) => {
  const d = typeof value === "string" ? new Date(value) : value;
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};
const localMidnight = (day: string) => {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(y, m - 1, d, 0, 0, 0, 0);
};
const addDays = (day: string, n: number) => {
  const [y, m, d] = day.split("-").map(Number);
  return localDay(new Date(y, m - 1, d + n, 12));
};
/** Python's round(): halves go to the even neighbour. */
export function pyRound(value: number, digits = 0): number {
  const factor = 10 ** digits;
  const x = value * factor;
  const floor = Math.floor(x);
  const diff = x - floor;
  let rounded: number;
  if (Math.abs(diff - 0.5) < 1e-9) rounded = floor % 2 === 0 ? floor : floor + 1;
  else rounded = Math.round(x);
  return rounded / factor;
}
const minutes = (seconds: number) => pyRound(seconds / 60);
export const hours = (seconds: number, digits = 1) => pyRound(seconds / 3600, digits);

const catalog = new Map<string, CatalogEntry>(LANGUAGE_CATALOG.map((l) => [l.code, l]));

function setting<T>(db: LocalDb, key: string, fallback: T): T {
  const raw = db.value<string>("SELECT value_json FROM app_settings WHERE key = ?", [key]);
  if (raw === null) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function putSetting(db: LocalDb, key: string, value: unknown): void {
  db.run(
    "INSERT INTO app_settings (key, value_json, updated_at) VALUES (?, ?, strftime('%Y-%m-%dT%H:%M:%fZ','now')) " +
      "ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at",
    [key, JSON.stringify(value)],
  );
}

function addedCodes(db: LocalDb): string[] {
  return db
    .all<{ code: string }>("SELECT code FROM languages WHERE enabled = 1 ORDER BY position, rowid")
    .map((r) => r.code)
    .filter((code) => catalog.has(code));
}

function requireLanguage(db: LocalDb, code: string | null): string {
  if (!code || db.value("SELECT 1 FROM languages WHERE code = ? AND enabled = 1", [code]) === null) {
    throw new LocalApiError(404, `unknown language '${code}'`);
  }
  return code;
}

const int = (value: string | null, fallback: number, lo: number, hi: number) => {
  const n = value === null || value === "" ? fallback : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(lo, Math.min(hi, Math.trunc(n)));
};

// ------------------------------------------------------------------------------------------------ settings, languages

function languages(db: LocalDb) {
  const rows = db.all<Row>(
    "SELECT code, name, native_name, accent_color, writing_mode, enabled, variant, direction FROM languages WHERE enabled = 1 ORDER BY position, rowid",
  );
  const out = [];
  for (const r of rows) {
    const spec = catalog.get(String(r.code));
    if (!spec) continue;
    const variant = spec.variants.find((v) => v.id === r.variant) ?? spec.variants[0];
    out.push({
      code: r.code, name: r.name, native_name: r.native_name, accent_color: r.accent_color, writing_mode: r.writing_mode,
      enabled: Boolean(r.enabled), variant: variant.id, variant_label: variant.label, locale: variant.locale,
      direction: r.direction || spec.direction, accent_ink: spec.accent_ink, script: spec.script, spaced: spec.spaced, level_alt: spec.level_alt,
    });
  }
  return out;
}

function settings(db: LocalDb, ctx: Context) {
  const goals = setting<Record<string, number>>(db, "goals", {}) ?? {};
  const codes = addedCodes(db);
  const active = setting<string | null>(db, "active_language", null);
  const fallback = ctx.defaultGoalMinutes ?? 60;
  return {
    active_language: active && codes.includes(active) ? active : codes[0] ?? null,
    goals: Object.fromEntries(codes.map((code) => [code, Math.trunc(Number(goals[code] ?? fallback))])),
    tracker_path: null,
  };
}

route("GET", /^\/api\/languages$/, (db) => languages(db));
route("GET", /^\/api\/settings$/, (db, _m, _q, _b, ctx) => settings(db, ctx));
route("PATCH", /^\/api\/settings$/, (db, _m, _q, body, ctx) => {
  const codes = new Set(addedCodes(db));
  db.tx(() => {
    const active = body?.active_language;
    if (active !== undefined && active !== null) {
      if (!codes.has(String(active))) throw new LocalApiError(422, `unknown language '${active}'`);
      putSetting(db, "active_language", active);
    }
    const patch = body?.goals as Record<string, number> | undefined | null;
    if (patch) {
      const unknown = Object.keys(patch).filter((c) => !codes.has(c));
      if (unknown.length) throw new LocalApiError(422, `unknown languages: ${JSON.stringify(unknown.sort())}`);
      if (Object.values(patch).some((m) => !(m >= 1 && m <= 720))) throw new LocalApiError(422, "daily goals must be between 1 and 720 minutes");
      putSetting(db, "goals", { ...(setting<Record<string, number>>(db, "goals", {}) ?? {}), ...patch });
      putSetting(db, "goals_user_edited", true);
    }
  });
  return settings(db, ctx);
});

/** Add a language on the phone (its word splitter and dictionary come with the computer, or simply later). */
route("POST", /^\/api\/languages$/, (db, _m, _q, body, ctx) => {
  const code = String(body?.code ?? "");
  const spec = catalog.get(code);
  if (!spec) throw new LocalApiError(422, `Lingo OS doesn't know the language '${code}'.`);
  if (!spec.available) throw new LocalApiError(422, `${spec.name} is coming in a later version.`);
  const variant = spec.variants.find((v) => v.id === body?.variant) ?? spec.variants[0];
  db.tx(() => {
    const position = Number(db.value("SELECT COALESCE(MAX(position), 0) FROM languages WHERE enabled = 1") ?? 0) + 1;
    db.run(
      "INSERT INTO languages (code, name, native_name, accent_color, writing_mode, direction, variant, position, enabled) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1) ON CONFLICT(code) DO UPDATE SET enabled = 1, variant = COALESCE(excluded.variant, languages.variant), " +
        "position = CASE WHEN languages.enabled = 1 THEN languages.position ELSE excluded.position END",
      [code, spec.name, spec.native_name, spec.accent, spec.writing_mode, spec.direction, variant.id, position],
    );
    const goals = setting<Record<string, number>>(db, "goals", {}) ?? {};
    if (!(code in goals)) putSetting(db, "goals", { ...goals, [code]: ctx.defaultGoalMinutes ?? 60 });
    const codes = addedCodes(db);
    if (!codes.includes(String(setting(db, "active_language", ""))) || codes.length === 1) putSetting(db, "active_language", code);
  });
  return { code, added: true, installing: false };
}, true);

/** Every language Lingo OS teaches, for choosing one on the phone alone (its tools come with a computer later). */
route("GET", /^\/api\/languages\/catalog$/, (db) => {
  const added = new Set(addedCodes(db));
  const variants = new Map(db.rows("SELECT code, variant FROM languages").map(([c, v]) => [String(c), v === null ? null : String(v)]));
  return LANGUAGE_CATALOG.map((s) => ({
    code: s.code, name: s.name, native_name: s.native_name, speakers_millions: s.speakers_millions, accent: s.accent,
    accent_ink: s.accent_ink, direction: s.direction, script: s.script, available: s.available, added: added.has(s.code),
    variant: (s.variants.find((v) => v.id === variants.get(s.code)) ?? s.variants[0]).id,
    variants: s.variants.map((v) => ({ id: v.id, label: v.label })),
    download_mb: 0, has_dictionary: false, installing: false, install: null,
  }));
}, true);

// ------------------------------------------------------------------------------------------------ time spent

export const MODALITY: Record<string, string> = {
  video: "listening", podcast: "listening", audio: "listening", reading: "reading", article: "reading", manga: "reading",
  tutor: "speaking", shadowing: "speaking", conversation: "speaking", class: "mixed", writing: "writing", other: "mixed",
};
const MANUAL = ["video", "podcast", "audio", "reading", "manga", "conversation", "class", "writing", "other"];
const TRACKED = ["video", "podcast", "audio", "reading", "article", "manga", "tutor", "shadowing"];
const MAX_CREDIT = 30;
const IDLE_CLOSE_MS = 2 * 60_000;

function goalMinutes(db: LocalDb, ctx: Context, lang: string): number {
  const goals = setting<Record<string, number>>(db, "goals", {}) ?? {};
  return Math.trunc(Number(goals[lang] ?? ctx.defaultGoalMinutes ?? 60));
}

function todayStats(db: LocalDb, ctx: Context, lang: string) {
  const today = localDay(nowOf(ctx));
  const firstDay = addDays(today, -6);
  const since = toIso(new Date(localMidnight(firstDay).getTime() - 86_400_000));
  const perDay = new Map<string, number>();
  for (let i = 0; i < 7; i++) perDay.set(addDays(firstDay, i), 0);
  for (const [started, seconds] of db.rows(
    "SELECT started_at, active_seconds FROM activity_sessions WHERE language_code = ? AND is_baseline = 0 AND started_at >= ?",
    [lang, since],
  )) {
    const day = localDay(String(started));
    if (perDay.has(day)) perDay.set(day, perDay.get(day)! + Number(seconds));
  }
  const last = db.rows(
    "SELECT started_at, active_seconds, title FROM activity_sessions WHERE language_code = ? AND is_baseline = 0 ORDER BY started_at DESC LIMIT 1",
    [lang],
  )[0];
  let lastDayMinutes = 0;
  if (last) {
    const lastDay = localDay(String(last[0]));
    const lastSince = toIso(new Date(localMidnight(lastDay).getTime() - 86_400_000));
    let total = 0;
    for (const [started, seconds] of db.rows(
      "SELECT started_at, active_seconds FROM activity_sessions WHERE language_code = ? AND is_baseline = 0 AND started_at >= ?",
      [lang, lastSince],
    )) {
      if (localDay(String(started)) === lastDay) total += Number(seconds);
    }
    lastDayMinutes = minutes(total);
  }
  return {
    language: lang,
    date: today,
    today_minutes: minutes(perDay.get(today) ?? 0),
    goal_minutes: goalMinutes(db, ctx, lang),
    last7: [...perDay.entries()].map(([date, seconds]) => ({ date, minutes: minutes(seconds) })),
    last_session: last
      ? { date: localDay(String(last[0])), title: last[2], minutes: minutes(Number(last[1])), day_minutes: lastDayMinutes }
      : null,
  };
}

route("GET", /^\/api\/stats\/today$/, (db, _m, q, _b, ctx) => todayStats(db, ctx, requireLanguage(db, q.get("lang"))));
route("GET", /^\/api\/activity\/recent$/, (db, _m, q) => {
  const lang = requireLanguage(db, q.get("lang"));
  const limit = int(q.get("limit"), 20, 1, 200);
  return db
    .rows(
      "SELECT id, activity, modality, tracking, title, started_at, active_seconds FROM activity_sessions " +
        "WHERE language_code = ? AND is_baseline = 0 ORDER BY started_at DESC LIMIT ?",
      [lang, limit],
    )
    .map((r) => ({ id: r[0], activity: r[1], modality: r[2], tracking: r[3], title: r[4], started_at: r[5], minutes: pyRound(Number(r[6]) / 60) }));
});

const ulidAlphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export function newUlid(now = Date.now()): string {
  let time = now;
  let head = "";
  for (let i = 0; i < 10; i++) {
    head = ulidAlphabet[time % 32] + head;
    time = Math.floor(time / 32);
  }
  const random = crypto.getRandomValues(new Uint8Array(16));
  let tail = "";
  for (let i = 0; i < 16; i++) tail += ulidAlphabet[random[i] % 32];
  return head + tail;
}

route("POST", /^\/api\/activity\/manual$/, (db, _m, _q, body, ctx) => {
  const lang = String(body?.language ?? "");
  const activity = String(body?.activity ?? "");
  const mins = Number(body?.minutes);
  if (!MANUAL.includes(activity)) throw new LocalApiError(422, `unknown activity '${activity}'`);
  if (!(Number.isInteger(mins) && mins >= 1 && mins <= 720)) throw new LocalApiError(422, "minutes must be between 1 and 720");
  if (db.value("SELECT 1 FROM languages WHERE code = ? AND enabled = 1", [lang]) === null) throw new LocalApiError(422, `unknown language '${lang}'`);
  const now = nowOf(ctx);
  const today = localDay(now);
  const day = body?.day ? String(body.day) : today;
  if (day > today) throw new LocalApiError(422, "cannot log time in the future");
  let start: Date;
  if (day === today) start = new Date(Math.max(now.getTime() - mins * 60_000, localMidnight(today).getTime()));
  else {
    const [y, mo, d] = day.split("-").map(Number);
    start = new Date(y, mo - 1, d, 12, 0, 0, 0);
  }
  const end = new Date(start.getTime() + mins * 60_000);
  const clientUuid = newUlid(now.getTime());
  const trim = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
  db.run(
    "INSERT INTO activity_sessions (language_code, activity, modality, tracking, title, started_at, ended_at, active_seconds, notes, client_uuid) " +
      "VALUES (?, ?, ?, 'manual', ?, ?, ?, ?, ?, ?)",
    [lang, activity, MODALITY[activity], trim(body?.title), toIso(start), toIso(end), mins * 60, trim(body?.notes), clientUuid],
  );
  return { client_uuid: clientUuid, language: lang, activity, minutes: mins, date: day };
});

function sweep(db: LocalDb, now: Date) {
  db.run("UPDATE activity_sessions SET is_open = 0 WHERE is_open = 1 AND last_heartbeat_at < ?", [toIso(new Date(now.getTime() - IDLE_CLOSE_MS))]);
  db.run("DELETE FROM activity_sessions WHERE tracking = 'auto' AND is_open = 0 AND active_seconds < 10");
}

function recordProgress(db: LocalDb, itemId: number, positionMs: number | null, durationMs: number | null, now: Date) {
  if (positionMs === null || positionMs === undefined) return;
  const progress = durationMs ? Math.min(1, positionMs / durationMs) : null;
  db.run(
    "UPDATE content_items SET position_ref = :pos, progress = COALESCE(:prog, progress), last_opened_at = :now, " +
      "status = CASE WHEN :prog >= 0.9 THEN 'finished' WHEN status IN ('library', 'candidate') THEN 'in_progress' ELSE status END, " +
      "finished_at = CASE WHEN :prog >= 0.9 AND finished_at IS NULL THEN :now ELSE finished_at END WHERE id = :id",
    { pos: `ms:${Math.trunc(positionMs)}`, prog: progress, now: toIso(now), id: itemId },
  );
}

route("POST", /^\/api\/activity\/heartbeat$/, (db, _m, _q, body, ctx) => {
  const lang = requireLanguage(db, String(body?.lang ?? ""));
  const activity = String(body?.activity ?? "");
  const session = String(body?.session ?? "");
  if (!/^[A-Za-z0-9-]{8,64}$/.test(session)) throw new LocalApiError(422, "bad session id");
  if (!TRACKED.includes(activity)) throw new LocalApiError(422, `activity '${activity}' is not tracked automatically`);
  const credit = Math.max(0, Math.min(Math.trunc(Number(body?.seconds) || 0), MAX_CREDIT));
  const now = nowOf(ctx);
  const itemId = typeof body?.content_item_id === "number" ? body.content_item_id : null;
  return db.tx(() => {
    sweep(db, now);
    const row = db.rows(
      "SELECT id, last_heartbeat_at, active_seconds FROM activity_sessions WHERE client_uuid LIKE ? AND is_open = 1 ORDER BY id DESC LIMIT 1",
      [`${session}%`],
    )[0];
    let sessionId: number;
    let total: number;
    if (row && now.getTime() - new Date(String(row[1])).getTime() <= IDLE_CLOSE_MS) {
      sessionId = Number(row[0]);
      db.run("UPDATE activity_sessions SET active_seconds = active_seconds + ?, last_heartbeat_at = ?, ended_at = ? WHERE id = ?", [
        credit, toIso(now), toIso(now), sessionId,
      ]);
      total = Number(row[2]) + credit;
    } else {
      if (row) db.run("UPDATE activity_sessions SET is_open = 0 WHERE id = ?", [row[0]]);
      const count = Number(db.value("SELECT COUNT(*) FROM activity_sessions WHERE client_uuid LIKE ?", [`${session}%`]));
      sessionId = db.run(
        "INSERT INTO activity_sessions (language_code, activity, modality, tracking, content_item_id, started_at, ended_at, last_heartbeat_at, " +
          "active_seconds, is_open, client_uuid) VALUES (?, ?, ?, 'auto', (SELECT id FROM content_items WHERE id = ?), ?, ?, ?, ?, 1, ?)",
        [lang, activity, MODALITY[activity] ?? "mixed", itemId, toIso(new Date(now.getTime() - credit * 1000)), toIso(now), toIso(now), credit,
          count === 0 ? session : `${session}:${count}`],
      ).lastId;
      total = credit;
    }
    if (itemId !== null) {
      recordProgress(db, itemId, typeof body?.position_ms === "number" ? body.position_ms : null, typeof body?.duration_ms === "number" ? body.duration_ms : null, now);
    }
    return { session_id: sessionId, active_seconds: total };
  });
});

route("POST", /^\/api\/activity\/stop$/, (db, _m, _q, body) => {
  db.run("UPDATE activity_sessions SET is_open = 0 WHERE client_uuid LIKE ? AND is_open = 1", [`${String(body?.session ?? "")}%`]);
  return { stopped: true };
});

// ------------------------------------------------------------------------------------------------ the library

const ITEM_COLUMNS =
  "ci.id, ci.language_code, ci.type, ci.title, ci.creator, ci.source, ci.source_url, ci.external_id, ci.local_path, " +
  "ci.duration_sec, ci.status, ci.progress, ci.position_ref, ci.analysis_status, ci.last_opened_at, ci.metadata_json, " +
  "(SELECT COUNT(*) FROM activity_sessions s WHERE s.content_item_id = ci.id AND s.is_baseline = 0), " +
  "(SELECT MAX(s.started_at) FROM activity_sessions s WHERE s.content_item_id = ci.id), " +
  "(SELECT kind FROM transcripts t WHERE t.content_item_id = ci.id AND t.is_primary = 1), " +
  "cs.coverage, cs.expected_unknown, cs.band, ca.speech_wpm, ci.word_count, ci.page_count, ci.perceived_difficulty, " +
  "COALESCE(cs.estimated, 0), ci.published_at, ci.collection_id, ci.gid";
const ITEM_KEYS = [
  "id", "language", "type", "title", "creator", "source", "url", "external_id", "local_path", "duration_sec", "status", "progress",
  "position_ref", "analysis_status", "last_opened_at", "metadata", "times_watched", "last_watched_at", "transcript_kind", "coverage",
  "expected_unknown", "band", "speech_wpm", "word_count", "page_count", "difficulty", "estimated", "published_at", "collection_id", "gid",
];
const ITEM_FROM =
  "FROM content_items ci LEFT JOIN content_scores cs ON cs.content_item_id = ci.id LEFT JOIN content_analysis ca ON ca.content_item_id = ci.id";
const WATCHED_SQL =
  "(ci.status = 'finished' OR EXISTS (SELECT 1 FROM activity_sessions ws WHERE ws.content_item_id = ci.id AND ws.tracking = 'import'))";
const LATER_SQL = "json_extract(ci.metadata_json, '$.saved_at') IS NOT NULL";
const SHELVES: Record<string, string[]> = {
  watch: ["youtube", "video", "audio"],
  listen: ["podcast_episode"],
  read: ["epub", "pdf", "article", "text"],
  manga: ["manga_volume"],
};

function itemOf(row: unknown[]): Record<string, unknown> {
  const item: Record<string, unknown> = Object.fromEntries(ITEM_KEYS.map((k, i) => [k, row[i]]));
  item.metadata = JSON.parse(String(item.metadata || "{}"));
  return item;
}

export function getItem(db: LocalDb, id: number): Record<string, unknown> {
  const row = db.rows(`SELECT ${ITEM_COLUMNS} ${ITEM_FROM} WHERE ci.id = ?`, [id])[0];
  if (!row) throw new LocalApiError(404, "no such item");
  return itemOf(row);
}

route("GET", /^\/api\/content$/, (db, _m, q) => {
  const lang = requireLanguage(db, q.get("lang"));
  const shelf = q.get("shelf") ?? "watch";
  const state = q.get("state") ?? "all";
  const types = (SHELVES[shelf] ?? SHELVES.watch).map((t) => `'${t}'`).join(", ");
  const where = ["ci.language_code = :l", `ci.type IN (${types})`, "ci.status NOT IN ('dismissed', 'archived')"];
  const params: Record<string, unknown> = { l: lang, limit: int(q.get("limit"), 60, 1, 300), offset: int(q.get("offset"), 0, 0, 1e9) };
  let order = "COALESCE(ci.last_opened_at, (SELECT MAX(s.started_at) FROM activity_sessions s WHERE s.content_item_id = ci.id), ci.added_at)";
  if (state === "watched") {
    where.push(WATCHED_SQL);
    order =
      "MAX(COALESCE(ci.finished_at, ''), COALESCE(ci.last_opened_at, ''), " +
      "COALESCE((SELECT MAX(s.started_at) FROM activity_sessions s WHERE s.content_item_id = ci.id), ''), ci.added_at)";
  } else if (state === "later") {
    where.push(LATER_SQL, "ci.status != 'finished'", `NOT ${WATCHED_SQL}`);
    order = "json_extract(ci.metadata_json, '$.saved_at')";
  } else if (state === "mine") {
    where.push("(ci.origin != 'scraper' OR ci.last_opened_at IS NOT NULL OR EXISTS (SELECT 1 FROM activity_sessions s WHERE s.content_item_id = ci.id))");
  }
  const text = q.get("q");
  if (text) {
    where.push("(ci.title LIKE :q OR ci.creator LIKE :q)");
    params.q = `%${text}%`;
  }
  const kind = q.get("kind");
  if (kind === "local") where.push("ci.source = 'local'");
  else if (kind === "youtube") where.push("ci.source = 'youtube'");
  const clause = where.join(" AND ");
  const { limit: _limit, offset: _offset, ...countParams } = params;
  const total = Number(db.value(`SELECT COUNT(*) FROM content_items ci WHERE ${clause}`, countParams));
  const rows = db.rows(`SELECT ${ITEM_COLUMNS} ${ITEM_FROM} WHERE ${clause} ORDER BY ${order} DESC, ci.id DESC LIMIT :limit OFFSET :offset`, params);
  return { total, items: rows.map(itemOf) };
});

route("GET", /^\/api\/content\/(-?\d+)$/, (db, m, q, _b, ctx) => {
  const item = getItem(db, Number(m[1]));
  if (q.get("peek") !== "true") db.run("UPDATE content_items SET last_opened_at = ? WHERE id = ?", [toIso(nowOf(ctx)), Number(m[1])]);
  return item;
});

route("POST", /^\/api\/content\/(-?\d+)\/read-progress$/, (db, m, _q, body) => {
  const page = Number(body?.page);
  const total = Number(body?.total);
  const progress = total ? Math.min(1, page / total) : 0;
  db.run(
    "UPDATE content_items SET progress = MAX(progress, :p), position_ref = :pos, status = CASE WHEN :p >= 0.98 THEN 'finished' " +
      "WHEN status IN ('library', 'candidate') THEN 'in_progress' ELSE status END WHERE id = :id",
    { p: progress, pos: `page:${page}`, id: Number(m[1]) },
  );
  return { ok: true };
});

function setMetadata(db: LocalDb, id: number, values: Record<string, unknown>) {
  const current = JSON.parse(String(db.value("SELECT metadata_json FROM content_items WHERE id = ?", [id]) ?? "{}")) as Record<string, unknown>;
  db.run("UPDATE content_items SET metadata_json = ? WHERE id = ?", [pyJson({ ...current, ...values }), id]);
}

/** json.dumps() with its default separators, so metadata written here looks like the computer's. */
export function pyJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/"(?:[^"\\]|\\.)*"|[,:]/g, (token) => (token === "," ? ", " : token === ":" ? ": " : token))
    .replace(/[\u0080-￿]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

route("POST", /^\/api\/content\/(-?\d+)\/dismiss$/, (db, m, _q, _b, ctx) => {
  const id = Number(m[1]);
  db.tx(() => {
    const lang = db.value("SELECT language_code FROM content_items WHERE id = ?", [id]);
    db.run("UPDATE content_items SET status = 'dismissed' WHERE id = ?", [id]);
    if (lang) setMetadata(db, id, { dismissed_by_you: 1, dismissed_at: toIso(nowOf(ctx)) });
  });
  return { ok: true };
});

route("POST", /^\/api\/content\/(-?\d+)\/later$/, (db, m, _q, body, ctx) => {
  const id = Number(m[1]);
  getItem(db, id);
  if (body?.later ?? true) {
    db.run(
      "UPDATE content_items SET metadata_json = json_set(metadata_json, '$.saved_at', ?), status = CASE WHEN status = 'candidate' THEN 'library' ELSE status END WHERE id = ?",
      [toIso(nowOf(ctx)), id],
    );
  } else db.run("UPDATE content_items SET metadata_json = json_remove(metadata_json, '$.saved_at') WHERE id = ?", [id]);
  return getItem(db, id);
});

route("POST", /^\/api\/content\/(-?\d+)\/opinion$/, (db, m, _q, body, ctx) => {
  const id = Number(m[1]);
  getItem(db, id);
  const opinion = body?.opinion ?? null;
  if (opinion === null) {
    db.run("UPDATE content_items SET metadata_json = json_remove(metadata_json, '$.opinion', '$.opinion_at') WHERE id = ?", [id]);
  } else {
    if (opinion !== "like" && opinion !== "dislike") throw new LocalApiError(422, "an opinion is one of like, dislike");
    db.run("UPDATE content_items SET metadata_json = json_set(metadata_json, '$.opinion', ?, '$.opinion_at', ?) WHERE id = ?", [opinion, toIso(nowOf(ctx)), id]);
  }
  return getItem(db, id);
});

route("POST", /^\/api\/content\/(-?\d+)\/watched$/, (db, m, _q, body, ctx) => {
  const id = Number(m[1]);
  return db.tx(() => {
    const item = getItem(db, id);
    const meta = item.metadata as Record<string, unknown>;
    if (body?.watched ?? true) {
      if (item.status !== "finished") setMetadata(db, id, { marked_watched: 1, before_mark: { status: item.status, progress: item.progress } });
      db.run("UPDATE content_items SET status = 'finished', progress = 1.0, finished_at = COALESCE(finished_at, ?) WHERE id = ?", [toIso(nowOf(ctx)), id]);
    } else if (item.status === "finished") {
      const before = (meta.before_mark ?? {}) as { status?: string; progress?: number };
      let status = before.status;
      if (status === undefined || status === null || status === "finished") {
        const p = Number(before.progress ?? 0);
        status = p > 0.02 && p < 0.9 ? "in_progress" : "library";
      }
      const progress = meta.before_mark ? Number(before.progress ?? 0) : 0;
      db.run("UPDATE content_items SET status = ?, progress = ?, finished_at = NULL WHERE id = ?", [status, Math.min(progress, 0.89), id]);
      delete meta.before_mark;
      delete meta.marked_watched;
      db.run("UPDATE content_items SET metadata_json = ? WHERE id = ?", [pyJson(meta), id]);
    }
    return getItem(db, id);
  });
});

// ------------------------------------------------------------------------------------------------ words

export const STATUSES = ["seen", "learning", "familiar", "known", "ignored"];
const STATUS_P: Record<string, number> = { learning: 0.3, familiar: 0.75, known: 0.98, ignored: 1.0 };

function event(db: LocalDb, lexemeId: number, name: string, value: string | null, at: string | null = null, itemId: number | null = null) {
  db.run(
    "INSERT INTO word_events (lexeme_id, event, value, content_item_id, created_at) VALUES (?, ?, ?, (SELECT id FROM content_items WHERE id = ?), " +
      "COALESCE(?, strftime('%Y-%m-%dT%H:%M:%fZ','now')))",
    [lexemeId, name, value, itemId, at],
  );
}

export function wordState(db: LocalDb, lexemeId: number) {
  const row = db.rows(
    "SELECT l.id, l.language_code, l.lemma, l.reading, l.pos, l.freq_rank, w.status, w.p_known, w.saved, w.lookups, w.user_gloss, w.user_note, " +
      "w.first_seen_at, w.last_seen_at, (SELECT COUNT(*) FROM word_contexts c WHERE c.lexeme_id = l.id) " +
      "FROM lexemes l LEFT JOIN user_words w ON w.lexeme_id = l.id WHERE l.id = ?",
    [lexemeId],
  )[0];
  if (!row) throw new LocalApiError(404, "no such word");
  const keys = ["lexeme_id", "language", "lemma", "reading", "pos", "rank", "status", "p_known", "saved", "lookups", "user_gloss", "user_note", "first_seen_at", "last_seen_at", "contexts"];
  const state: Record<string, unknown> = Object.fromEntries(keys.map((k, i) => [k, row[i]]));
  state.saved = Boolean(state.saved);
  return state;
}

function contexts(db: LocalDb, lexemeId: number, limit = 20) {
  return db
    .rows("SELECT id, surface, sentence, locator, created_at FROM word_contexts WHERE lexeme_id = ? ORDER BY created_at DESC LIMIT ?", [lexemeId, limit])
    .map((r) => ({ id: r[0], surface: r[1], sentence: r[2], locator: r[3], created_at: r[4] }));
}

export function setStatus(
  db: LocalDb, lang: string, lemma: string, reading: string, status: string,
  opts: { pos?: string; rank?: number | null; save?: boolean; context?: Record<string, unknown> | null; event?: string; note?: string | null; now?: Date } = {},
) {
  if (!STATUSES.includes(status)) throw new LocalApiError(422, `unknown status '${status}'`);
  return db.tx(() => {
    const lexemeId = ensureLexeme(db, lang, lemma, reading, opts.pos ?? "", opts.rank ?? null);
    const now = toIso(opts.now ?? new Date());
    db.run(
      "INSERT INTO user_words (lexeme_id, status, p_known, saved, first_seen_at, last_seen_at, status_changed_at) VALUES (?, ?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT(lexeme_id) DO UPDATE SET status = excluded.status, p_known = excluded.p_known, saved = MAX(user_words.saved, excluded.saved), " +
        "last_seen_at = excluded.last_seen_at, status_changed_at = excluded.status_changed_at",
      [lexemeId, status, STATUS_P[status] ?? 0.1, opts.save ? 1 : 0, now, now, now],
    );
    event(db, lexemeId, opts.save ? "save" : (opts.event ?? "status_change"), opts.note ? `${status} (${opts.note})` : status);
    const context = opts.context;
    if (context && typeof context.sentence === "string" && context.sentence.trim()) {
      const sentence = context.sentence.trim().slice(0, 1000);
      if (db.value("SELECT 1 FROM word_contexts WHERE lexeme_id = ? AND sentence = ?", [lexemeId, sentence]) === null) {
        db.run("INSERT INTO word_contexts (lexeme_id, content_item_id, surface, sentence, locator) VALUES (?, (SELECT id FROM content_items WHERE id = ?), ?, ?, ?)", [
          lexemeId, context.content_item_id ?? null, String(context.surface ?? "").slice(0, 100), sentence, context.locator ?? null,
        ]);
      }
    }
    return wordState(db, lexemeId);
  });
}

export function recordLookup(
  db: LocalDb, lang: string, lemma: string, reading: string, pos: string, rank: number | null, modelP: number,
  opts: { at?: string | null; contentItemId?: number | null; now?: Date } = {},
) {
  return db.tx(() => {
    const lexemeId = ensureLexeme(db, lang, lemma, reading, pos, rank);
    const now = opts.at ?? toIso(opts.now ?? new Date());
    const row = db.rows("SELECT status, p_known FROM user_words WHERE lexeme_id = ?", [lexemeId])[0];
    if (!row) {
      db.run(
        "INSERT INTO user_words (lexeme_id, status, p_known, lookups, first_seen_at, last_seen_at, last_lookup_at, updated_hlc) VALUES (?, 'seen', ?, 1, ?, ?, ?, NULL)",
        [lexemeId, pyRound(Math.min(modelP, 0.3), 4), now, now, now],
      );
    } else {
      const [status, p] = [String(row[0]), Number(row[1])];
      const next = status === "ignored" ? p : Math.max(Math.min(p, 0.02), p * 0.6);
      db.run("UPDATE user_words SET lookups = lookups + 1, p_known = ?, last_lookup_at = ?, last_seen_at = ? WHERE lexeme_id = ?", [pyRound(next, 4), now, now, lexemeId]);
    }
    event(db, lexemeId, "lookup", null, opts.at ?? null, opts.contentItemId ?? null);
    return wordState(db, lexemeId);
  });
}

route("POST", /^\/api\/vocab\/status$/, (db, _m, _q, body, ctx) => {
  const lang = requireLanguage(db, String(body?.lang ?? ""));
  return setStatus(db, lang, String(body?.lemma ?? ""), String(body?.reading ?? ""), String(body?.status ?? ""), {
    pos: String(body?.pos ?? ""), save: Boolean(body?.save), context: (body?.context as Record<string, unknown> | undefined) ?? null, now: nowOf(ctx),
  });
});

route("GET", /^\/api\/vocab\/words$/, (db, _m, q) => {
  const lang = requireLanguage(db, q.get("lang"));
  const where = ["l.language_code = :l"];
  const params: Record<string, unknown> = { l: lang };
  const status = q.get("status");
  if (status === "saved") where.push("w.saved = 1");
  else if (status) {
    where.push("w.status = :status");
    params.status = status;
  }
  const text = q.get("q");
  if (text) {
    where.push("(l.lemma LIKE :q OR l.reading LIKE :q OR w.user_gloss LIKE :q OR w.user_note LIKE :q)");
    params.q = `%${text}%`;
  }
  const clause = where.join(" AND ");
  const total = Number(db.value(`SELECT COUNT(*) FROM user_words w JOIN lexemes l ON l.id = w.lexeme_id WHERE ${clause}`, params));
  const rows = db.rows(
    "SELECT l.id, l.lemma, l.reading, l.pos, l.freq_rank, w.status, w.p_known, w.saved, w.lookups, w.user_gloss, w.last_seen_at, " +
      "(SELECT COUNT(*) FROM word_contexts c WHERE c.lexeme_id = l.id), " +
      "(SELECT sentence FROM word_contexts c WHERE c.lexeme_id = l.id ORDER BY c.created_at DESC LIMIT 1) " +
      `FROM user_words w JOIN lexemes l ON l.id = w.lexeme_id WHERE ${clause} ` +
      "ORDER BY COALESCE(w.status_changed_at, w.last_seen_at) DESC, l.id DESC LIMIT :limit OFFSET :offset",
    { ...params, limit: int(q.get("limit"), 50, 1, 200), offset: int(q.get("offset"), 0, 0, 1e9) },
  );
  const keys = ["lexeme_id", "lemma", "reading", "pos", "rank", "status", "p_known", "saved", "lookups", "user_gloss", "last_seen_at", "contexts", "latest_sentence"];
  return {
    total,
    items: rows.map((r) => {
      const item: Record<string, unknown> = Object.fromEntries(keys.map((k, i) => [k, r[i]]));
      item.saved = Boolean(item.saved);
      return item;
    }),
  };
});

route("GET", /^\/api\/vocab\/summary$/, (db, _m, q) => {
  const lang = requireLanguage(db, q.get("lang"));
  const counts: Record<string, number> = Object.fromEntries(STATUSES.map((s) => [s, 0]));
  for (const [status, n] of db.rows(
    "SELECT w.status, COUNT(*) FROM user_words w JOIN lexemes l ON l.id = w.lexeme_id WHERE l.language_code = ? GROUP BY w.status",
    [lang],
  )) {
    counts[String(status)] = Number(n);
  }
  counts.saved = Number(db.value("SELECT COUNT(*) FROM user_words w JOIN lexemes l ON l.id = w.lexeme_id WHERE l.language_code = ? AND w.saved = 1", [lang]));
  return counts;
});

route("GET", /^\/api\/vocab\/words\/(\d+)$/, (db, m) => ({ ...wordState(db, Number(m[1])), contexts_list: contexts(db, Number(m[1])) }));

route("PATCH", /^\/api\/vocab\/words\/(\d+)$/, (db, m, _q, body, ctx) => {
  const id = Number(m[1]);
  return db.tx(() => {
    const state = wordState(db, id);
    if (body?.status !== undefined && body?.status !== null) {
      setStatus(db, String(state.language), String(state.lemma), String(state.reading), String(body.status), { now: nowOf(ctx) });
    }
    const note = body?.note ?? null;
    const gloss = body?.gloss ?? null;
    if (note !== null || gloss !== null) {
      db.run("UPDATE user_words SET user_note = COALESCE(?, user_note), user_gloss = COALESCE(?, user_gloss) WHERE lexeme_id = ?", [note, gloss, id]);
    }
    return wordState(db, id);
  });
});

/** A lookup: dictionary entries saved on the phone, and the lookup counted (the computer adds its ranks later). */
route("POST", /^\/api\/nlp\/lookup$/, async (db, _m, _q, body, ctx) => {
  const lang = requireLanguage(db, String(body?.lang ?? ""));
  const lemma = String(body?.lemma ?? "");
  const reading = String(body?.reading ?? "");
  const pos = String(body?.pos ?? "");
  const rank = db.value<number>("SELECT freq_rank FROM lexemes WHERE language_code = ? AND lemma = ? AND reading = ?", [lang, lemma, reading]);
  let state: Record<string, unknown> | null = null;
  if (body?.record ?? true) {
    state = recordLookup(db, lang, lemma, reading, pos, rank, 0.1, {
      now: nowOf(ctx), contentItemId: typeof body?.content_item_id === "number" ? body.content_item_id : null,
    });
  } else {
    const id = db.value<number>(
      "SELECT l.id FROM lexemes l JOIN user_words w ON w.lexeme_id = l.id WHERE l.language_code = ? AND l.lemma = ? AND l.reading = ?",
      [lang, lemma, reading],
    );
    state = id === null ? null : wordState(db, id);
  }
  const entries = ctx.dictionary ? await ctx.dictionary(lang, lemma, reading) : [];
  return {
    lemma, reading, pos, rank, model_p: null, state,
    contexts: state ? contexts(db, Number(state.lexeme_id), 3) : [],
    entries, inflections: [],
  };
});
