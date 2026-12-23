// Your history as the suggestions use it: what you've had already, what you're in the middle of, and what each card
// offered when you were shown it (a port of backend/app/services/history.py).
import { RANKING } from "../generated/ranking.ts";
import type { LocalDb } from "./db.ts";
import { titleKey } from "./detect.ts";
import { ownerKey, seriesOf, type Labelled } from "./labels.ts";

const H = RANKING.history;
/** True for an item `ci` you've watched, read or heard: never suggested again. */
export const SEEN_SQL: string = H.seen_sql;

export interface Seen { anywhere: Set<string>; owned: Set<string> }
const long = (key: string) => [...key].length >= H.same_title_min;

const had = (db: LocalDb, lang: string) =>
  db.rows(`SELECT ci.type, ci.title, ci.creator, json_extract(ci.metadata_json, '$.site') FROM content_items ci WHERE ci.language_code = ? AND ${SEEN_SQL}`, [lang])
    .map(([type, title, creator, site]) => ({ type: String(type), title: String(title ?? ""), creator: creator as string | null, site: site as string | null }));

/** The titles of what you've had, to know a second copy by; and the last part you've had of each numbered series. */
export function alreadyHad(db: LocalDb, lang: string): { seen: Seen; series: Map<string, number> } {
  const seen: Seen = { anywhere: new Set(), owned: new Set() };
  const series = new Map<string, number>();
  for (const item of had(db, lang)) {
    const [key, owner] = [titleKey(item.title), ownerKey(item)];
    if (long(key)) seen.anywhere.add(key);
    if (key) seen.owned.add(`${owner}|${key}`);
    const [name, dated, number] = seriesOf(owner, item.title);
    if (name && !dated && number !== null) series.set(name, Math.max(series.get(name) ?? -1, number));
  }
  for (const [title] of db.rows(
    "SELECT DISTINCT title FROM activity_sessions WHERE language_code = ? AND content_item_id IS NULL AND title IS NOT NULL AND active_seconds >= ?", [lang, H.seen_seconds],
  )) {
    const key = titleKey(String(title));
    if (long(key)) seen.anywhere.add(key);
  }
  return { seen, series };
}

/** `items` without second copies of what you've had, or of each other (the first of two stays: give the best first). */
export function withoutCopies<T extends Labelled>(items: T[], seen: Seen): T[] {
  const met = new Set<string>();
  const metOwned = new Set<string>();
  return items.filter((item) => {
    const key = titleKey(item.title ?? "");
    const pair = `${ownerKey(item)}|${key}`;
    if (key && (seen.owned.has(pair) || metOwned.has(pair) || (long(key) && (seen.anywhere.has(key) || met.has(key))))) return false;
    metOwned.add(pair);
    if (long(key)) met.add(key);
    return true;
  });
}

/** What you're in the middle of, the latest first: started, not finished, not left alone for too long. */
export function unfinished(db: LocalDb, lang: string, now: Date): number[] {
  const days = H.continue_days as Record<string, number>;
  return db
    .rows(
      "SELECT * FROM (SELECT ci.id, ci.type, MAX(COALESCE(ci.last_opened_at, ''), COALESCE((SELECT MAX(COALESCE(s.ended_at, s.started_at)) " +
        "FROM activity_sessions s WHERE s.content_item_id = ci.id), '')) AS at FROM content_items ci WHERE ci.language_code = ? " +
        `AND ci.status NOT IN ('finished', 'dismissed', 'archived', 'abandoned') AND COALESCE(ci.progress, 0) < 0.9 AND ${SEEN_SQL} ` +
        "AND COALESCE(json_extract(ci.metadata_json, '$.opinion'), '') <> 'dislike' " +
        "AND NOT EXISTS (SELECT 1 FROM activity_sessions i WHERE i.content_item_id = ci.id AND i.tracking = 'import')) " +
        "WHERE at <> '' ORDER BY at DESC, id DESC LIMIT 60", [lang],
    )
    .filter(([, type, at]) => now.getTime() - Date.parse(String(at)) <= (days[String(type)] ?? H.continue_default_days) * 86_400_000)
    .slice(0, H.continue_max)
    .map(([id]) => Number(id));
}

export interface Offered { lang: string; place: number; parts: Record<string, unknown> }

/** This card was on screen: keep what the ranking knew of it. */
export function record(db: LocalDb, id: number, offered: Offered, surface: string, now: Date): void {
  db.run("INSERT INTO suggestion_log (language_code, content_item_id, shown_at, surface, place, offered_json) VALUES (?, ?, ?, ?, ?, ?)", [
    offered.lang, id, now.toISOString(), surface.slice(0, 20), offered.place, JSON.stringify(offered.parts),
  ]);
}

export const prune = (db: LocalDb, now: Date) =>
  db.run("DELETE FROM suggestion_log WHERE shown_at < ?", [new Date(now.getTime() - H.keep_days * 86_400_000).toISOString()]);

export interface Lesson { item: number; parts: Record<string, number>; place: number | null; opened: boolean; age: number }

/** What each showing led to: opened within a day of it, and before the card was shown again. */
export function lessons(db: LocalDb, lang: string, now: Date): Lesson[] {
  const shown = new Map<number, [number, number | null, Record<string, number>][]>();
  for (const [id, at, place, offered] of db.rows(
    "SELECT content_item_id, shown_at, place, offered_json FROM suggestion_log WHERE language_code = ? ORDER BY shown_at, id", [lang],
  )) {
    const list = shown.get(Number(id)) ?? [];
    list.push([Date.parse(String(at)), place as number | null, JSON.parse(String(offered)) as Record<string, number>]);
    shown.set(Number(id), list);
  }
  if (!shown.size) return [];
  const starts = new Map<number, number[]>();
  for (const [id, at] of db.rows(
    "SELECT content_item_id, started_at FROM activity_sessions WHERE is_baseline = 0 AND language_code = :l AND content_item_id IS NOT NULL " +
      "UNION SELECT id, last_opened_at FROM content_items WHERE last_opened_at IS NOT NULL AND language_code = :l", { l: lang },
  )) {
    if (shown.has(Number(id))) starts.set(Number(id), [...(starts.get(Number(id)) ?? []), Date.parse(String(at))]);
  }
  const within = H.answer_hours * 3_600_000;
  const out: Lesson[] = [];
  for (const [item, showings] of shown) {
    showings.forEach(([at, place, parts], n) => {
      const until = Math.min(at + within, n + 1 < showings.length ? showings[n + 1][0] : now.getTime() + within);
      const opened = (starts.get(item) ?? []).some((start) => start >= at - 60_000 && start < until);
      out.push({ item, parts, place, opened, age: Math.max(0, (now.getTime() - at) / 86_400_000) });
    });
  }
  return out;
}
