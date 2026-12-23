// The phone's answers that use its light engine (docs/SYNC.md, phase 4): your overview, your level, your starting
// point, and suggestions while the computer is out of reach. Each mirrors a handler of the computer's API
// (backend/app/api/stats.py, level.py, languages.py, content.py) and gives the same answer from the same data.
import { newUlid, WATCHED_SQL } from "./api.ts";
import type { LocalDb } from "./db.ts";
import {
  examCatalogue, examResult, getProfile, levelGuess, rateDifficulty, resolveExam, scoreItems, SELF_LEVEL_WORDS, selfLevel, startingEstimate, syncLanguage,
} from "./engine.ts";
import { overview, setSurprise, setWish } from "./preferences.ts";
import { continuing, currentTaste, feed, recordSeen, related, upNext } from "./ranking.ts";
import {
  addedCodes, hours, int, localDay, LocalApiError, nowOf, putSetting, pyRound, requireLanguage, route, type Context,
} from "./router.ts";
import { tasteSummary } from "./taste.ts";

const pad = (n: number) => String(n).padStart(2, "0");
const localMonth = (value: string) => {
  const d = new Date(value);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
};
const today = (ctx: Context) => localDay(nowOf(ctx));
const known = (db: LocalDb, code: string) => {
  if (db.value("SELECT 1 FROM languages WHERE code = ?", [code]) === null) throw new LocalApiError(404, `'${code}' isn't one of your languages`);
  return code;
};

// ------------------------------------------------------------------------------------------------ overview

function languageOverview(db: LocalDb, ctx: Context, language: string) {
  const [totalS, baselineS, sessions, items] = db.rows(
    "SELECT COALESCE(SUM(active_seconds), 0), COALESCE(SUM(CASE WHEN is_baseline = 1 THEN active_seconds END), 0), " +
      "COALESCE(SUM(CASE WHEN is_baseline = 0 THEN 1 END), 0), COUNT(DISTINCT content_item_id) FROM activity_sessions WHERE language_code = ?",
    [language],
  )[0].map(Number);
  const rows = db.rows(
    "SELECT started_at, active_seconds, modality FROM activity_sessions WHERE language_code = ? AND is_baseline = 0 ORDER BY started_at",
    [language],
  );
  const monthly = new Map<string, number>();
  const byModality = new Map<string, number>();
  const days = new Set<string>();
  for (const [startedAt, seconds, modality] of rows) {
    const month = localMonth(String(startedAt));
    monthly.set(month, (monthly.get(month) ?? 0) + Number(seconds));
    byModality.set(String(modality), (byModality.get(String(modality)) ?? 0) + Number(seconds));
    days.add(localDay(String(startedAt)));
  }
  const sorted = <V>(map: Map<string, V>) => [...map.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return {
    language,
    total_hours: hours(totalS),
    baseline_hours: hours(baselineS),
    tracked_hours: hours(totalS - baselineS),
    sessions,
    content_items: items,
    active_days: days.size,
    first_session_date: rows.length ? localDay(String(rows[0][0])) : null,
    last_session_date: rows.length ? localDay(String(rows[rows.length - 1][0])) : null,
    monthly: sorted(monthly).map(([month, secs]) => ({ month, hours: hours(secs) })),
    by_modality_hours: Object.fromEntries(sorted(byModality).map(([key, secs]) => [key, hours(secs)])),
    estimate: startingEstimate(db, language, today(ctx)),
  };
}

route("GET", /^\/api\/stats\/overview$/, (db, _m, _q, _b, ctx) => ({ languages: addedCodes(db).map((code) => languageOverview(db, ctx, code)) }));

// ------------------------------------------------------------------------------------------------ your level

route("GET", /^\/api\/level\/([^/]+)\/overview$/, (db, m, _q, _b, ctx) => {
  const lang = requireLanguage(db, decodeURIComponent(m[1]));
  return {
    language: lang, profile: getProfile(db, lang), guess: levelGuess(db, lang, today(ctx)), hours_estimate: startingEstimate(db, lang, today(ctx)),
  };
});

// ------------------------------------------------------------------------------------------------ starting point

function startSummary(db: LocalDb, lang: string, ctx: Context) {
  const by = new Map(
    db.rows(
      "SELECT tracking, COALESCE(SUM(active_seconds), 0) FROM activity_sessions WHERE language_code = ? AND is_baseline = 1 GROUP BY tracking",
      [lang],
    ).map(([t, s]) => [String(t), Number(s)]),
  );
  const sessions = new Map(
    db.rows(
      "SELECT tracking = 'import', COALESCE(SUM(active_seconds), 0) FROM activity_sessions WHERE language_code = ? AND is_baseline = 0 GROUP BY 1",
      [lang],
    ).map(([imported, s]) => [Number(imported), Number(s)]),
  );
  const [tracked, importedSessions] = [sessions.get(0) ?? 0, sessions.get(1) ?? 0];
  const [chosen, exam] = [selfLevel(db, lang), examResult(db, lang)];
  const baseline = [...by.values()].reduce((a, b) => a + b, 0);
  return {
    language: lang,
    self_level: chosen,
    can_choose_level: !chosen && !exam && tracked < CHOOSE_BEFORE_HOURS * 3600,
    guess: levelGuess(db, lang, today(ctx)),
    levels: Object.keys(SELF_LEVEL_WORDS),
    exam,
    exams: examCatalogue(lang),
    baseline_hours: pyRound(baseline / 3600, 1),
    imported_baseline_hours: pyRound((by.get("import") ?? 0) / 3600, 1),
    tracked_hours: pyRound(tracked / 3600, 1),
    imported_session_hours: pyRound(importedSessions / 3600, 1),
    has_start: Boolean(chosen || exam || by.size || tracked || importedSessions),
  };
}

const CHOOSE_BEFORE_HOURS = 1; // tracked in the app: after this the estimate has something of its own to go on
const LEVEL_IS_SET = "You choose a level once, when you start a language. Now the app works it out from what you're comfortable with.";

/** A new starting point: the estimate again, and the texts the phone analysed itself scored again. */
export function refresh(db: LocalDb, lang: string, ctx: Context) {
  syncLanguage(db, lang, today(ctx), nowOf(ctx));
  const own = db.rows("SELECT DISTINCT cl.content_item_id FROM content_lemmas cl JOIN content_items ci ON ci.id = cl.content_item_id WHERE ci.language_code = ?", [lang]);
  scoreItems(db, lang, own.map((r) => Number(r[0])));
}

route("GET", /^\/api\/languages\/([^/]+)\/start$/, (db, m, _q, _b, ctx) => startSummary(db, known(db, decodeURIComponent(m[1])), ctx));

// Setting your starting point goes to the computer when it's in reach: it also weighs what you watched there.
route("PUT", /^\/api\/languages\/([^/]+)\/level$/, (db, m, _q, body, ctx) => {
  const lang = known(db, decodeURIComponent(m[1]));
  const level = String(body?.level ?? "");
  if (!(level in SELF_LEVEL_WORDS)) throw new LocalApiError(422, `unknown level '${level}'`);
  const now = startSummary(db, lang, ctx);
  if (now.self_level === level) return now; // sent twice (a retry): nothing to change
  if (!now.can_choose_level) throw new LocalApiError(409, LEVEL_IS_SET);
  return db.tx(() => {
    putSetting(db, `self_level.${lang}`, level);
    refresh(db, lang, ctx);
    return startSummary(db, lang, ctx);
  });
}, "offline");

route("PUT", /^\/api\/languages\/([^/]+)\/exam$/, (db, m, _q, body, ctx) => {
  const lang = known(db, decodeURIComponent(m[1]));
  return db.tx(() => {
    if (body?.exam === null || body?.exam === undefined) putSetting(db, `exam.${lang}`, null);
    else {
      let stored: Record<string, string>;
      try {
        stored = resolveExam(lang, String(body.exam), String(body.level ?? ""));
      } catch (error) {
        throw new LocalApiError(422, (error as Error).message);
      }
      const passed = body.passed_on ? String(body.passed_on).slice(0, 10) : "";
      if (passed) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(passed) || Number.isNaN(Date.parse(passed))) throw new LocalApiError(422, "the date should look like 2025-06-30");
        if (passed > today(ctx)) throw new LocalApiError(422, "that date is in the future");
        stored.passed_on = passed;
      }
      putSetting(db, `exam.${lang}`, stored);
    }
    refresh(db, lang, ctx);
    return startSummary(db, lang, ctx);
  });
}, "offline");

const MAX_BASELINE_HOURS = 20_000;

route("PUT", /^\/api\/languages\/([^/]+)\/baseline$/, (db, m, _q, body, ctx) => {
  const lang = known(db, decodeURIComponent(m[1]));
  const value = Number(body?.hours);
  if (!(value >= 0 && value <= MAX_BASELINE_HOURS)) throw new LocalApiError(422, `hours must be between 0 and ${MAX_BASELINE_HOURS}`);
  return db.tx(() => {
    const ref = `baseline:${lang}`;
    db.run("DELETE FROM activity_sessions WHERE language_code = ? AND tracking = 'manual' AND external_ref = ?", [lang, ref]);
    const imported = Number(
      db.value("SELECT COALESCE(SUM(active_seconds), 0) FROM activity_sessions WHERE language_code = ? AND is_baseline = 1 AND tracking = 'import'", [lang]) ?? 0,
    );
    const extra = Math.max(0, pyRound(value * 3600) - imported);
    if (extra) {
      const stamp = nowOf(ctx).toISOString();
      db.run(
        "INSERT INTO activity_sessions (language_code, activity, modality, tracking, title, started_at, ended_at, active_seconds, is_baseline, " +
          "external_ref, client_uuid) VALUES (?, 'other', 'mixed', 'manual', 'Immersion before Lingo OS', ?, ?, ?, 1, ?, ?)",
        [lang, stamp, stamp, extra, ref, newUlid()],
      );
    }
    refresh(db, lang, ctx);
    return startSummary(db, lang, ctx);
  });
}, "offline");

// How hard something felt moves what's "just right" for you, and the app's best guess of your level. With a computer, the
// guess is worked out there once this arrives: it has the words of everything you watched, the phone only of its own.
route("PUT", /^\/api\/content\/(-?\d+)\/difficulty$/, (db, m, _q, body, ctx) => {
  const id = Number(m[1]);
  const value = (body?.value as number | null | undefined) ?? null;
  if (value !== null && ![1, 2, 3, 4, 5].includes(value)) throw new LocalApiError(422, "a rating goes from 1 (very easy) to 5 (very hard)");
  if (db.value("SELECT 1 FROM content_items WHERE id = ?", [id]) === null) throw new LocalApiError(404, "no such item");
  return db.tx(() => {
    const result = rateDifficulty(db, id, value, nowOf(ctx));
    if (ctx.alone) refresh(db, result.language, ctx);
    return result;
  });
});

// ------------------------------------------------------------------------------------------------ suggestions

// Ranked here, from this copy (ranking.ts): it knows at once what you watched, hid, finished or saved.
route("GET", /^\/api\/feed$/, (db, _m, q, _b, ctx) => {
  const lang = requireLanguage(db, q.get("lang"));
  const shelf = q.get("shelf") ?? "watch";
  if (!["watch", "listen", "read"].includes(shelf)) throw new LocalApiError(422, "shelf is one of watch, listen, read");
  return feed(db, lang, shelf, int(q.get("offset"), 0, 0, 1_000_000), int(q.get("limit"), 24, 1, 60), q.get("level"), ctx);
});

route("GET", /^\/api\/recommend$/, (db, _m, q, _b, ctx) => upNext(db, requireLanguage(db, q.get("lang")), int(q.get("n"), 12, 1, 50), ctx));

/** What you started and didn't finish: kept apart, as suggestions are always new to you. */
route("GET", /^\/api\/continue$/, (db, _m, q, _b, ctx) => continuing(db, requireLanguage(db, q.get("lang")), ctx));

route("GET", /^\/api\/content\/(-?\d+)\/related$/, (db, m, q, _b, ctx) => related(db, Number(m[1]), int(q.get("n"), 8, 1, 30), ctx), "offline");

/** Suggestion cards that were on screen: what each offered, and whether you open it, is what the ranking learns from. */
route("POST", /^\/api\/recommend\/seen$/, (db, _m, _q, body, ctx) => {
  const ids = [...new Set(((body?.ids as unknown[]) ?? []).map(Number))];
  if (!ids.length || ids.length > 200) throw new LocalApiError(422, "ids: 1 to 200 items");
  return { counted: recordSeen(db, ids, String(body?.surface ?? ""), ctx) };
});

route("GET", /^\/api\/taste$/, (db, _m, q, _b, ctx) => tasteSummary(db, currentTaste(db, requireLanguage(db, q.get("lang")), ctx), nowOf(ctx)));

// what you say you want more of, less of or never
route("GET", /^\/api\/interests$/, (db, _m, q) => overview(db, requireLanguage(db, q.get("lang"))));
route("PUT", /^\/api\/interests$/, (db, _m, _q, body, ctx) => {
  const lang = requireLanguage(db, String(body?.lang ?? ""));
  db.tx(() => setWish(db, lang, String(body?.kind ?? ""), String(body?.name ?? ""), (body?.wish as string | null | undefined) ?? null, nowOf(ctx)));
  return overview(db, lang);
});
route("PUT", /^\/api\/interests\/surprise$/, (db, _m, _q, body) => {
  setSurprise(db, String(body?.surprise ?? ""));
  return { surprise: String(body?.surprise) };
});

// ------------------------------------------------------------------------------------------------ saved playlists

const PLAYLIST_LISTS = ["later", "favourites"];

/** Your saved playlists with how far you've got (services/playlists.py saved_list), from this copy. */
route("GET", /^\/api\/playlists$/, (db, _m, q) => {
  const lang = requireLanguage(db, q.get("lang"));
  const wanted = q.get("list");
  const rows = db.all<{ title: string; creator: string | null; metadata_json: string | null }>(
    "SELECT title, creator, metadata_json FROM collections WHERE language_code = ? AND kind = 'youtube_playlist' " +
      "AND json_extract(metadata_json, '$.saved_at') IS NOT NULL ORDER BY json_extract(metadata_json, '$.saved_at') DESC, id DESC",
    [lang],
  );
  const playlists = [];
  for (const row of rows) {
    const meta = JSON.parse(row.metadata_json ?? "{}") as Record<string, unknown>;
    const id = String(meta.playlist_id ?? "");
    if (!/^[\w-]+$/.test(id)) continue;
    const on = (meta.lists as string[] | undefined) ?? ["later"];
    const lists = PLAYLIST_LISTS.filter((name) => on.includes(name));
    if (wanted && !lists.includes(wanted)) continue;
    const path = `$.playlists."${id}"`;
    const videos = db.all<{ id: number; title: string; external_id: string; progress: number | null; place: number; watched: number }>(
      `SELECT ci.id, ci.title, ci.external_id, ci.progress, json_extract(ci.metadata_json, ?) AS place, ${WATCHED_SQL} AS watched ` +
        "FROM content_items ci WHERE json_extract(ci.metadata_json, ?) IS NOT NULL ORDER BY place, ci.id",
      [path, path],
    );
    const next = videos.find((v) => !v.watched);
    playlists.push({
      playlist_id: id, url: `https://www.youtube.com/playlist?list=${id}`, title: row.title, channel: row.creator, lists,
      count: meta.count ?? null, thumbnail_video: meta.thumbnail_video ?? null, saved_at: meta.saved_at,
      summary: {
        videos: videos.length, watched: videos.filter((v) => v.watched).length, measured: 0, coverage: null, bands: {},
        next: next ? { id: next.id, title: next.title, video_id: next.external_id, index: next.place, progress: next.progress ?? 0 } : null,
      },
    });
  }
  return { playlists };
}, "offline");
