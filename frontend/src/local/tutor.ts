// The conversation tutor on the phone (backend/app/services/tutor.py, api/tutor.py and services/grammar.py), with this
// phone's own AI (local/ai.ts). Conversations are kept in the same tables as on the computer, so they sync.
//
// Session numbers: the computer numbers its conversations its own way, and a paired phone without a key of its own
// talks through the computer. So this phone's own rows go by negative numbers: which of the two is meant is never in doubt.
import { AI } from "../generated/ai.ts";
import type { Turn } from "./ai-providers.ts";
import { AiFailed, AiOff, fill, Gateway, languageName, phoneAi, type CallMeta } from "./ai.ts";
import type { LocalDb, Row } from "./db.ts";
import { getProfile } from "./engine.ts";
import { isWatched } from "./labels.ts";
import { LocalApiError, pyJson, pyRound, requireLanguage, route, type Context } from "./router.ts";
import { annotate } from "./words.ts";

const { min_coverage: MIN_COVERAGE, kickoff: KICKOFF } = AI.tutor;
const REGISTER = AI.tutor.register as Record<string, string>;
const MAX_WORDS = AI.tutor.max_words as Record<string, number>;
const SCENARIOS = AI.tutor.scenarios as Record<string, { id: string; title: string; setting: string; you: string; learner: string }[]>;
const MODES = ["conversation", "roleplay", "content_discussion", "correction_drill"];
const NOW = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";

const no = (message: string, status = 422) => new LocalApiError(status, message);

/** What the learner reads when the AI didn't answer: a hiccup isn't the same as not being set up. */
function said(error: unknown): never {
  if (error instanceof AiFailed) throw no(`The tutor didn't answer this time (${error.message}). Try again ${error.when}.`, 503);
  if (error instanceof AiOff) throw no(`The tutor needs an AI provider: ${error.message}`, 503);
  throw error;
}

// ------------------------------------------------------------------------------------------------ the prompt

interface Style { speech_rate?: number; max_sentence_words?: number; register_note?: string }
const DEFAULT_STYLE: Style = { speech_rate: 0.9 };

/** This week's coaching brief, when there is one. */
function instructions(db: LocalDb, lang: string): { id: number; md: string; style: Style } | null {
  const row = db.get("SELECT id, instructions_md, style_json FROM tutor_instructions WHERE language_code = ? AND is_active = 1", [lang]);
  if (!row) return null;
  let style: Style = {};
  try {
    style = JSON.parse(String(row.style_json || "{}")) as Style;
  } catch {
    // unreadable: the defaults
  }
  return { id: Number(row.id), md: String(row.instructions_md), style };
}

const speechRate = (style: Style | undefined) => Number(style?.speech_rate ?? DEFAULT_STYLE.speech_rate);

const focusWords = (db: LocalDb, lang: string, limit = 15) =>
  db
    .rows(
      "SELECT l.lemma FROM user_words w JOIN lexemes l ON l.id = w.lexeme_id WHERE l.language_code = ? " +
        "AND w.status = 'learning' ORDER BY COALESCE(w.status_changed_at, w.last_seen_at) DESC LIMIT ?",
      [lang, limit],
    )
    .map((r) => String(r[0]));

const weakGrammar = (db: LocalDb, lang: string, limit = 3) =>
  db
    .rows(
      "SELECT g.title FROM user_grammar u JOIN grammar_points g ON g.id = u.grammar_point_id WHERE g.language_code = ? " +
        "AND u.status IN ('weak', 'practicing') ORDER BY u.mastery, u.errors DESC LIMIT ?",
      [lang, limit],
    )
    .map((r) => String(r[0]));

function modeBlock(db: LocalDb, lang: string, mode: string, scenario: string | null, itemId: number | null, weak: string[]): string {
  if (mode === "roleplay") {
    const card = SCENARIOS[lang]?.find((s) => s.id === scenario);
    if (!card) throw no("unknown role-play scenario");
    return (
      `Role-play: ${card.setting}. You are ${card.you}; the learner is ${card.learner}. ` +
      "Stay in your role, keep the scene realistic, and open it with your first line."
    );
  }
  if (mode === "content_discussion") {
    const item = db.get("SELECT title, type FROM content_items WHERE id = ?", [itemId]);
    if (!item) throw no("pick something from your library to talk about");
    const words = db
      .rows(
        "SELECT l.lemma FROM content_lemmas cl JOIN lexemes l ON l.id = cl.lexeme_id WHERE cl.content_item_id = ? " +
          "AND l.freq_rank BETWEEN 800 AND 8000 ORDER BY cl.count DESC LIMIT 12",
        [itemId],
      )
      .map((r) => String(r[0]));
    return (
      `Talk with the learner about "${String(item.title)}", which they recently ${isWatched(String(item.type)) ? "watched" : "read"}. Useful words from it: ` +
      `${words.join(", ") || "none listed"}. Ask what they thought, one question at a time, and share your own short opinions too.`
    );
  }
  if (mode === "correction_drill") {
    return (
      `Practice session for: ${weak.length ? weak.join(", ") : "everyday sentence patterns at this level"}. Create small, natural situations where the learner needs this grammar. ` +
      "Recast mistakes, and after two or three exchanges on one point, move to a new situation."
    );
  }
  return "Free conversation. Greet the learner and ask one easy question about their day or their interests.";
}

interface Meta { language: string; level: string; max_words: number }

function levelOf(db: LocalDb, lang: string): string {
  const profile = getProfile(db, lang);
  return (lang === "ja" && profile?.level_alt) || profile?.level || "A2";
}

const metaOf = (db: LocalDb, lang: string): Meta => {
  const level = levelOf(db, lang);
  return { language: languageName(db, lang), level, max_words: MAX_WORDS[level] ?? 12 };
};

function systemPrompt(db: LocalDb, lang: string, mode: string, scenario: string | null, itemId: number | null) {
  const brief = instructions(db, lang);
  const meta = metaOf(db, lang);
  if (brief?.style.max_sentence_words) meta.max_words = Math.trunc(Number(brief.style.max_sentence_words)) || meta.max_words;
  const weak = weakGrammar(db, lang);
  const system = fill(AI.prompts.tutor_system.system, {
    ...meta,
    vocab_size: (pyRound((getProfile(db, lang)?.vocab_size || 1000) / 100) * 100).toLocaleString("en-US"),
    register: brief?.style.register_note || REGISTER[lang] || "Use a friendly, informal register.",
    focus_words: focusWords(db, lang).join(", ") || "none yet",
    weak_grammar: weak.join(", ") || "none recorded yet",
    brief: brief?.md.trim() || "No special notes yet.",
    mode: modeBlock(db, lang, mode, scenario, itemId, weak),
  });
  return { system, meta, brief };
}

// ------------------------------------------------------------------------------------------------ talking

/** Plain speakable text: the markdown the model may add anyway is taken out. */
export const clean = (reply: string) => reply.replace(/[*_`#]+/g, "").replace(/\n{2,}/g, "\n").trim();

const coverageOf = (db: LocalDb, lang: string, body: string) => (body ? annotate(db, lang, body).summary.known_share : null);

/** Ask the tutor, then simplify once if too many words are probably unknown (the vocabulary governor). */
async function governed(ai: Gateway, db: LocalDb, lang: string, system: string, history: Turn[], message: string, meta: Meta, onPiece?: (piece: string) => void) {
  const first = await ai.chat("tutor.chat", system, history, message, onPiece);
  let text = clean(first.text);
  let coverage = coverageOf(db, lang, text);
  let simplified = false;
  if (coverage !== null && coverage < MIN_COVERAGE) {
    const variables = { ...meta, message: text };
    // (a reply that's a little hard is better than none: when simplifying fails, it stays as it is)
    const simpler = await ai
      .chat("tutor.chat", fill(AI.prompts.tutor_rewrite.system, variables), [], fill(AI.prompts.tutor_rewrite.user, variables))
      .then((r) => clean(r.text), () => "");
    const share = coverageOf(db, lang, simpler);
    if (share !== null && share > coverage) [text, coverage, simplified] = [simpler, share, true];
  }
  if (!text) throw no("The tutor's answer came back empty. Try again in a moment.", 503);
  return { text, coverage, simplified, call: first.meta };
}

function addMessage(db: LocalDb, session: number, role: "user" | "assistant", text: string, extra: { mode?: string; coverage?: number | null; call?: CallMeta } = {}): number {
  return db.run(
    "INSERT INTO tutor_messages (session_id, seq, role, input_mode, text, coverage, latency_ms, tokens_in, tokens_out) " +
      "VALUES (:s, (SELECT COALESCE(MAX(seq), 0) + 1 FROM tutor_messages WHERE session_id = :s), :role, :mode, :text, :coverage, :ms, :tin, :tout)",
    {
      s: session, role, mode: extra.mode ?? null, text, coverage: extra.coverage ?? null,
      ms: extra.call?.latencyMs ?? null, tin: extra.call?.tokensIn ?? null, tout: extra.call?.tokensOut ?? null,
    },
  ).lastId;
}

function messages(db: LocalDb, lang: string, session: number) {
  return db
    .all("SELECT id, seq, role, input_mode, text, coverage, corrections_json, created_at FROM tutor_messages WHERE session_id = ? ORDER BY seq", [session])
    .map(({ corrections_json, ...m }) => ({
      ...m, id: Number(m.id), role: String(m.role),
      corrections: corrections_json ? (JSON.parse(String(corrections_json)) as unknown) : null,
      ...(m.role === "assistant" ? { tokens: annotate(db, lang, String(m.text)).tokens } : {}),
    }));
}

/** A conversation still on the phone after waiting for the provider (it could have been deleted, or a backup restored). */
function sessionRow(db: LocalDb, id: number): Row {
  const row = db.get(
    "SELECT id, language_code, mode, scenario, content_item_id, llm_model, summary_md, postprocessed, started_at, ended_at, system_prompt FROM tutor_sessions WHERE id = ?",
    [id],
  );
  if (!row) throw no("no such session", 404);
  return row;
}

type Review = { state: "running" } | { state: "failed"; error: string };
const reviews = new WeakMap<LocalDb, Map<number, Review>>();
const reviewsOf = (db: LocalDb) => {
  let map = reviews.get(db);
  if (!map) reviews.set(db, (map = new Map()));
  return map;
};

function sessionView(db: LocalDb, id: number) {
  const { system_prompt: _prompt, ...row } = sessionRow(db, id);
  const said = messages(db, String(row.language_code), id);
  const review = reviewsOf(db).get(id);
  return {
    ...row, id: -id, messages: said,
    // where the feedback is: being written, failed, or never asked for (the app was closed meanwhile)
    review: row.postprocessed || !row.ended_at || !said.some((m) => m.role === "user") ? null : review?.state ?? "missing",
    review_error: review?.state === "failed" ? review.error : null,
  };
}

const still = (ctx: Context) => {
  if (ctx.live?.() === false) throw no("Your data on this phone was replaced meanwhile. Start a new conversation.", 409);
};

route("GET", /^\/api\/tutor\/options$/, async (db, _m, query, _b, ctx) => {
  const lang = requireLanguage(db, query.get("lang"));
  const ai = await phoneAi(db, ctx);
  return {
    status: ai.status("tutor.chat"), scenarios: SCENARIOS[lang] ?? [], weak_grammar: weakGrammar(db, lang), focus_words: focusWords(db, lang),
    speech_rate: speechRate(instructions(db, lang)?.style),
  };
}, "offline");

route("GET", /^\/api\/tutor\/recent-items$/, (db, _m, query) => {
  const lang = requireLanguage(db, query.get("lang"));
  return db
    .all(
      "SELECT ci.id, ci.title, ci.type, ci.creator, MAX(COALESCE((SELECT MAX(s.started_at) FROM activity_sessions s " +
        "WHERE s.content_item_id = ci.id), ''), COALESCE(ci.last_opened_at, '')) AS last_at " +
        "FROM content_items ci WHERE ci.language_code = ? AND ci.type IN ('youtube','video','audio','podcast_episode','epub','pdf','article','text') " +
        "AND (ci.last_opened_at IS NOT NULL OR EXISTS (SELECT 1 FROM activity_sessions s WHERE s.content_item_id = ci.id)) " +
        "ORDER BY last_at DESC, ci.id DESC LIMIT 10",
      [lang],
    )
    .map((r) => ({ ...r, last_at: r.last_at || null, kind: isWatched(String(r.type)) ? "video" : "reading" }));
}, "offline");

route("GET", /^\/api\/tutor\/sessions$/, async (db, _m, query, _b, ctx) => {
  await phoneAi(db, ctx); // (without an AI here, the computer's list: its conversations go on there)
  return db.all(
    "SELECT -s.id AS id, s.mode, s.scenario, s.started_at, s.ended_at, s.postprocessed, s.summary_md, " +
      "(SELECT COUNT(*) FROM tutor_messages m WHERE m.session_id = s.id AND m.role = 'user') AS turns, " +
      "ci.title FROM tutor_sessions s LEFT JOIN content_items ci ON ci.id = s.content_item_id " +
      "WHERE s.language_code = ? ORDER BY s.started_at DESC LIMIT 20",
    [query.get("lang")],
  );
}, "offline");

route("POST", /^\/api\/tutor\/sessions$/, async (db, _m, _q, body, ctx) => {
  const lang = requireLanguage(db, String(body?.lang ?? ""));
  const mode = String(body?.mode ?? "");
  if (!MODES.includes(mode)) throw no(`unknown mode '${mode}'`);
  const scenario = typeof body?.scenario === "string" ? body.scenario : null;
  const itemId = typeof body?.content_item_id === "number" ? body.content_item_id : null;
  const ai = await phoneAi(db, ctx);
  const { system, meta, brief } = systemPrompt(db, lang, mode, scenario, itemId);
  const opening = await governed(ai, db, lang, system, [], KICKOFF, meta).catch(said);
  still(ctx);
  return db.tx(() => {
    const id = db.run(
      "INSERT INTO tutor_sessions (language_code, mode, scenario, content_item_id, instructions_id, system_prompt, llm_model, tts_voice) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, 'device')",
      [lang, mode, scenario, itemId, brief?.id ?? null, system, `${opening.call.provider}/${opening.call.model}`],
    ).lastId;
    addMessage(db, id, "assistant", opening.text, { coverage: opening.coverage, call: opening.call });
    return { ...sessionView(db, id), speech_rate: speechRate(brief?.style) };
  });
}, "offline");

route("GET", /^\/api\/tutor\/sessions\/-(\d+)$/, (db, m) => sessionView(db, Number(m[1])));

/** What you say, and the tutor's reply. `on_delta` (a function: this request never leaves the phone) hears it as it's written. */
route("POST", /^\/api\/tutor\/sessions\/-(\d+)\/messages$/, async (db, m, _q, body, ctx) => {
  const id = Number(m[1]);
  const text = String(body?.text ?? "").trim();
  if (!text) throw no("Say or write something first.");
  if (text.length > 2000) throw no("That's too long for one message: send it in parts.");
  const row = sessionRow(db, id);
  if (row.ended_at) throw no("this conversation has ended; start a new one");
  const lang = String(row.language_code);
  const history: Turn[] = [
    ["user", KICKOFF],
    ...db.rows("SELECT role, text FROM tutor_messages WHERE session_id = ? AND role != 'system' ORDER BY seq", [id]).map(([role, t]) => [role, t] as Turn),
  ];
  const ai = await Gateway.open(db, ctx);
  const onPiece = typeof body?.on_delta === "function" ? (body.on_delta as (piece: string) => void) : undefined;
  const reply = await governed(ai, db, lang, String(row.system_prompt), history, text, metaOf(db, lang), onPiece).catch(said);
  still(ctx);
  return db.tx(() => {
    if (sessionRow(db, id).ended_at) throw no("this conversation has ended; start a new one");
    const userId = addMessage(db, id, "user", text, { mode: body?.input_mode === "voice" ? "voice" : "text" });
    const assistantId = addMessage(db, id, "assistant", reply.text, { coverage: reply.coverage, call: reply.call });
    const all = messages(db, lang, id);
    return { user: all.find((x) => x.id === userId), assistant: all.find((x) => x.id === assistantId), simplified: reply.simplified };
  });
});

// ------------------------------------------------------------------------------------------------ after the conversation

interface Correction { turn: number; original: string; corrected: string; explanation: string; grammar: string }
interface ReviewAnswer { summary: string; strengths: string[]; corrections: Correction[]; words_used: string[] }

const slug = (name: string) =>
  [...name.toLowerCase().replace(/[^\p{L}\p{N}_]+/gu, "_").replace(/^_+|_+$/g, "")].slice(0, 60).join("");

function recordError(db: LocalDb, lang: string, messageId: number | null, fix: Correction): void {
  const name = fix.grammar.trim();
  const key = `${lang}.${slug(name)}`;
  const point =
    db.value<number>("SELECT id FROM grammar_points WHERE key = ?", [key]) ??
    db.run("INSERT INTO grammar_points (language_code, key, title, origin) VALUES (?, ?, ?, 'llm')", [lang, key, name.slice(0, 120)]).lastId;
  db.run(
    `INSERT INTO user_grammar (grammar_point_id, status, mastery, errors, last_error_at) VALUES (?, 'practicing', 0.4, 1, ${NOW}) ` +
      "ON CONFLICT(grammar_point_id) DO UPDATE SET errors = errors + 1, mastery = MAX(0.05, mastery * 0.8), " +
      "status = CASE WHEN errors + 1 >= 2 THEN 'weak' ELSE 'practicing' END, last_error_at = excluded.last_error_at, updated_at = excluded.last_error_at",
    [point],
  );
  db.run(
    "INSERT INTO grammar_evidence (grammar_point_id, outcome, source, tutor_message_id, original_text, corrected_text, note) VALUES (?, 'error', 'tutor', ?, ?, ?, ?)",
    [point, messageId, fix.original, fix.corrected, fix.explanation],
  );
}

/** Corrections, grammar to work on and a summary, asked for once when the conversation is over. */
export async function review(db: LocalDb, ctx: Context, id: number): Promise<void> {
  const row = sessionRow(db, id);
  if (row.postprocessed) return;
  const lang = String(row.language_code);
  const userIds: number[] = [];
  const lines: string[] = [];
  for (const [messageId, role, text] of db.rows("SELECT id, role, text FROM tutor_messages WHERE session_id = ? ORDER BY seq", [id])) {
    if (role === "user") lines.push(`L${userIds.push(Number(messageId))}: ${String(text)}`);
    else if (role === "assistant") lines.push(`T: ${String(text)}`);
  }
  if (!userIds.length) return;
  const ai = await Gateway.open(db, ctx);
  const { result } = await ai.structured<ReviewAnswer>("tutor.postprocess", "tutor_review", "tutor_review", {
    language: languageName(db, lang), level: getProfile(db, lang)?.level || "A2", transcript: lines.join("\n"),
  }, false);
  still(ctx);
  db.tx(() => {
    if (sessionRow(db, id).postprocessed) return; // (another device's review synced in meanwhile)
    const byMessage = new Map<number, Correction[]>();
    for (const fix of result.corrections) {
      if (fix.original.trim() === fix.corrected.trim()) continue;
      const messageId = userIds[fix.turn - 1] ?? null;
      if (messageId) byMessage.set(messageId, [...(byMessage.get(messageId) ?? []), fix]);
      if (fix.grammar.trim()) recordError(db, lang, messageId, fix);
    }
    for (const [messageId, fixes] of byMessage) db.run("UPDATE tutor_messages SET corrections_json = ? WHERE id = ?", [pyJson(fixes, false), messageId]);
    for (const lemma of result.words_used.slice(0, 30)) {
      const lexeme = db.value<number>(
        "SELECT l.id FROM lexemes l JOIN user_words w ON w.lexeme_id = l.id WHERE l.language_code = ? AND l.lemma = ?", [lang, lemma.trim()],
      );
      if (lexeme) db.run("INSERT INTO word_events (lexeme_id, event) VALUES (?, 'tutor_used_ok')", [lexeme]);
    }
    const strengths = result.strengths.map((s) => s.trim()).filter(Boolean);
    const summary = result.summary.trim() + (strengths.length ? `\n\nWhat went well: ${strengths.join("; ")}` : "");
    db.run("UPDATE tutor_sessions SET summary_md = ?, postprocessed = 1 WHERE id = ?", [summary, id]);
  });
}

function startReview(db: LocalDb, ctx: Context, id: number): void {
  const map = reviewsOf(db);
  if (map.get(id)?.state === "running") return;
  map.set(id, { state: "running" });
  void review(db, ctx, id).then(
    () => map.delete(id),
    (error: unknown) => {
      const off = error instanceof AiOff && !(error instanceof AiFailed);
      map.set(id, { state: "failed", error: off ? `This needs an AI provider: ${error.message}` : error instanceof AiFailed || error instanceof LocalApiError ? error.message : "Something went wrong on the phone." });
    },
  );
}

const learnerTurns = (db: LocalDb, id: number) => Number(db.value("SELECT COUNT(*) FROM tutor_messages WHERE session_id = ? AND role = 'user'", [id]));

route("POST", /^\/api\/tutor\/sessions\/-(\d+)\/end$/, (db, m, _q, _b, ctx) => {
  const id = Number(m[1]);
  sessionRow(db, id);
  db.run(`UPDATE tutor_sessions SET ended_at = ${NOW} WHERE id = ? AND ended_at IS NULL`, [id]);
  const said = learnerTurns(db, id) > 0;
  if (said) startReview(db, ctx, id);
  return { ended: true, review_job: said ? -id : null };
});

/** The feedback again: it failed, or the app was closed before it came. */
route("POST", /^\/api\/tutor\/sessions\/-(\d+)\/review$/, (db, m, _q, _b, ctx) => {
  const id = Number(m[1]);
  const row = sessionRow(db, id);
  if (!row.ended_at) throw no("End the conversation first.");
  if (!row.postprocessed && learnerTurns(db, id) > 0) startReview(db, ctx, id);
  return sessionView(db, id);
});

// ------------------------------------------------------------------------------------------------ grammar to work on

function grammarOverview(db: LocalDb, lang: string) {
  return db.all(
    "SELECT g.key, g.title, g.level, u.status, u.errors, u.successes, u.mastery, u.last_error_at, " +
      "(SELECT e.original_text || ' → ' || e.corrected_text FROM grammar_evidence e WHERE e.grammar_point_id = g.id " +
      "ORDER BY e.created_at DESC LIMIT 1) AS example FROM grammar_points g JOIN user_grammar u ON u.grammar_point_id = g.id " +
      "WHERE g.language_code = ? ORDER BY u.mastery, u.errors DESC",
    [lang],
  );
}

function matches(title: string, tags: string[]): boolean {
  const low = title.toLowerCase();
  const words = new Set(low.replace(/[-/]/g, " ").split(/\s+/));
  return tags.some((tag) => {
    const t = tag.toLowerCase();
    return (t.includes(" ") && low.includes(t)) || words.has(t);
  });
}

route("GET", /^\/api\/tutor\/grammar$/, (db, _m, query) => grammarOverview(db, String(query.get("lang"))), "offline");

route("GET", /^\/api\/tutor\/reference\/([^/]+)\/weak-spots$/, (db, m) => {
  const lang = requireLanguage(db, decodeURIComponent(m[1]));
  const sections = (AI.grammar_tags as Record<string, { id: string; tags: string[] }[]>)[lang];
  if (!sections) throw no(`no grammar reference for '${lang}' yet`, 404);
  return {
    language: lang,
    weak_spots: grammarOverview(db, lang)
      .filter((point) => point.status !== "mastered" && Number(point.mastery ?? 0) < 0.85)
      .slice(0, 8)
      .map((point) => ({ ...point, sections: sections.filter((s) => matches(String(point.title), s.tags)).map((s) => s.id).slice(0, 3) })),
  };
}, "offline");
