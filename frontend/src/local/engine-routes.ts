// The phone's answers that use its light engine (docs/SYNC.md, phase 4): your overview, the Level Lab, your starting
// point, and suggestions while the computer is out of reach. Each mirrors a handler of the computer's API
// (backend/app/api/stats.py, level.py, languages.py, content.py) and gives the same answer from the same data.
import { newUlid } from "./api.ts";
import type { LocalDb } from "./db.ts";
import {
  examCatalogue, examResult, getProfile, resolveExam, scoreItems, SELF_LEVEL_WORDS, selfLevel, startingEstimate, syncLanguage,
} from "./engine.ts";
import { pack, type Suggestions } from "./packs.ts";
import {
  addedCodes, hours, int, localDay, LocalApiError, nowOf, putSetting, pyRound, requireLanguage, route, type Context,
} from "./router.ts";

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

// ------------------------------------------------------------------------------------------------ Level Lab

const COMPUTER_ONLY = "The Level Lab test runs on the computer. Its results reach this phone with the next sync.";

route("GET", /^\/api\/level\/([^/]+)\/overview$/, (db, m, _q, _b, ctx) => {
  const lang = requireLanguage(db, decodeURIComponent(m[1]));
  const skills: Record<string, Record<string, unknown>> = {};
  for (const r of db.all<Record<string, unknown>>(
    "SELECT skill, band, band_low, band_high, last_tested_at FROM skill_estimates WHERE language_code = ? AND skill = 'vocabulary'",
    [lang],
  )) {
    skills[String(r.skill)] = { band: r.band, band_low: r.band_low, band_high: r.band_high, last_tested_at: r.last_tested_at };
  }
  const history = db
    .all<Record<string, unknown>>(
      "SELECT id, skill, method, result_json, finished_at FROM assessments WHERE language_code = ? AND skill = 'vocabulary' " +
        "AND status = 'done' ORDER BY finished_at DESC LIMIT 10",
      [lang],
    )
    .map((r) => ({ id: r.id, skill: r.skill, method: r.method, result: JSON.parse(String(r.result_json || "{}")), finished_at: r.finished_at }));
  for (const entry of history) {
    const skill = (skills[String(entry.skill)] ??= {});
    if (!("result" in skill)) skill.result = entry.result;
  }
  return {
    language: lang,
    profile: getProfile(db, lang),
    hours_estimate: startingEstimate(db, lang, today(ctx)),
    skills,
    history,
    // the Level Lab test runs only on the computer (docs/LEVEL_LAB.md); the phone shows its results
    test: { ready: false, reason: COMPUTER_ONLY, where: "phone" },
  };
});

/** The test itself is the computer's alone: the phone never starts, answers or finishes one, nor passes it on. */
route("POST", /^\/api\/level\/([^/]+)\/vocab\/start$/, () => {
  throw new LocalApiError(409, COMPUTER_ONLY);
});
route("POST", /^\/api\/level\/vocab\/(\d+)\/(answer|finish)$/, () => {
  throw new LocalApiError(409, COMPUTER_ONLY);
});

// ------------------------------------------------------------------------------------------------ starting point

function startSummary(db: LocalDb, lang: string) {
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
  const profile = getProfile(db, lang);
  const baseline = [...by.values()].reduce((a, b) => a + b, 0);
  return {
    language: lang,
    self_level: selfLevel(db, lang),
    levels: Object.keys(SELF_LEVEL_WORDS),
    exam: examResult(db, lang),
    exams: examCatalogue(lang),
    measured: Boolean(profile?.measured),
    baseline_hours: pyRound(baseline / 3600, 1),
    imported_baseline_hours: pyRound((by.get("import") ?? 0) / 3600, 1),
    tracked_hours: pyRound(tracked / 3600, 1),
    imported_session_hours: pyRound(importedSessions / 3600, 1),
    has_start: Boolean(selfLevel(db, lang) || examResult(db, lang) || by.size || tracked || importedSessions || profile?.measured),
  };
}

/** A new starting point: the estimate again, and the texts the phone analysed itself scored again. */
export function refresh(db: LocalDb, lang: string, ctx: Context) {
  syncLanguage(db, lang, today(ctx), nowOf(ctx));
  const own = db.rows("SELECT DISTINCT cl.content_item_id FROM content_lemmas cl JOIN content_items ci ON ci.id = cl.content_item_id WHERE ci.language_code = ?", [lang]);
  scoreItems(db, lang, own.map((r) => Number(r[0])));
}

route("GET", /^\/api\/languages\/([^/]+)\/start$/, (db, m) => startSummary(db, known(db, decodeURIComponent(m[1]))));

// Setting your starting point goes to the computer when it's in reach: it also weighs what you watched there.
route("PUT", /^\/api\/languages\/([^/]+)\/level$/, (db, m, _q, body, ctx) => {
  const lang = known(db, decodeURIComponent(m[1]));
  const level = (body?.level as string | null | undefined) ?? null;
  if (level !== null && !(level in SELF_LEVEL_WORDS)) throw new LocalApiError(422, `unknown level '${level}'`);
  return db.tx(() => {
    putSetting(db, `self_level.${lang}`, level);
    refresh(db, lang, ctx);
    return startSummary(db, lang);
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
    return startSummary(db, lang);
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
    return startSummary(db, lang);
  });
}, "offline");

// ------------------------------------------------------------------------------------------------ suggestions

const SHELF_TYPES: Record<string, string[]> = {
  watch: ["youtube", "video", "audio"],
  listen: ["podcast_episode"],
  read: ["epub", "pdf", "article", "text"],
};
const WATCHED_TYPES = ["youtube", "video", "audio", "podcast_episode"];
const READ_TYPES = SHELF_TYPES.read;
const LEVEL_FILTER: Record<string, string[]> = { easy: ["too_easy", "comfortable"], right: ["i_plus_1"], hard: ["stretch", "too_hard"] };

interface Row {
  id: number;
  gid: string | null;
  type: string;
  origin: string;
  analysed: number;
  creator: string | null;
  status: string;
  progress: number;
  metadata_json: string;
  watched: number;
  imported: number;
}

/** What's suggestible now: never anything you watched, finished, dismissed, archived or disliked. */
function suggestible(db: LocalDb, lang: string, types: string[]): Map<string, Row & { band: string | null }> {
  const marks = types.map(() => "?").join(", ");
  const rows = db.all<Row & { band: string | null }>(
    "SELECT ci.id, ci.gid, ci.type, ci.origin, ci.creator, ci.status, ci.progress, ci.metadata_json, cs.band, " +
      "EXISTS (SELECT 1 FROM content_analysis ca WHERE ca.content_item_id = ci.id) AS analysed, " +
      "(SELECT COUNT(*) FROM activity_sessions s WHERE s.content_item_id = ci.id AND s.is_baseline = 0) AS watched, " +
      "EXISTS (SELECT 1 FROM activity_sessions ws WHERE ws.content_item_id = ci.id AND ws.tracking = 'import') AS imported " +
      `FROM content_items ci LEFT JOIN content_scores cs ON cs.content_item_id = ci.id WHERE ci.language_code = ? AND ci.type IN (${marks}) ` +
      "AND ci.status NOT IN ('dismissed', 'archived', 'finished') AND COALESCE(json_extract(ci.metadata_json, '$.opinion'), '') <> 'dislike'",
    [lang, ...types],
  );
  const out = new Map<string, Row & { band: string | null }>();
  for (const row of rows) {
    if (WATCHED_TYPES.includes(row.type) && row.imported) continue;
    out.set(row.gid ?? `#${row.id}`, row);
  }
  return out;
}

const kindOf = (type: string) => (type === "manga_volume" ? "manga" : type === "podcast_episode" ? "podcast" : READ_TYPES.includes(type) ? "reading" : "video");

/** A suggestion as the computer presented it, brought up to date with what changed on the phone since. */
function present(card: Record<string, unknown>, row: Row) {
  const meta = JSON.parse(row.metadata_json || "{}") as Record<string, unknown>;
  return { ...card, id: row.id, status: row.status, progress: row.progress, later: Boolean(meta.saved_at), watched: row.watched };
}

/** One the phone scored itself (a text it analysed): as the computer would present it, without your taste. Used alone,
 * with no frequency list, a text has no score: it comes with no level and no share known (scoreItems), and last. */
function presentOwn(db: LocalDb, row: Row) {
  const item = db.get<Record<string, unknown>>(
    "SELECT ci.id, ci.type, ci.title, ci.creator, ci.source, ci.external_id, ci.source_url AS url, ci.duration_sec, ci.word_count, ci.status, " +
      "ci.progress, ci.origin, cs.coverage, cs.i1_score, cs.band, cs.expected_unknown, cs.estimated, ci.collection_id, ci.collection_index " +
      "FROM content_items ci LEFT JOIN content_scores cs ON cs.content_item_id = ci.id WHERE ci.id = ?",
    [row.id],
  );
  if (!item) return null;
  const meta = JSON.parse(row.metadata_json || "{}") as Record<string, unknown>;
  const fit = Number(item.i1_score) || 0;
  const continuing = item.status === "in_progress" && Number(item.progress || 0) < 0.9;
  const freshness = continuing ? 1.25 : 1;
  const added = item.type === "podcast_episode" ? "from a show you follow" : item.origin === "scraper" ? "found for you" : "you added it";
  // a level can't be measured without the language's frequency list
  const reasons = item.coverage === null ? [added, "level not measured yet"] : [`≈ ${Math.round(Number(item.coverage) * 100)}% known`];
  if (continuing) reasons.push("continue where you left off");
  return {
    ...item,
    learning_words: Number(
      db.value(
        "SELECT COUNT(*) FROM content_lemmas cl JOIN user_words w ON w.lexeme_id = cl.lexeme_id WHERE cl.content_item_id = ? AND w.status IN ('learning', 'familiar')",
        [row.id],
      ) ?? 0,
    ),
    watched: row.watched, speech_wpm: null, image: meta.image ?? null, site: meta.site ?? null, later: Boolean(meta.saved_at),
    estimated: Boolean(item.estimated), level_basis: null, kind: kindOf(String(item.type)), score: pyRound(fit * freshness, 4), reasons,
    explain: { fit: pyRound(fit, 3), freshness, confidence: 1, taste: 1, parts: {}, weights: {}, explore: false },
  };
}

const PER_CREATOR = 3; // of so many cards in a row, a channel or site has one

/** Best first, but not one channel or site after another: a card waits while its creator is among the last few. */
function spread<T>(cards: T[], creatorOf: (card: T) => string | null): T[] {
  const waiting = [...cards];
  const out: T[] = [];
  while (waiting.length) {
    const recent = out.slice(1 - PER_CREATOR).map(creatorOf);
    const at = waiting.findIndex((card) => !creatorOf(card) || !recent.includes(creatorOf(card)));
    out.push(...waiting.splice(Math.max(0, at), 1));
  }
  return out;
}

/** A shelf's suggestions: the computer's ranking from its last sync, then what the phone added and scored itself. */
export function ranked(db: LocalDb, lang: string, shelf: string, level: string | null) {
  const types = SHELF_TYPES[shelf];
  const open = suggestible(db, lang, types);
  const snapshot = pack<Suggestions>(db, "suggestions", lang);
  const out: Record<string, unknown>[] = [];
  const placed = new Set<string>();
  for (const gid of snapshot?.shelves[shelf] ?? []) {
    const row = open.get(gid);
    const card = snapshot?.items[gid];
    if (!row || !card) continue;
    out.push(present(card, row));
    placed.add(gid);
  }
  // without a ranking from a computer (used alone), what you added shows even unmeasured: else it was only on your shelf
  const own = [...open.entries()]
    // (a find nothing is known about yet, from a computer once paired, stays out)
    .filter(([gid, row]) => !placed.has(gid) && !snapshot?.items[gid] && (row.band !== null || (!snapshot && (row.origin !== "scraper" || row.type === "podcast_episode" || row.analysed))))
    .map(([, row]) => presentOwn(db, row))
    .filter((card): card is NonNullable<ReturnType<typeof presentOwn>> => card !== null)
    .sort((a, b) => b.score - a.score);
  // the phone's own items take their place by score among the computer's
  if (!out.length) out.push(...spread(own, (card) => (card as { creator?: string | null }).creator ?? null));
  else for (const card of own) {
    const at = out.findIndex((c) => Number(c.score) < card.score);
    out.splice(at < 0 ? out.length : at, 0, card);
  }
  return level && LEVEL_FILTER[level] ? out.filter((c) => LEVEL_FILTER[level].includes(String(c.band))) : out;
}

route("GET", /^\/api\/feed$/, (db, _m, q) => {
  const lang = requireLanguage(db, q.get("lang"));
  const shelf = q.get("shelf") ?? "watch";
  if (!SHELF_TYPES[shelf]) throw new LocalApiError(422, "shelf is one of watch, listen, read");
  const offset = int(q.get("offset"), 0, 0, 1_000_000);
  const limit = int(q.get("limit"), 24, 1, 60);
  const ordered = ranked(db, lang, shelf, q.get("level"));
  const page = ordered.slice(offset, offset + limit);
  const end = offset + page.length;
  return {
    language: lang, shelf, total: ordered.length, estimated: ordered.filter((i) => i.estimated).length, items: page,
    next_offset: end < ordered.length ? end : null,
  };
}, "offline");

route("GET", /^\/api\/recommend$/, (db, _m, q) => {
  const lang = requireLanguage(db, q.get("lang"));
  const n = int(q.get("n"), 12, 1, 50);
  const snapshot = pack<Suggestions>(db, "suggestions", lang);
  const shelves = Object.keys(SHELF_TYPES).map((shelf) => ranked(db, lang, shelf, null));
  const byId = new Map(shelves.flat().map((card) => [card.id as number, card]));
  const picks: Record<string, unknown>[] = [];
  const taken = new Set<number>();
  const take = (card: Record<string, unknown> | undefined) => {
    if (card && !taken.has(card.id as number) && picks.length < n) {
      picks.push(card);
      taken.add(card.id as number);
    }
  };
  for (const gid of snapshot?.up_next ?? []) {
    const id = db.value<number>("SELECT id FROM content_items WHERE gid = ?", [gid]);
    if (id !== null) take(byId.get(id));
  }
  for (let i = 0; picks.length < n && shelves.some((s) => i < s.length); i++) for (const shelf of shelves) take(shelf[i]);
  return { language: lang, available: byId.size, picks };
}, "offline");

/** Suggestion cards that were on screen: ones you keep passing by without opening slowly sink (services/ranker.py). */
route("POST", /^\/api\/recommend\/seen$/, (db, _m, _q, body, ctx) => {
  const ids = [...new Set(((body?.ids as unknown[]) ?? []).map(Number))];
  if (!ids.length || ids.length > 200) throw new LocalApiError(422, "ids: 1 to 200 items");
  const now = nowOf(ctx);
  const before = new Date(now.getTime() - 6 * 3600_000).toISOString();
  let counted = 0;
  db.tx(() => {
    for (const id of ids) {
      counted += db.run(
        "INSERT INTO item_impressions (content_item_id, shown, first_shown_at, last_shown_at) SELECT ?, 1, ?, ? " +
          "WHERE EXISTS (SELECT 1 FROM content_items WHERE id = ?) ON CONFLICT(content_item_id) DO UPDATE SET shown = shown + 1, " +
          "last_shown_at = excluded.last_shown_at WHERE item_impressions.last_shown_at IS NULL OR item_impressions.last_shown_at < ?",
        [id, now.toISOString(), now.toISOString(), id, before],
      ).changes;
    }
  });
  return { counted };
});
