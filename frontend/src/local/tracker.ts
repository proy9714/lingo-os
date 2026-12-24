// A CSV of what you watched, read or heard before (docs/PEERS.md): the Immersion Tracker app's own log, or a simple list
// with a date, a title and a time. The port of ingest/immersion_tracker.py and services/starting.py: the same rows make
// the same sessions, named the same (entry_id, and client_uuid from it), so a file imported here and on a computer is
// counted once when they sync. The rows as read (import_batches, import_rows) stay on the device that read them.
//
// Afterwards the subtitles of the videos in it are fetched and read in the background, for the words you've heard to
// count toward your level.
import type { LocalDb } from "./db.ts";
import { analyseItem, mergeMeta, upsertVideo } from "./content-routes.ts";
import { markRefused, pace, youtubeRefused } from "./discover.ts";
import { contentEvidence } from "./engine.ts";
import { refresh } from "./engine-routes.ts";
import {
  addedCodes, localMidnight, LocalApiError, NotHere, nowOf, putSetting, pyJson, requireLanguage, route, setting, toIso, type Context,
} from "./router.ts";
import { chooseTrack, fetchCues, fetchVideo, parseVideoId, YouTubeError } from "./youtube.ts";

type CsvRow = Record<string, string>;

const REQUIRED = ["entry_id", "kind", "category", "date", "title", "duration_seconds", "logged_at"];
const CATEGORIES: Record<string, [activity: string, modality: string, title: string]> = {
  youtube: ["video", "listening", "YouTube video"],
  watching: ["video", "listening", "Watching session"],
  listening: ["audio", "listening", "Listening session"],
  reading: ["reading", "reading", "Reading session"],
  speaking: ["conversation", "speaking", "Speaking session"],
};
const CONFIRMED = "tracker_confirmed_duplicates";

// ------------------------------------------------------------------------------------------------ reading the file

/** The rows of a CSV under its first line's names; commas, semicolons or tabs. */
export function parseCsv(text: string): CsvRow[] {
  const source = text.replace(/^﻿/, "");
  const first = (/^(?:"(?:[^"]|"")*"|[^"\r\n])*/.exec(source)?.[0] ?? "").replace(/"(?:[^"]|"")*"/g, "");
  const separator = [",", ";", "\t"].map((s) => [s, first.split(s).length] as const).sort((a, b) => b[1] - a[1])[0][0];
  const lines: string[][] = [];
  let [line, cell, quoted]: [string[], string, boolean] = [[], "", false];
  const endLine = () => {
    line.push(cell);
    cell = "";
    if (line.length > 1 || line[0] !== "") lines.push(line);
    line = [];
  };
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (quoted) {
      if (c !== '"') cell += c;
      else if (source[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else quoted = false;
    } else if (c === '"' && cell === "") quoted = true;
    else if (c === separator) {
      line.push(cell);
      cell = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && source[i + 1] === "\n") i += 1;
      endLine();
    } else cell += c;
  }
  if (cell || line.length) endLine();
  const [header, ...rows] = lines;
  return rows.map((cells) => Object.fromEntries(header.map((name, i) => [name, cells[i] ?? ""])));
}

/** A row that can't be read, and why. */
class BadRow extends Error {}

const ALIASES = {
  date: ["date", "day", "watched_on", "watched", "datum", "fecha"],
  title: ["title", "name", "video", "video_title"],
  url: ["url", "link", "video_url", "youtube"],
  minutes: ["minutes", "duration_minutes", "mins", "min"],
  seconds: ["seconds", "duration_seconds", "secs"],
  duration: ["duration", "length", "time"],
  channel: ["channel", "creator", "author", "uploader"],
  category: ["category", "type", "activity", "kind"],
};
const CATEGORY_WORDS: [string, string[]][] = [
  ["youtube", ["youtube", "video", "videos", "watching", "watch", "tv", "film", "movie", "series", "netflix"]],
  ["listening", ["listening", "podcast", "audio", "audiobook", "music", "radio"]],
  ["reading", ["reading", "book", "article", "manga", "read"]],
  ["speaking", ["speaking", "conversation", "class", "lesson", "tutor"]],
];

/** YYYY-MM-DD if that is a day of the calendar. */
function dayOf(year: string, month: string, day: string): string | null {
  const [y, m, d] = [Number(year), Number(month), Number(day)];
  const at = new Date(Date.UTC(y, m - 1, d));
  return y > 0 && at.getUTCMonth() === m - 1 && at.getUTCDate() === d ? at.toISOString().slice(0, 10) : null;
}

function parseDate(value: string): string {
  const text = value.trim().slice(0, 19);
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T]\d{1,2}:\d{1,2}:\d{1,2})?$/.exec(text) ?? /^(\d{4})\/(\d{1,2})\/(\d{1,2})$/.exec(text);
  let day = m && dayOf(m[1], m[2], m[3]);
  if (!m && (m = /^(\d{1,2})([./])(\d{1,2})\2(\d{4})$/.exec(text))) {
    day = dayOf(m[4], m[3], m[1]) ?? (m[2] === "/" ? dayOf(m[4], m[1], m[3]) : null); // the day first; 03/25/2026 only fits the other way
  }
  if (!day) throw new BadRow(`can't read the date '${value.trim()}' (use YYYY-MM-DD)`);
  return day;
}

/** '18' (in the column's unit), '1:10:00' / '70:00', '1h 10m', '45m', '2h' in seconds. */
function durationOf(text: string, unit: number): number {
  const value = text.trim().toLowerCase().replaceAll(",", ".");
  if (/^\d+(\.\d+)?$/.test(value)) return Math.trunc(Number(value) * unit);
  if (/^\d+(:\d{1,2}){1,2}$/.test(value)) return value.split(":").reduce((sum, part) => sum * 60 + Number(part), 0);
  const [h, m, s] = [/(\d+(?:\.\d+)?)\s*h/, /(\d+)\s*m/, /(\d+)\s*s\b/].map((r) => r.exec(value)?.[1]);
  if (h || m || s) return Math.trunc(Number(h ?? 0) * 3600) + Number(m ?? 0) * 60 + Number(s ?? 0);
  throw new BadRow(`can't read the duration '${value}'`);
}

async function sha(kind: "SHA-1" | "SHA-256", text: string): Promise<string> {
  const digest = await crypto.subtle.digest(kind, new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Rows of the simple format as the tracker's own, and what couldn't be read. */
async function convertSimple(rows: CsvRow[]): Promise<[CsvRow[], string[]]> {
  const header = new Map(Object.keys(rows[0]).filter(Boolean).map((name) => [name.trim().toLowerCase(), name]));
  const cols = Object.fromEntries(
    Object.entries(ALIASES).map(([key, names]) => [key, names.map((n) => header.get(n)).find((n) => n !== undefined)]),
  ) as Record<keyof typeof ALIASES, string | undefined>;
  if (!cols.date || !(cols.title || cols.url) || !(cols.minutes || cols.seconds || cols.duration)) {
    throw new LocalApiError(422, "The CSV needs at least a date column, a title or url column, and a minutes, seconds or duration column.");
  }
  const out: CsvRow[] = [];
  const errors: string[] = [];
  for (const [i, row] of rows.entries()) {
    const index = i + 2; // as a spreadsheet counts: the header is row 1
    const cell = (key: keyof typeof ALIASES) => (cols[key] ? row[cols[key]!].trim() : "");
    try {
      const day = parseDate(cell("date"));
      const [column, unit] = ([["seconds", 1], ["minutes", 60], ["duration", 60]] as const).find(([key]) => cell(key)) ?? [null, 0];
      if (!column) throw new BadRow("no duration (minutes, seconds or duration)");
      const seconds = durationOf(cell(column), unit);
      if (seconds <= 0) throw new BadRow("the duration is zero");
      const [url, title] = [cell("url"), cell("title")];
      const video = url ? parseVideoId(url) : null;
      let category = CATEGORY_WORDS.find(([, words]) => words.includes(cell("category").toLowerCase()))?.[0] ?? (video ? "youtube" : "watching");
      if (category === "youtube" && !video) category = "watching";
      out.push({
        entry_id: `csv-${(await sha("SHA-1", `${day}|${title}|${url}|${seconds}|${index}`)).slice(0, 16)}`, kind: "session", category, date: day, url,
        video_id: video ?? "", title: title || url, channel: cell("channel"), duration_seconds: String(seconds), duration_hm: "", logged_at: `${day} 12:00:00`,
      });
    } catch (error) {
      if (!(error instanceof BadRow)) throw error;
      errors.push(`row ${index}: ${error.message}`);
    }
  }
  return [out, errors];
}

// ------------------------------------------------------------------------------------------------ rows into sessions

function secondsOf(row: CsvRow): number {
  const value = row.duration_seconds || "0";
  if (!/^\s*[+-]?\d+(\.\d*)?\s*$/.test(value)) throw new BadRow(`could not convert string to float: '${value}'`);
  const seconds = Math.trunc(Number(value));
  if (seconds <= 0) throw new BadRow("duration_seconds must be positive");
  return seconds;
}

function trackerDay(row: CsvRow): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(row.date);
  const day = m && dayOf(m[1], m[2], m[3]);
  if (!day) throw new BadRow(`Invalid isoformat string: '${row.date}'`);
  return day;
}

/** When the row was logged, by the clock of where you are. */
function loggedAt(row: CsvRow): Date | null {
  const value = row.logged_at.trim();
  if (!value) return null;
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2}) (\d{1,2}):(\d{1,2}):(\d{1,2})$/.exec(value);
  if (!m || !dayOf(m[1], m[2], m[3])) throw new BadRow(`time data '${value}' does not match format '%Y-%m-%d %H:%M:%S'`);
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]));
}

const dateOf = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

/** The same video logged twice on a day within less time than it lasts: probably one viewing. */
function duplicate(row: CsvRow, seen: Map<string, { day: string; logged: Date | null }>): string | null {
  const video = (row.video_id ?? "").trim();
  if (row.kind !== "session" || !video) return null;
  const [day, logged, seconds] = [trackerDay(row), loggedAt(row), secondsOf(row)];
  const before = seen.get(video);
  seen.set(video, { day, logged });
  if (!before || before.day !== day || !before.logged || !logged) return null;
  const gap = Math.trunc((logged.getTime() - before.logged.getTime()) / 1000);
  return gap >= 0 && gap < seconds ? `same video logged twice on ${day}, ${gap} s apart` : null;
}

/** Add one session; false when it was imported before (here, or on another device). */
function insertSession(db: LocalDb, lang: string, row: CsvRow, batch: number, ctx: Context): boolean {
  const kind = row.kind.trim();
  const seconds = secondsOf(row);
  const logged = loggedAt(row);
  let start: Date;
  if (kind === "baseline") start = logged ?? nowOf(ctx);
  else {
    const day = trackerDay(row);
    const midnight = localMidnight(day);
    if (logged && dateOf(logged) === day) start = new Date(Math.max(logged.getTime() - seconds * 1000, midnight.getTime()));
    else start = new Date(midnight.getFullYear(), midnight.getMonth(), midnight.getDate(), 12);
  }
  let title = row.title.trim();
  let url = (row.url ?? "").trim() || null;
  let [activity, modality, item]: [string, string, number | null] = ["other", "mixed", null];
  if (kind === "baseline") title ||= "Immersion before tracking started";
  else if (kind === "session") {
    const category = row.category.trim();
    if (!Object.hasOwn(CATEGORIES, category)) throw new BadRow(`unknown category '${category}'`);
    const [does, trains, named] = CATEGORIES[category];
    [activity, modality] = [does, trains];
    if (/^https?:\/\//i.test(title)) {
      url ||= title;
      title = "";
    }
    title ||= named;
    if (row.video_id?.trim()) {
      item = upsertVideo(
        db, lang, { id: row.video_id.trim(), title, channel: (row.channel ?? "").trim() || null, duration: seconds, tracks: [] }, "csv_import", row.date,
      );
    }
  } else throw new BadRow(`unknown kind '${kind}'`);
  return db.run(
    "INSERT OR IGNORE INTO activity_sessions (language_code, activity, modality, tracking, content_item_id, title, started_at, ended_at, " +
      "active_seconds, is_baseline, notes, import_batch_id, external_ref, client_uuid) VALUES (?, ?, ?, 'import', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    [
      lang, activity, modality, item, title, toIso(start), toIso(new Date(start.getTime() + seconds * 1000)), seconds, Number(kind === "baseline"),
      item === null ? url : null, batch, row.entry_id, `import:${row.entry_id}`,
    ],
  ).changes > 0;
}

/** Import a file's text for a language and report what was read and added. */
export async function importHistory(db: LocalDb, lang: string, name: string, text: string, ctx: Context) {
  const rows = parseCsv(text);
  if (!rows.length) throw new LocalApiError(422, "The file has no rows.");
  let [format, converted, errors]: [string, CsvRow[], string[]] = ["immersion-tracker", rows, []];
  if (!REQUIRED.every((column) => column in rows[0])) {
    format = "simple";
    [converted, errors] = await convertSimple(rows);
    if (!converted.length) throw new LocalApiError(422, `No row could be read. ${errors.slice(0, 3).join("; ")}`);
  }
  const hash = await sha("SHA-256", JSON.stringify([lang, converted]));
  const videos = new Set(converted.map((r) => r.video_id).filter(Boolean));
  const report = {
    format, file: name, status: "imported", rows: rows.length, imported: 0, already_present: 0, duplicates: 0, errors,
    videos: videos.size, time_only_rows: converted.filter((r) => !r.video_id).length, analysis_job: null as number | null,
  };
  if (db.value("SELECT 1 FROM import_batches WHERE file_sha256 = ? AND status = 'imported' LIMIT 1", [hash]) !== null) {
    report.status = "unchanged";
  } else {
    const confirmed = new Set(setting<string[] | null>(db, CONFIRMED, []) ?? []);
    const seen = new Map<string, { day: string; logged: Date | null }>();
    db.tx(() => {
      const batch = db.run(
        "INSERT INTO import_batches (filename, file_sha256, stored_path, column_map_json, default_language, row_count, status) VALUES (?, ?, '', ?, ?, ?, 'preview')",
        [name.slice(0, 200), hash, pyJson({ format }), lang, converted.length],
      ).lastId;
      const unreadable: string[] = [];
      converted.forEach((row, index) => {
        let [status, message]: [string, string | null] = ["imported", null];
        try {
          const flag = duplicate(row, seen);
          if (flag && !confirmed.has(row.entry_id)) {
            [status, message] = ["duplicate", flag];
            report.duplicates += 1;
          } else if (insertSession(db, lang, row, batch, ctx)) report.imported += 1;
          else {
            [status, message] = ["skipped", "already imported"];
            report.already_present += 1;
          }
        } catch (error) {
          if (!(error instanceof BadRow)) throw error;
          [status, message] = ["error", error.message];
          unreadable.push(`row ${index + 2}: ${error.message}`);
        }
        db.run("INSERT INTO import_rows (batch_id, row_index, raw_json, status, message) VALUES (?, ?, ?, ?, ?)", [batch, index, pyJson(row, false), status, message]);
      });
      db.run("UPDATE import_batches SET status = 'imported', imported_count = ?, skipped_count = ?, errors_json = ? WHERE id = ?", [
        report.imported, converted.length - report.imported, pyJson(unreadable), batch,
      ]);
      report.errors = [...errors, ...unreadable];
    });
    refresh(db, lang, ctx); // the hours move the estimate of your level
  }
  // over mobile data only when you ask for it (the button beside what's waiting)
  if (videos.size && !ctx.mobileData?.()) report.analysis_job = analyseWatched(db, lang, ctx)?.id ?? null;
  return report;
}

// ------------------------------------------------------------------------------------------------ probable double entries

interface FlagRow {
  row: CsvRow;
  message: string | null;
  lang: string;
  batch: number;
}

function flagged(db: LocalDb): Map<string, FlagRow> {
  const confirmed = new Set(setting<string[] | null>(db, CONFIRMED, []) ?? []);
  const out = new Map<string, FlagRow>();
  for (const [raw, message, lang, batch] of db.rows(
    "SELECT r.raw_json, r.message, b.default_language, r.batch_id FROM import_rows r JOIN import_batches b ON b.id = r.batch_id WHERE r.status = 'duplicate' ORDER BY r.id",
  )) {
    const row = JSON.parse(String(raw)) as CsvRow;
    if (!confirmed.has(row.entry_id)) out.set(row.entry_id, { row, message: message as string | null, lang: String(lang), batch: Number(batch) });
  }
  return out;
}

// (what a paired computer read is asked of it: the rows of a file stay where it was read)
route("GET", /^\/api\/imports\/tracker\/flags$/, (db, _m, _q, _b, ctx) => {
  const flags = [...flagged(db)];
  if (!flags.length && !ctx.alone) throw new NotHere();
  return flags.map(([entry_id, { row, message, lang }]) => ({
    entry_id, language: lang, date: row.date, title: row.title, minutes: Math.round(Number(row.duration_seconds || 0) / 60), reason: message,
  }));
}, "offline");

/** Count a flagged row after all: it was a second viewing. */
route("POST", /^\/api\/imports\/tracker\/flags\/([^/]+)\/count$/, (db, m, _q, _b, ctx) => {
  const entry = decodeURIComponent(m[1]);
  const flag = flagged(db).get(entry);
  if (!flag && !ctx.alone) throw new NotHere();
  if (!flag) throw new LocalApiError(404, "no such flagged entry");
  db.tx(() => {
    putSetting(db, CONFIRMED, [...(setting<string[] | null>(db, CONFIRMED, []) ?? []), entry]);
    insertSession(db, flag.lang, flag.row, flag.batch, ctx);
    db.run("UPDATE import_rows SET status = 'imported', message = 'confirmed by user' WHERE status = 'duplicate' AND json_extract(raw_json, '$.entry_id') = ?", [entry]);
  });
  refresh(db, flag.lang, ctx);
  return { counted: entry };
}, "offline");

// ------------------------------------------------------------------------------------------------ the words in what you watched

const STOP_AFTER_FAILURES = 5;
const WATCHED = "ci.source = 'youtube' AND EXISTS (SELECT 1 FROM activity_sessions s WHERE s.content_item_id = ci.id)";
const CAPTIONS = "COALESCE(json_extract(ci.metadata_json, '$.captions'), '')";
// (one another device analysed says so: its words arrive with its level)
const WAITING = `${WATCHED} AND ${CAPTIONS} IN ('', 'error') AND ci.analysis_status != 'done' ` +
  "AND NOT EXISTS (SELECT 1 FROM content_analysis ca WHERE ca.content_item_id = ci.id)";

interface CaptionJob {
  id: number;
  kind: "fetch_history_captions";
  status: "running" | "done" | "failed";
  progress: number;
  result: Record<string, unknown>;
  error: string | null;
}
const jobs = new WeakMap<LocalDb, { job: CaptionJob; done: Promise<void> }>();
const jobOf = (db: LocalDb) => (jobs.has(db) ? { ...jobs.get(db)!.job } : null);
/** Settled once the analysis now running (if any) is over. */
export const analysisOver = (db: LocalDb): Promise<void> => jobs.get(db)?.done ?? Promise.resolve();

/** Fetch and read the subtitles of the videos you've watched, the latest first. One run at a time. */
function analyseWatched(db: LocalDb, only: string | null, ctx: Context): CaptionJob | null {
  const running = jobs.get(db)?.job;
  if (running?.status === "running") return running;
  const videos = db.rows(
    `SELECT ci.id, ci.external_id, ci.language_code, ci.title FROM content_items ci WHERE ${WAITING} AND (? IS NULL OR ci.language_code = ?) ` +
      "ORDER BY (SELECT MAX(started_at) FROM activity_sessions s WHERE s.content_item_id = ci.id) DESC",
    [only, only],
  );
  if (ctx.internet?.() === false || youtubeRefused(db, ctx) || !videos.length) return null;
  const job: CaptionJob = {
    id: (running?.id ?? 0) + 1, kind: "fetch_history_captions", status: "running", progress: 0, result: { message: "Fetching captions…" }, error: null,
  };
  const live = () => ctx.live?.() !== false;
  const run = async () => {
    const languages = new Set<string>();
    let [fetched, none, errors, inARow] = [0, 0, 0, 0];
    let problem: string | null = null;
    for (const [index, [id, video, code, title]] of videos.entries()) {
      if (!live()) break;
      const [item, lang] = [Number(id), String(code)];
      job.progress = index / videos.length;
      job.result = { message: `${index + 1}/${videos.length} · ${String(title)}` };
      if (!languages.has(lang)) await ctx.ranks?.(lang).catch(() => undefined);
      languages.add(lang);
      try {
        const found = await fetchVideo(String(video));
        const track = chooseTrack(found.tracks, lang);
        const cues = track ? await fetchCues(track) : [];
        if (!live()) break;
        if (!track || !cues.length) {
          mergeMeta(db, item, { captions: "none" });
          none += 1;
        } else {
          mergeMeta(db, item, { captions: track.auto ? "auto_caption" : "manual", caption_track: track.lang });
          analyseItem(db, item, cues.map((c) => c.text));
          fetched += 1;
        }
        inARow = 0;
      } catch (error) {
        if (!(error instanceof YouTubeError)) throw error;
        problem = error.message;
        errors += 1;
        if (error.problem === "refused") markRefused(db, ctx);
        if (error.problem === "other") mergeMeta(db, item, { captions: "error", caption_error: problem });
        if (error.problem !== "other" || ++inARow >= STOP_AFTER_FAILURES) {
          job.error = problem;
          break;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, pace.ms));
    }
    if (live()) for (const lang of languages) refresh(db, lang, ctx);
    job.result = { videos: videos.length, fetched, no_captions: none, errors, stopped_early: job.error !== null, last_error: problem };
  };
  const done = run().then(
    () => void Object.assign(job, { status: job.error ? "failed" : "done", progress: 1 }),
    (error: unknown) => void Object.assign(job, { status: "failed", progress: 1, error: (error as Error).message.slice(0, 200) }),
  );
  jobs.set(db, { job, done });
  return job;
}

route("GET", /^\/api\/content\/evidence$/, (db, _m, q) => ({ ...contentEvidence(db, requireLanguage(db, q.get("lang"))), job: jobOf(db) }), "alone");

route("POST", /^\/api\/content\/history\/fetch$/, (db, _m, _q, body, ctx) => {
  if (ctx.internet?.() === false) throw new LocalApiError(503, "No internet connection: the captions can be fetched once there is one.");
  if (youtubeRefused(db, ctx)) throw new LocalApiError(503, "YouTube asked for a pause: try again in a few hours.");
  return { job_id: analyseWatched(db, body?.lang ? requireLanguage(db, String(body.lang)) : null, ctx)?.id ?? null };
}, "alone");

// ------------------------------------------------------------------------------------------------ the routes

const codeOf = (db: LocalDb, part: string) => {
  const code = decodeURIComponent(part);
  if (!addedCodes(db).includes(code)) throw new LocalApiError(404, `unknown language '${code}'`);
  return code;
};
const MOST_TEXT = 20 * 1024 * 1024;

/** The file's text, read by the page (api/client.ts importHistory): the phone has no upload. */
route("POST", /^\/api\/languages\/([^/]+)\/history$/, (db, m, _q, body, ctx) => {
  const lang = codeOf(db, m[1]);
  const text = String(body?.text ?? "");
  if (text.length > MOST_TEXT) throw new LocalApiError(413, "CSV files up to 20 MB are supported.");
  return importHistory(db, lang, String(body?.name || "history.csv"), text, ctx);
}, "offline");

route("GET", /^\/api\/languages\/([^/]+)\/history$/, (db, m, _q, _b, ctx) => {
  const lang = codeOf(db, m[1]);
  if (!ctx.alone && db.value("SELECT 1 FROM import_batches WHERE default_language = ?", [lang]) === null) throw new NotHere();
  const evidence = contentEvidence(db, lang);
  const count = (where: string) => Number(db.value(`SELECT COUNT(*) FROM content_items ci WHERE ci.language_code = ? AND ${where}`, [lang]));
  return {
    imports: db
      .rows(
        "SELECT id, filename, row_count, imported_count, skipped_count, errors_json, created_at, column_map_json FROM import_batches " +
          "WHERE default_language = ? AND status = 'imported' ORDER BY id DESC LIMIT 20",
        [lang],
      )
      .map(([id, file, rows, imported, skipped, errors, at, map]) => ({
        id, file, rows, imported, skipped, errors: (JSON.parse(String(errors || "[]")) as unknown[]).length, at,
        format: (JSON.parse(String(map || "{}")) as { format?: string }).format ?? "immersion-tracker-v1",
      })),
    videos: {
      watched: evidence.videos_watched ?? 0, analysed: evidence.videos_analysed ?? 0, no_captions: count(`${WATCHED} AND ${CAPTIONS} = 'none'`), waiting: count(WAITING),
    },
    job: jobOf(db),
  };
}, "offline");
