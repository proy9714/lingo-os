// The phone answers the app's requests from its own copy of your data (docs/SYNC.md, phase 3): the same paths and the
// same answers as the computer's API (backend/app/api), for everything that doesn't need the computer's heavy tools.
// What it can't answer (AI, transcription, deep search, …) goes to the computer when it's in reach.
//
// Each handler mirrors a Python one; backend/tests/test_phone_copy.py sends the same requests to both and compares.
// Changes go into the local database, whose triggers record them in the change log: syncing sends them on.
import { LANGUAGE_CATALOG } from "../generated/languages.ts";
import { clearMergeErrors, ensureLexeme, mergeErrors } from "./changelog.ts";
import type { LocalDb, Row } from "./db.ts";
import { displayGloss, type LookupResult } from "./dictionary.ts";
import {
  addDays, addedCodes, answer, catalog, handles, hours, int, localDay, localMidnight, LocalApiError, minutes, NotHere, nowOf,
  putSetting, pyJson, pyRound, requireLanguage, route, setting, toIso, type Context, type DictionaryState, type Where,
} from "./router.ts";
import { DEFAULT_K, getProfile, pKnown } from "./engine.ts";
import { bestRank } from "./packs.ts";
import "./engine-routes.ts";
import "./content-routes.ts";
import { dismiss, restore } from "./preferences.ts";
import "./discover.ts";
import "./web-search.ts";

export { answer, handles, hours, localDay, LocalApiError, NotHere, putSetting, pyJson, pyRound, toIso, type Context, type Where };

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

/** Add a language on the phone, used alone or with its computer out of reach (which then gets it at the next sync); its dictionary downloads in the background (the catalog shows how far it got). */
route("POST", /^\/api\/languages$/, async (db, _m, _q, body, ctx) => {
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
  const here = ctx.dictionaries ? (await ctx.dictionaries.states())[code] : null;
  const installing = Boolean(here && !here.has);
  if (installing) ctx.dictionaries!.install(code);
  return { code, added: true, installing };
}, "offline");

/** Remove a language on the phone: hidden, its data kept (services/languages.py remove_language). */
route("DELETE", /^\/api\/languages\/([a-z]{2,3})$/, (db, m) => {
  const code = m[1];
  const added = addedCodes(db);
  if (!added.includes(code)) throw new LocalApiError(422, "That language isn't added.");
  if (added.length === 1) throw new LocalApiError(422, "Keep at least one language: add another before removing this one.");
  db.tx(() => {
    db.run("UPDATE languages SET enabled = 0 WHERE code = ?", [code]);
    if (setting(db, "active_language", "") === code) putSetting(db, "active_language", added.find((c) => c !== code));
  });
  return { code, removed: true };
}, "offline");

/** Change a language's variety on the phone (services/languages.py set_variant). */
route("PATCH", /^\/api\/languages\/([a-z]{2,3})$/, (db, m, _q, body) => {
  const code = m[1];
  const spec = catalog.get(code);
  if (!spec || !addedCodes(db).includes(code)) throw new LocalApiError(422, `'${code}' isn't one of your languages`);
  const variant = String(body?.variant ?? "");
  if (!spec.variants.some((v) => v.id === variant)) throw new LocalApiError(422, `${spec.name} has no variety '${variant}'.`);
  db.run("UPDATE languages SET variant = ? WHERE code = ?", [variant, code]);
  return { code, variant };
}, "offline");

/** A language's dictionary in the catalog's terms (backend/app/services/languages.py catalog). */
function dictionaryFields(sizeMb: number, state: DictionaryState | undefined) {
  if (!state) return { download_mb: 0, has_dictionary: false, installing: false, install: null };
  const install = state.install;
  const installing = install?.status === "running";
  return {
    download_mb: state.has ? 0 : sizeMb,
    has_dictionary: state.has,
    installing,
    // the computer's install job, as the language picker reads it
    install: install && {
      id: install.id, status: install.status, progress: install.progress, error: install.error, result: { message: install.message },
    },
  };
}

/** Every language Lingo OS teaches, for choosing one on the phone, with its dictionary on this phone. */
route("GET", /^\/api\/languages\/catalog$/, async (db, _m, _q, _b, ctx) => {
  const added = new Set(addedCodes(db));
  const here = ctx.dictionaries ? await ctx.dictionaries.states() : {};
  const variants = new Map(db.rows("SELECT code, variant FROM languages").map(([c, v]) => [String(c), v === null ? null : String(v)]));
  return LANGUAGE_CATALOG.map((s) => ({
    code: s.code, name: s.name, native_name: s.native_name, speakers_millions: s.speakers_millions, accent: s.accent,
    accent_ink: s.accent_ink, direction: s.direction, script: s.script, available: s.available, added: added.has(s.code),
    variant: (s.variants.find((v) => v.id === variants.get(s.code)) ?? s.variants[0]).id,
    variants: s.variants.map((v) => ({ id: v.id, label: v.label })),
    ...dictionaryFields(s.dictionary.size_mb, here[s.code]),
  }));
}, "offline");

/** AI explanations come from a computer for now (docs/PEERS.md): on the phone alone they're off, said calmly. */
// what merging other devices' changes couldn't apply here: each device keeps its own (changelog.mergeErrors)
route("GET", /^\/api\/sync\/problems$/, (db) => mergeErrors(db));
route("DELETE", /^\/api\/sync\/problems$/, (db) => (clearMergeErrors(db), mergeErrors(db)));

route("GET", /^\/api\/ai\/status$/, () => {
  const off = { enabled: false, reason: "not on the phone on its own yet", local_only: false };
  return { context: off, grammar: off };
}, "alone");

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

const SPLIT: Record<string, string> = { video: "watching", reading: "reading", article: "reading", manga: "reading", podcast: "podcasts", audio: "podcasts" };

function todayStats(db: LocalDb, ctx: Context, lang: string) {
  const today = localDay(nowOf(ctx));
  const firstDay = addDays(today, -6);
  const since = toIso(new Date(localMidnight(firstDay).getTime() - 86_400_000));
  const perDay = new Map<string, number>();
  for (let i = 0; i < 7; i++) perDay.set(addDays(firstDay, i), 0);
  const split: Record<string, number> = { watching: 0, reading: 0, podcasts: 0, other: 0 };
  for (const [started, seconds, activity] of db.rows(
    "SELECT started_at, active_seconds, activity FROM activity_sessions WHERE language_code = ? AND is_baseline = 0 AND started_at >= ?",
    [lang, since],
  )) {
    const day = localDay(String(started));
    if (perDay.has(day)) perDay.set(day, perDay.get(day)! + Number(seconds));
    if (day === today) split[SPLIT[String(activity)] ?? "other"] += Number(seconds);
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
    today_split: split, // seconds by kind (backend services/stats.py SPLIT)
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
export const WATCHED_SQL =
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

export function setMetadata(db: LocalDb, id: number, values: Record<string, unknown>) {
  const current = JSON.parse(String(db.value("SELECT metadata_json FROM content_items WHERE id = ?", [id]) ?? "{}")) as Record<string, unknown>;
  db.run("UPDATE content_items SET metadata_json = ? WHERE id = ?", [pyJson({ ...current, ...values }), id]);
}

/** json.dumps() with its default separators, so metadata written here looks like the computer's. */

// × (and why): never suggested again. What it's about comes back, for asking why.
route("POST", /^\/api\/content\/(-?\d+)\/dismiss$/, (db, m, _q, body, ctx) => {
  const id = Number(m[1]);
  if (db.value("SELECT 1 FROM content_items WHERE id = ?", [id]) === null) return { ok: true };
  return db.tx(() => {
    if (body?.dismissed !== false) return dismiss(db, id, (body?.reason as string | undefined) ?? null, nowOf(ctx));
    restore(db, id, nowOf(ctx));
    return { ok: true };
  });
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
    setWatched(db, id, Boolean(body?.watched ?? true), nowOf(ctx));
    return getItem(db, id);
  });
});

/** Mark as watched, read or heard, or take that back with what it was before (content.set_watched). */
export function setWatched(db: LocalDb, id: number, watched: boolean, now: Date): void {
  const item = getItem(db, id);
  const meta = item.metadata as Record<string, unknown>;
  if (watched) {
    if (item.status !== "finished") setMetadata(db, id, { marked_watched: 1, before_mark: { status: item.status, progress: item.progress } });
    db.run("UPDATE content_items SET status = 'finished', progress = 1.0, finished_at = COALESCE(finished_at, ?) WHERE id = ?", [toIso(now), id]);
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
}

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

const DEFINITION_CHARS = 90; // backend/app/services/vocab.py

route("GET", /^\/api\/vocab\/words$/, async (db, _m, q, _body, ctx) => {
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
  const items = rows.map((r) => {
    const item: Record<string, unknown> = Object.fromEntries(keys.map((k, i) => [k, r[i]]));
    item.saved = Boolean(item.saved);
    return item;
  });
  // each word's meaning (#18): the one you kept, else the first sense in this phone's dictionaries, on one line
  // (backend/app/services/vocab.py add_definitions)
  for (const item of items) {
    let gloss = (item.user_gloss as string | null) || null;
    if (!gloss && ctx.dictionary) {
      const found = await ctx.dictionary(lang, [String(item.lemma)], String(item.reading ?? ""));
      gloss = found.entries[0]?.glosses[0] ?? null;
    }
    item.definition = gloss ? displayGloss(gloss, DEFINITION_CHARS) : null;
  }
  return { total, items };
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

/** The word to count and save a lookup under. A word the phone split itself has no lemma (no part of speech either): it
 * is the form as written. When the dictionary says that form is an inflection of one word only ("Hause" of "Haus",
 * "lief" of "laufen"), that word is the lemma, as the computer's analysis gives it. Otherwise it stays as it came. */
export function dictionaryLemma(found: LookupResult, lemma: string, pos: string): string {
  if (pos || !found.entries.length || found.entries.some((e) => !e.via_inflection || e.reading)) return lemma;
  const terms = new Set(found.entries.map((e) => e.term));
  return terms.size === 1 ? [...terms][0] : lemma;
}

/** A lookup: dictionary entries saved on the phone, the word's rank and how likely you know it, and the lookup counted. */
route("POST", /^\/api\/nlp\/lookup$/, async (db, _m, _q, body, ctx) => {
  const lang = requireLanguage(db, String(body?.lang ?? ""));
  const asked = String(body?.lemma ?? "");
  const reading = String(body?.reading ?? "");
  const pos = String(body?.pos ?? "");
  const forms = [...new Set([asked, ...((body?.forms as string[] | undefined) ?? [])])];
  const found: LookupResult = ctx.dictionary ? await ctx.dictionary(lang, forms, reading) : { entries: [], inflections: [] };
  // no dictionary for it on the phone, and its first sync isn't in yet: the computer has one (nothing is counted here first)
  if (found.missing_dictionary && !ctx.alone && !ctx.offline) throw new NotHere();
  const lemma = dictionaryLemma(found, asked, pos);
  // the rank from the computer's frequency list (a pack), else what this word was stored with
  const rank = bestRank(db, lang, lemma, forms) ??
    db.value<number>("SELECT freq_rank FROM lexemes WHERE language_code = ? AND lemma = ? AND reading = ?", [lang, lemma, reading]);
  const profile = getProfile(db, lang) ?? { r50: 500, k: DEFAULT_K };
  const modelP = pyRound(pKnown(rank, profile.r50, profile.k), 3);
  let state: Record<string, unknown> | null = null;
  if (body?.record ?? true) {
    state = recordLookup(db, lang, lemma, reading, pos, rank, modelP, {
      now: nowOf(ctx), contentItemId: typeof body?.content_item_id === "number" ? body.content_item_id : null,
    });
  } else {
    const id = db.value<number>(
      "SELECT l.id FROM lexemes l JOIN user_words w ON w.lexeme_id = l.id WHERE l.language_code = ? AND l.lemma = ? AND l.reading = ?",
      [lang, lemma, reading],
    );
    state = id === null ? null : wordState(db, id);
  }
  return {
    lemma, reading, pos, rank, model_p: modelP, state,
    contexts: state ? contexts(db, Number(state.lexeme_id), 3) : [],
    ...found,
  };
});
