// Shadowing on the phone (backend/app/services/shadowing.py and api/shadowing.py): clips from the lines of videos,
// episodes and texts, your recordings, and how much of a line was recognised.
//
// Clips, attempts and scores sync; the recordings don't: they stay on the phone that made them (sync/secret.ts), at most
// LIMIT of them. An attempt's score is only ever measured from what speech recognition heard in that very attempt.
import { splitSentences } from "../lib/sentences.ts";
import type { LocalDb } from "./db.ts";
import { cuesOf } from "./content-routes.ts";
import { isWatched } from "./labels.ts";
import { LocalApiError, NotHere, pyJson, requireLanguage, route, type Context } from "./router.ts";
import { score, wordDiff, type Timing } from "./spoken-match.ts";

/** Where this phone keeps recordings. */
export interface Recordings {
  put(name: string, audio: Blob): Promise<void>;
  get(name: string): Promise<Blob | null>;
  remove(name: string): Promise<void>;
  list(): Promise<{ name: string; size: number; at: number }[]>;
}

const MAX_RECORDING = 20 * 1024 * 1024;
export const LIMIT = 100 * 1024 * 1024; // all of them together: then the oldest go
const FOLDER = "recordings/shadow/phone/"; // how the attempts name this kind of recording
const TYPES: Record<string, string> = { "audio/webm": ".webm", "audio/ogg": ".ogg", "audio/mp4": ".m4a", "audio/mpeg": ".mp3", "audio/wav": ".wav" };

const CLIPS =
  "SELECT c.id, c.language_code AS language, c.content_item_id, c.cue_id, c.start_ms, c.end_ms, c.text, c.reference_kind, c.favorite, " +
  "c.practice_count, c.created_at, ci.title AS item_title, ci.source AS item_source, ci.external_id, ci.type AS item_type, " +
  "(SELECT MAX(a.text_similarity) FROM shadow_attempts a WHERE a.clip_id = c.id) AS best, " +
  "(SELECT MAX(a.created_at) FROM shadow_attempts a WHERE a.clip_id = c.id) AS last_practised " +
  "FROM shadow_clips c LEFT JOIN content_items ci ON ci.id = c.content_item_id";

const nameIn = (path: unknown) => (String(path ?? "").startsWith(FOLDER) ? String(path).slice(FOLDER.length) : null);

const kept = async (ctx: Context) => new Set(((await ctx.recordings?.list().catch(() => [])) ?? []).map((f) => f.name));

async function attempts(db: LocalDb, ctx: Context, clipId: number) {
  const here = await kept(ctx);
  return db
    .all(
      "SELECT id, recording_path, duration_ms, stt_text, text_similarity, analysis_json, self_rating, created_at FROM shadow_attempts WHERE clip_id = ? ORDER BY created_at DESC, id DESC LIMIT 30",
      [clipId],
    )
    .map((r) => {
      const analysis = JSON.parse(String(r.analysis_json || "{}")) as { diff?: unknown[]; timing?: Timing };
      const name = nameIn(r.recording_path);
      return {
        id: Number(r.id), duration_ms: r.duration_ms, heard: r.stt_text, similarity: r.text_similarity, diff: analysis.diff ?? [], self_rating: r.self_rating,
        created_at: r.created_at, timing: analysis.timing ?? null,
        // where its recording is: here, on the device that made it, or there is none
        audio: !r.recording_path ? null : name && here.has(name) ? "here" : "elsewhere",
      };
    });
}

function clipRow(db: LocalDb, id: number) {
  const row = db.get(`${CLIPS} WHERE c.id = ?`, [id]);
  if (!row) throw new LocalApiError(404, "no such clip");
  return { ...(row as Record<string, unknown>), favorite: Boolean(row.favorite) } as Record<string, unknown>;
}

const clipOf = async (db: LocalDb, ctx: Context, id: number) => ({ ...clipRow(db, id), attempts: await attempts(db, ctx, id) });

route("GET", /^\/api\/shadow\/clips$/, (db, _m, query) =>
  db
    .all(`${CLIPS} WHERE c.language_code = ? ORDER BY c.favorite DESC, last_practised DESC, c.created_at DESC LIMIT 100`, [query.get("lang")])
    .map((r) => ({ ...r, favorite: Boolean(r.favorite) })), "offline");

route("POST", /^\/api\/shadow\/clips$/, async (db, _m, _q, body, ctx) => {
  const lang = requireLanguage(db, String(body?.lang ?? ""));
  const text = String(body?.text ?? "").replace(/\s+/g, " ").trim().slice(0, 500);
  if (!text) throw new LocalApiError(422, "a clip needs a line of text");
  const item = typeof body?.content_item_id === "number" ? body.content_item_id : null;
  if (item !== null && db.value("SELECT 1 FROM content_items WHERE id = ?", [item]) === null) throw new LocalApiError(404, "That isn't on this phone any more.");
  const [start, end] = [Math.max(0, Number(body?.start_ms ?? 0) || 0), Math.max(0, Number(body?.end_ms ?? 0) || 0)];
  const media = item !== null && end > start;
  // one clip a line: a video's line is known by its time (its number is each device's own), any other by its words
  const existing = media
    ? db.value<number>("SELECT id FROM shadow_clips WHERE content_item_id = ? AND end_ms > start_ms AND ABS(start_ms - ?) <= 60 ORDER BY ABS(start_ms - ?), id LIMIT 1", [item, start, start])
    : db.value<number>("SELECT id FROM shadow_clips WHERE language_code = ? AND content_item_id IS ? AND end_ms <= start_ms AND text = ? ORDER BY id LIMIT 1", [lang, item, text]);
  if (existing !== null) return clipOf(db, ctx, existing);
  const cue = media ? cuesOf(db, item).find((c) => Math.abs(c.start_ms - start) <= 60)?.id ?? null : null;
  const id = db.run(
    "INSERT INTO shadow_clips (language_code, content_item_id, cue_id, start_ms, end_ms, text, reference_kind) VALUES (?, ?, ?, ?, ?, ?, ?)",
    [lang, item, cue, media ? start : 0, media ? end : 0, text, media ? "media" : "tts"],
  ).lastId;
  return clipOf(db, ctx, id);
}, "offline");

route("GET", /^\/api\/shadow\/clips\/(\d+)$/, (db, m, _q, _b, ctx) => clipOf(db, ctx, Number(m[1])), "offline");

route("PATCH", /^\/api\/shadow\/clips\/(\d+)$/, (db, m, _q, body, ctx) => {
  db.run("UPDATE shadow_clips SET favorite = ? WHERE id = ?", [Boolean(body?.favorite), Number(m[1])]);
  return clipOf(db, ctx, Number(m[1]));
}, "offline");

route("DELETE", /^\/api\/shadow\/clips\/(\d+)$/, async (db, m, _q, _b, ctx) => {
  const id = Number(m[1]);
  clipRow(db, id);
  const names = db.rows("SELECT recording_path FROM shadow_attempts WHERE clip_id = ?", [id]).map(([path]) => nameIn(path));
  for (const name of names) if (name) await ctx.recordings?.remove(name).catch(() => undefined);
  db.run("DELETE FROM shadow_clips WHERE id = ?", [id]);
  return { deleted: true };
}, "offline");

// ------------------------------------------------------------------------------------------------ attempts

/** An attempt lost its recording: what was measured stays; one with nothing measured has nothing left to show. */
function forget(db: LocalDb, name: string): void {
  db.run("DELETE FROM shadow_attempts WHERE recording_path = ? AND text_similarity IS NULL", [FOLDER + name]);
  db.run("UPDATE shadow_attempts SET recording_path = '' WHERE recording_path = ?", [FOLDER + name]);
}

async function makeRoom(db: LocalDb, recordings: Recordings, keep: string): Promise<void> {
  const files = (await recordings.list()).sort((a, b) => a.at - b.at);
  let total = files.reduce((sum, f) => sum + f.size, 0);
  for (const file of files) {
    if (total <= LIMIT) return;
    if (file.name === keep) continue;
    await recordings.remove(file.name);
    forget(db, file.name);
    total -= file.size;
  }
}

const number = (value: unknown, max: number) => Math.round(Math.max(0, Math.min(max, Number(value) || 0)));

function timingOf(value: unknown): Timing | null {
  const t = value as Partial<Timing> | null | undefined;
  if (!t || typeof t !== "object" || !Number(t.speech_ms)) return null;
  return { speech_ms: number(t.speech_ms, 600_000), pauses: number(t.pauses, 1000), pause_ms: number(t.pause_ms, 600_000) };
}

/** `audio`: the recording (this request never leaves the phone), left out when only the words were listened to. */
route("POST", /^\/api\/shadow\/clips\/(\d+)\/attempts$/, async (db, m, _q, body, ctx) => {
  const id = Number(m[1]);
  const clip = clipRow(db, id);
  const audio = body?.audio instanceof Blob ? body.audio : null;
  const heard = String(body?.heard ?? "").trim().slice(0, 1000);
  if (!audio && !heard) throw new LocalApiError(422, "Nothing was recognised, so there is nothing to compare. Try again, a little louder.");
  let name = "";
  if (audio) {
    if (!audio.size) throw new LocalApiError(422, "The recording is empty: the microphone gave no sound. Try again.");
    if (audio.size > MAX_RECORDING) throw new LocalApiError(422, "recordings are limited to 20 MB");
    const suffix = TYPES[audio.type.split(";")[0] || "audio/webm"];
    if (!suffix) throw new LocalApiError(422, "unsupported audio format");
    if (!ctx.recordings) throw new LocalApiError(500, "There is nowhere to keep recordings here.");
    name = crypto.randomUUID() + suffix;
    try {
      await ctx.recordings.put(name, audio);
    } catch {
      throw new LocalApiError(507, "The recording couldn't be kept: is the phone's storage full? You can delete older recordings below.");
    }
  }
  const lang = String(clip.language);
  const line = String(clip.text);
  const time = audio ? timingOf(body?.timing) : null;
  let attempt: number;
  try {
    attempt = db.tx(() => {
      const added = db.run(
        "INSERT INTO shadow_attempts (clip_id, recording_path, duration_ms, stt_text, text_similarity, analysis_json) VALUES (?, ?, ?, ?, ?, ?)",
        [id, name ? FOLDER + name : "", number(body?.duration_ms, 3_600_000), heard || null, heard ? score(lang, line, heard) : null,
          pyJson({ diff: heard ? wordDiff(lang, line, heard) : [], ...(time ? { timing: time } : {}) }, false)],
      ).lastId;
      db.run("UPDATE shadow_clips SET practice_count = practice_count + 1 WHERE id = ?", [id]);
      return added;
    });
  } catch (error) {
    if (name) await ctx.recordings?.remove(name).catch(() => undefined); // (the clip was deleted meanwhile)
    throw error;
  }
  if (name && ctx.recordings) await makeRoom(db, ctx.recordings, name).catch(() => undefined);
  return (await attempts(db, ctx, id)).find((a) => a.id === attempt);
}, "offline");

const recordingOf = (db: LocalDb, id: number) => nameIn(db.value("SELECT recording_path FROM shadow_attempts WHERE id = ?", [id]));

route("GET", /^\/api\/shadow\/attempts\/(\d+)\/audio$/, async (db, m, _q, _b, ctx) => {
  const name = recordingOf(db, Number(m[1]));
  const audio = name ? await ctx.recordings?.get(name) : null;
  if (!audio) throw new LocalApiError(404, "This recording is on the device that made it.");
  return audio;
}, "offline");

route("DELETE", /^\/api\/shadow\/attempts\/(\d+)\/audio$/, async (db, m, _q, _b, ctx) => {
  const name = recordingOf(db, Number(m[1]));
  if (!name) throw new LocalApiError(404, "This recording is on the device that made it.");
  await ctx.recordings?.remove(name);
  forget(db, name);
  return { deleted: true };
}, "offline");

/** All of this phone's recordings: how much room they take. */
async function room(ctx: Context) {
  const files = (await ctx.recordings?.list()) ?? [];
  return { count: files.length, bytes: files.reduce((sum, f) => sum + f.size, 0), limit: LIMIT };
}

route("GET", /^\/api\/shadow\/recordings$/, (_db, _m, _q, _b, ctx) => room(ctx));

route("DELETE", /^\/api\/shadow\/recordings$/, async (db, _m, _q, _b, ctx) => {
  for (const file of (await ctx.recordings?.list()) ?? []) {
    await ctx.recordings!.remove(file.name);
    forget(db, file.name);
  }
  return room(ctx);
});

// ------------------------------------------------------------------------------------------------ what to shadow

const like = (q: string) => `%${q.trim().replace(/[\\%_]/g, "\\$&")}%`;

route("GET", /^\/api\/shadow\/sources$/, (db, _m, query, _b, ctx) => {
  // the computer, when it's there, has the transcripts of everything; the phone those it fetched itself
  if (!ctx.alone && !ctx.unreachable) throw new NotHere();
  const lang = requireLanguage(db, query.get("lang"));
  const q = (query.get("q") ?? "").trim();
  return db.all(
    "SELECT ci.id, ci.type, ci.title, ci.creator, ci.source, ci.external_id, ci.duration_sec, ci.status, ci.progress, " +
      "json_extract(ci.metadata_json, '$.image') AS image, json_extract(ci.metadata_json, '$.saved_at') AS saved_at, cs.band, cs.coverage, " +
      "(SELECT COUNT(*) FROM transcripts t JOIN transcript_cues tc ON tc.transcript_id = t.id WHERE t.content_item_id = ci.id AND t.is_primary = 1) AS lines, " +
      "(SELECT COUNT(DISTINCT sc.id) FROM shadow_clips sc JOIN shadow_attempts sa ON sa.clip_id = sc.id WHERE sc.content_item_id = ci.id) AS shadowed, " +
      "(SELECT MAX(sa.created_at) FROM shadow_clips sc JOIN shadow_attempts sa ON sa.clip_id = sc.id WHERE sc.content_item_id = ci.id) AS last_shadowed, " +
      "CASE WHEN ci.status = 'in_progress' THEN 'in progress' WHEN json_extract(ci.metadata_json, '$.saved_at') IS NOT NULL THEN 'saved for later' " +
      "WHEN ci.status = 'finished' OR ci.last_opened_at IS NOT NULL THEN 'watched' ELSE 'suggested' END AS why " +
      "FROM content_items ci LEFT JOIN content_scores cs ON cs.content_item_id = ci.id WHERE ci.language_code = :lang " +
      "AND ci.type IN ('youtube', 'video', 'audio', 'podcast_episode') AND ci.status NOT IN ('dismissed', 'archived') " +
      "AND EXISTS (SELECT 1 FROM transcripts t JOIN transcript_cues tc ON tc.transcript_id = t.id WHERE t.content_item_id = ci.id AND t.is_primary = 1) " +
      (q ? "AND (ci.title LIKE :q ESCAPE '\\' OR ci.creator LIKE :q ESCAPE '\\') " : "") +
      "ORDER BY (last_shadowed IS NULL), last_shadowed DESC, CASE why WHEN 'in progress' THEN 0 WHEN 'saved for later' THEN 1 WHEN 'watched' THEN 2 ELSE 3 END, " +
      "COALESCE(ci.last_opened_at, json_extract(ci.metadata_json, '$.saved_at'), '') DESC, ABS(COALESCE(cs.coverage, 0.9) - 0.95), ci.id DESC LIMIT 40",
    q ? { lang, q: like(q) } : { lang },
  );
}, "offline");

/** Texts whose words are on this phone, to read aloud after the phone's voice: the ones you opened last first. */
route("GET", /^\/api\/shadow\/texts$/, (db, _m, query) => {
  const lang = requireLanguage(db, query.get("lang"));
  const q = (query.get("q") ?? "").trim();
  return db.all(
    "SELECT ci.id, ci.type, ci.title, ci.creator, " +
      "(SELECT COUNT(DISTINCT sc.id) FROM shadow_clips sc JOIN shadow_attempts sa ON sa.clip_id = sc.id WHERE sc.content_item_id = ci.id) AS shadowed " +
      "FROM content_items ci WHERE ci.language_code = :lang AND ci.type IN ('epub', 'pdf', 'article', 'text') AND ci.status NOT IN ('dismissed', 'archived') " +
      "AND EXISTS (SELECT 1 FROM content_chunks cc WHERE cc.content_item_id = ci.id) " +
      (q ? "AND (ci.title LIKE :q ESCAPE '\\' OR ci.creator LIKE :q ESCAPE '\\') " : "") +
      "ORDER BY COALESCE(ci.last_opened_at, '') DESC, ci.id DESC LIMIT 20",
    q ? { lang, q: like(q) } : { lang },
  );
});

const MAX_LINE = 220; // longer than anyone repeats in one breath
const MAX_LINES = 400;

/** A sentence too long to repeat, in parts: at its commas, else at a space. */
export function breath(sentence: string): string[] {
  const out: string[] = [];
  let rest = sentence.trim();
  while (rest.length > MAX_LINE) {
    const head = rest.slice(0, MAX_LINE);
    const cut = Math.max(...[",", ";", ":", "、", "，", "；", "،", "–", "—"].map((c) => head.lastIndexOf(c)));
    const at = cut > MAX_LINE / 4 ? cut + 1 : head.lastIndexOf(" ") > MAX_LINE / 4 ? head.lastIndexOf(" ") : MAX_LINE;
    out.push(rest.slice(0, at).trim());
    rest = rest.slice(at).trim();
  }
  if (rest) out.push(rest);
  return out;
}

/** A text as lines to repeat: its sentences. */
route("GET", /^\/api\/shadow\/texts\/(\d+)$/, (db, m) => {
  const id = Number(m[1]);
  const item = db.get("SELECT id, title, language_code AS language, type FROM content_items WHERE id = ?", [id]);
  if (!item || isWatched(String(item.type))) throw new LocalApiError(404, "That text isn't on this phone any more.");
  const lines: string[] = [];
  for (const { text } of db.all<{ text: string }>("SELECT text FROM content_chunks WHERE content_item_id = ? ORDER BY seq LIMIT 2000", [id])) {
    if (lines.length >= MAX_LINES) break;
    for (const sentence of splitSentences(text.replace(/\s+/g, " "), [])) {
      lines.push(...breath(sentence.text).filter((part) => /\p{L}/u.test(part)));
    }
  }
  if (!lines.length) throw new LocalApiError(404, "This text has no lines to repeat.");
  return { ...item, lines: lines.slice(0, MAX_LINES), more: lines.length > MAX_LINES };
});

/** The lines of one video, episode or text you've shadowed, with your best score on each. */
route("GET", /^\/api\/shadow\/items\/(\d+)$/, (db, m) =>
  db.all(
    "SELECT sc.cue_id, sc.id AS clip_id, COUNT(sa.id) AS attempts, MAX(sa.text_similarity) AS best, sc.start_ms, sc.text FROM shadow_clips sc " +
      "LEFT JOIN shadow_attempts sa ON sa.clip_id = sc.id WHERE sc.content_item_id = ? GROUP BY sc.id ORDER BY attempts, sc.id",
    [Number(m[1])],
  ), "offline");
