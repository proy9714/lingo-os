// What you say you like (more, less or never of a subject, a format or a channel), and × with its reasons: ports of
// backend/app/services/preferences.py and feedback.py.
import { RANKING } from "../generated/ranking.ts";
import { getItem, setMetadata, setWatched } from "./api.ts";
import type { LocalDb } from "./db.ts";
import { rateDifficulty } from "./engine.ts";
import { classify, FORMAT_NAMES, labelSubjects, learnerOwners, nameKey, ownerOf, SUBJECTS, type Labelled } from "./labels.ts";
import { wordSubjects } from "./packs.ts";
import { LocalApiError, putSetting, setting } from "./router.ts";

const P = RANKING.preferences;
const F = RANKING.feedback;
const CHOICES = P.choices as Record<string, number>;
const SURPRISE_KEY = "reco.surprise";

interface Wish { kind: string; name: string; wish: "more" | "less" | "never"; weight: number }

function listing(db: LocalDb, lang: string): Wish[] {
  return db
    .rows("SELECT topic, weight FROM interests WHERE language_code IN (?, '*') AND origin = 'manual' ORDER BY updated_at DESC, id DESC", [lang])
    .map(([topic, weight]): Wish => {
      const at = String(topic).indexOf(":");
      const w = Number(weight);
      return { kind: String(topic).slice(0, Math.max(0, at)), name: String(topic).slice(at + 1), wish: w <= CHOICES.never ? "never" : w < 0 ? "less" : "more", weight: w };
    })
    .filter((row) => P.kinds.includes(row.kind) && row.name);
}

const keyOf = (kind: string, name: string) => (kind === "channel" ? nameKey(name) : name);

/** Say it, or take it back with null. Returns what was said before. */
export function setWish(db: LocalDb, lang: string, kind: string, given: string, wish: string | null, now: Date): string | null {
  const name = given.trim().split(/\s+/).join(" ").slice(0, 200);
  if (!P.kinds.includes(kind) || !name || (kind === "subject" && !SUBJECTS.includes(name)) || (kind === "format" && !FORMAT_NAMES.includes(name))) {
    throw new LocalApiError(422, `there's no ${kind} '${name}'`);
  }
  if (wish !== null && !(wish in CHOICES)) throw new LocalApiError(422, "a wish is more, less or never");
  const scope = kind === "channel" ? lang : "*";
  let before: string | null = null;
  for (const row of listing(db, lang)) {
    if (row.kind !== kind || keyOf(kind, row.name) !== keyOf(kind, name)) continue;
    before = row.wish;
    db.run("DELETE FROM interests WHERE language_code = ? AND topic = ?", [scope, `${kind}:${row.name}`]);
  }
  if (wish !== null) {
    db.run(
      "INSERT INTO interests (language_code, topic, weight, origin, updated_at) VALUES (?, ?, ?, 'manual', ?) " +
        "ON CONFLICT(language_code, topic) DO UPDATE SET weight = excluded.weight, origin = 'manual', updated_at = excluded.updated_at",
      [scope, `${kind}:${name}`, CHOICES[wish], now.toISOString()],
    );
  }
  return before;
}

export type Wishes = Record<string, Map<string, number>>;
/** What you said, for the ranking: a channel by its key. */
export function wishesOf(db: LocalDb, lang: string): Wishes {
  const out: Wishes = Object.fromEntries(P.kinds.map((kind) => [kind, new Map<string, number>()]));
  for (const row of listing(db, lang)) {
    const key = keyOf(row.kind, row.name);
    if (!out[row.kind].has(key)) out[row.kind].set(key, row.weight);
  }
  return out;
}

export function surpriseOf(db: LocalDb): string {
  const value = setting<string>(db, SURPRISE_KEY, "balanced");
  return P.surprise.includes(value) ? value : "balanced";
}
export function setSurprise(db: LocalDb, value: string): void {
  if (!P.surprise.includes(value)) throw new LocalApiError(422, "choose familiar, balanced or surprising");
  putSetting(db, SURPRISE_KEY, value);
}

export const overview = (db: LocalDb, lang: string) => ({
  language: lang,
  interests: listing(db, lang).map(({ kind, name, wish }) => ({ kind, name, wish })),
  subjects: SUBJECTS, formats: FORMAT_NAMES, surprise: surpriseOf(db),
});

// ------------------------------------------------------------------------------------------------ × and why

const WISHES = F.wishes as Record<string, string>;
const RATINGS = F.ratings as Record<string, number>;

type Item = ReturnType<typeof getItem>;

function about(db: LocalDb, item: Item): Record<string, string | null> {
  const meta = item.metadata as Record<string, unknown>;
  const lang = String(item.language);
  const row: Labelled = {
    id: Number(item.id), type: String(item.type), title: item.title as string, creator: item.creator as string | null,
    site: (meta.site as string | undefined) ?? null, _audience: (meta.audience as string | undefined) ?? null,
  };
  const words = wordSubjects(db, lang);
  labelSubjects(db, lang, [row], words.subjects, words.version);
  return { channel: ownerOf(row), subject: row.subject ?? null, format: classify(row, learnerOwners(db, lang))[1] };
}

function takeBackReason(db: LocalDb, item: Item, now: Date): void {
  const meta = item.metadata as Record<string, unknown>;
  const reason = meta.dismiss_reason as string | undefined;
  if (!reason) return;
  if (reason in WISHES && meta.dismiss_about) setWish(db, String(item.language), reason, String(meta.dismiss_about), (meta.dismiss_before as string | undefined) ?? null, now);
  else if (reason in RATINGS) rateDifficulty(db, Number(item.id), (meta.dismiss_before as number | undefined) ?? null, now);
  db.run("UPDATE content_items SET metadata_json = json_remove(metadata_json, '$.dismiss_reason', '$.dismiss_about', '$.dismiss_before') WHERE id = ?", [Number(item.id)]);
}

/** Hide it, for `reason` if there is one. Can be called again to say why, or to change it. */
export function dismiss(db: LocalDb, id: number, reason: string | null, now: Date) {
  if (reason !== null && !F.reasons.includes(reason)) throw new LocalApiError(422, `a reason is one of ${F.reasons.join(", ")}`);
  takeBackReason(db, getItem(db, id), now);
  const item = getItem(db, id);
  const names = about(db, item);
  if (reason === "seen") {
    if (item.status === "dismissed") restore(db, id, now);
    setWatched(db, id, true, now);
    return { ok: true, about: names };
  }
  if (item.status !== "dismissed") setMetadata(db, id, { before_dismiss: item.status });
  db.run("UPDATE content_items SET status = 'dismissed' WHERE id = ?", [id]);
  setMetadata(db, id, { dismissed_by_you: 1, dismissed_at: now.toISOString() });
  if (reason && reason in WISHES) {
    const name = names[reason];
    if (!name) throw new LocalApiError(422, `nothing is known about its ${reason}`);
    const before = setWish(db, String(item.language), reason, name, WISHES[reason], now);
    setMetadata(db, id, { dismiss_reason: reason, dismiss_about: name, dismiss_before: before });
  } else if (reason && reason in RATINGS) {
    setMetadata(db, id, { dismiss_reason: reason, dismiss_before: item.difficulty ?? null });
    rateDifficulty(db, id, RATINGS[reason], now);
  } else if (reason) setMetadata(db, id, { dismiss_reason: reason });
  return { ok: true, about: names };
}

/** Take × back, with its reason. */
export function restore(db: LocalDb, id: number, now: Date): void {
  const item = getItem(db, id);
  takeBackReason(db, item, now);
  if (item.status !== "dismissed") return;
  db.run(
    "UPDATE content_items SET status = COALESCE(json_extract(metadata_json, '$.before_dismiss'), 'candidate'), " +
      "metadata_json = json_remove(metadata_json, '$.before_dismiss', '$.dismissed_by_you', '$.dismissed_at') WHERE id = ?", [id],
  );
}
