// The phone adds content itself (docs/SYNC.md, phase 5): a pasted text, an article from a link, the episodes of the
// podcasts you follow; and it shows any text it holds as clickable, coloured pages. Ports of the computer's handlers
// (backend/app/api/content.py, nlp.py, podcasts.py; services/reading.py, content.py, podcasts.py), with the phone's own
// word splitter (words.ts).
//
// The phone does these itself whether or not a computer is paired or in reach (docs/PEERS.md); until a paired phone's
// first sync is in, the computer does.
import type { LocalDb } from "./db.ts";
import { cleanTitle, type Doc, DocumentError, extractArticle, fetchText, parsePodcast, parseText, type Podcast } from "./documents.ts";
import { scoreItems } from "./engine.ts";
import { ensureLexeme } from "./changelog.ts";
import { getItem } from "./api.ts";
import { formsOf } from "./forms.ts";
import { bestRank, pack, reapplyScores, type Suggestions } from "./packs.ts";
import { estimateShow, exploreShows, measureEpisodes, publisherLines, rememberTranscripts, shownLevel } from "./podcast-extras.ts";
import { inOrder } from "./podcast-transcripts.ts";
import { dayOrdinal, searchPodcasts } from "./podcasts.ts";
import { int, LocalApiError, NotHere, nowOf, pyJson, pyRound, requireLanguage, route, type Context } from "./router.ts";
import { onDisk, type Chunk } from "./textstore.ts";
import { analyze, annotate, annotateSegments, readWord } from "./words.ts";
import { chooseTrack, fetchCues, fetchVideo, parseVideoId, YouTubeError, type Cue, type Track, type Video } from "./youtube.ts";

export const PHONE_ANALYZER = "phone-2"; // 1 counted every form as a word of its own
const PAGE_CHARS = 2400;
const IMAGE_MARK = "@img:";

// ------------------------------------------------------------------------------------------------ analysing a text

/** Count the item's words (the phone's own analysis, kept on the phone) and score it for your level. `text`: its lines,
 * for a video measured without keeping its subtitles (they're fetched again when you open it). */
export function analyseItem(db: LocalDb, itemId: number, text?: string[]): void {
  const item = getItem(db, itemId);
  const lang = String(item.language);
  const segments = text ?? db.rows("SELECT text FROM content_chunks WHERE content_item_id = ? ORDER BY seq", [itemId]).map((r) => String(r[0]));
  if (!segments.some((s) => s.trim())) return;
  const counts = new Map<string, WordCount>();
  const words = countWords(db, lang, segments.join("\n"), counts);
  keepAnalysis(db, itemId, { language: lang, type: item.type }, [...counts.values()], words, segments.length);
}

/** Add a text's words to `counts`; how many running words it has. */
function countWords(db: LocalDb, lang: string, text: string, counts: Map<string, WordCount>): number {
  const { tokens } = analyze(lang, text);
  for (const token of tokens) {
    if (!token.learnable) continue;
    const key = `${token.lemma}|${token.reading}`;
    const known = counts.get(key);
    if (known) known.count += 1;
    else counts.set(key, { lemma: token.lemma, reading: token.reading, pos: token.pos, count: 1, rank: bestRank(db, lang, token.lemma, token.forms) });
  }
  return tokens.filter((t) => t.is_word).length;
}

const rest = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const TURN_MS = 12; // work this long at a time, then let the screen draw
const STEP_CHARS = 4000;

/** The same for a long text (a book, a manga volume), a little at a time so the app stays usable meanwhile. False when
 * it was stopped because the copy isn't the one in use any more. */
export async function analyseInSteps(
  db: LocalDb, itemId: number, segments: string[], live: () => boolean = () => true, progress: (done: number) => void = () => undefined,
): Promise<boolean> {
  const item = getItem(db, itemId);
  const lang = String(item.language);
  const counts = new Map<string, WordCount>();
  let words = 0;
  let since = Date.now();
  const turn = async (done: number) => {
    if (Date.now() - since < TURN_MS) return true;
    progress(done);
    await rest();
    since = Date.now();
    return live();
  };
  for (let i = 0; i < segments.length; ) {
    const from = i;
    for (let chars = 0; i < segments.length && (i === from || chars + segments[i].length <= STEP_CHARS); i++) chars += segments[i].length;
    words += countWords(db, lang, segments.slice(from, i).join("\n"), counts);
    if (!(await turn((0.9 * i) / segments.length))) return false;
  }
  if (!words) return true;
  let n = 0;
  for (const count of counts.values()) {
    count.lexeme = ensureLexeme(db, lang, count.lemma, count.reading, count.pos, count.rank);
    if (!(await turn(0.9 + (0.1 * ++n) / counts.size))) return false;
  }
  if (db.value("SELECT 1 FROM content_items WHERE id = ?", [itemId]) === null) return false;
  keepAnalysis(db, itemId, { language: lang, type: item.type }, [...counts.values()], words, segments.length);
  return true;
}

interface WordCount { lemma: string; reading: string; pos: string; count: number; rank: number | null; lexeme?: number }

function keepAnalysis(db: LocalDb, itemId: number, item: { language: unknown; type: unknown }, counts: WordCount[], words: number, segments: number): void {
  const lang = String(item.language);
  const ranks = [...counts].flatMap((c) => Array<number>(c.count).fill(c.rank ?? 100_000)).sort((a, b) => a - b);
  const pct = (q: number) => (ranks.length ? ranks[Math.min(ranks.length - 1, Math.floor(q * ranks.length))] : null);
  db.tx(() => {
    db.run("DELETE FROM content_lemmas WHERE content_item_id = ?", [itemId]);
    db.insertMany(
      "INSERT INTO content_lemmas (content_item_id, lexeme_id, count) VALUES (?, ?, ?)",
      counts.map((c) => [itemId, c.lexeme ?? ensureLexeme(db, lang, c.lemma, c.reading, c.pos, c.rank), c.count]),
    );
    db.run(
      "INSERT INTO content_analysis (content_item_id, text_source, analyzer_version, token_count, unique_lemmas, sample_ratio, " +
        "avg_sentence_len, rank_p50, rank_p90, rank_p95) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?) ON CONFLICT(content_item_id) DO UPDATE SET " +
        "text_source = excluded.text_source, analyzer_version = excluded.analyzer_version, token_count = excluded.token_count, " +
        "unique_lemmas = excluded.unique_lemmas, sample_ratio = 1, avg_sentence_len = excluded.avg_sentence_len, " +
        "rank_p50 = excluded.rank_p50, rank_p90 = excluded.rank_p90, rank_p95 = excluded.rank_p95, " +
        "analyzed_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')",
      [itemId, item.type, PHONE_ANALYZER, ranks.length, counts.length, pyRound(words / Math.max(1, segments), 1), pct(0.5), pct(0.9), pct(0.95)],
    );
    // the word count travels to the computer; the analysis itself stays here (the computer makes its own)
    db.run("UPDATE content_items SET word_count = ? WHERE id = ?", [words, itemId]);
    scoreItems(db, lang, [itemId]);
  });
}

/** What earlier versions of the app counted on this phone, form by form, counted again word by word ("ging" and "geht"
 * are gehen). A little at a time, so the app stays usable; `live` says whether the copy is still the one in use. */
export async function recount(db: LocalDb, lang: string, live: () => boolean = () => true): Promise<number> {
  const forms = formsOf(lang);
  if (!forms) return 0;
  const old = db.rows(
    "SELECT ca.content_item_id, ca.avg_sentence_len FROM content_analysis ca JOIN content_items ci ON ci.id = ca.content_item_id " +
      "WHERE ci.language_code = ? AND ca.analyzer_version LIKE 'phone-%' AND ca.analyzer_version <> ?",
    [lang, PHONE_ANALYZER],
  ).map((r) => ({ id: Number(r[0]), sentence: Number(r[1]) || 1 }));
  if (!old.length) return 0;
  applyRanks(db, lang); // (words the list writes another way had no rank)
  // where the computer has measured the same item, its level stands
  const measured = new Set((pack<Suggestions>(db, "suggestions", lang)?.scores ?? []).map((row) => String(row[0])));
  const again: number[] = [];
  for (const [n, { id, sentence }] of old.entries()) {
    if (n % 5 === 4) await new Promise((resolve) => setTimeout(resolve, 0));
    if (!live()) return n;
    const item = db.get<{ type: string; gid: string; words: number }>("SELECT type, gid, COALESCE(word_count, 0) AS words FROM content_items WHERE id = ?", [id]);
    if (!item) continue;
    const book = await onDisk.book(db, id);
    if (book) {
      if (!(await analyseInSteps(db, id, book.map((c) => c.text), live))) return n;
    } else if (db.value("SELECT 1 FROM content_chunks WHERE content_item_id = ? LIMIT 1", [id]) !== null) analyseItem(db, id);
    else if (!forms.pieces) {
      // its text wasn't kept (a video's subtitles): the forms counted then are read again
      const counts = new Map<string, WordCount>();
      for (const [lemma, count] of db.rows("SELECT l.lemma, cl.count FROM content_lemmas cl JOIN lexemes l ON l.id = cl.lexeme_id WHERE cl.content_item_id = ?", [id])) {
        const word = readWord(lang, String(lemma));
        if (!word.learnable) continue;
        const known = counts.get(word.lemma);
        if (known) known.count += Number(count);
        else counts.set(word.lemma, { lemma: word.lemma, reading: "", pos: word.pos, count: Number(count), rank: bestRank(db, lang, word.lemma, [String(lemma)]) });
      }
      if (counts.size) keepAnalysis(db, id, { language: lang, type: item.type }, [...counts.values()], item.words, Math.max(1, pyRound(item.words / sentence)));
    }
    db.run("UPDATE content_analysis SET analyzer_version = ? WHERE content_item_id = ?", [PHONE_ANALYZER, id]);
    if (!measured.has(item.gid)) again.push(id);
  }
  if (measured.size) reapplyScores(db, lang);
  scoreItems(db, lang, again); // once more, now that every text's words are counted alike
  return old.length;
}

/** The frequency list arrived: words met before it get their rank, and what couldn't be measured without it is scored. */
export function applyRanks(db: LocalDb, lang: string): void {
  db.tx(() => {
    for (const [id, lemma] of db.rows("SELECT id, lemma FROM lexemes WHERE language_code = ? AND freq_rank IS NULL", [lang])) {
      const rank = bestRank(db, lang, String(lemma), []);
      if (rank !== null) db.run("UPDATE lexemes SET freq_rank = ? WHERE id = ?", [rank, id]);
    }
    const unscored = db.rows(
      "SELECT ca.content_item_id FROM content_analysis ca JOIN content_items ci ON ci.id = ca.content_item_id " +
        "WHERE ci.language_code = ? AND ca.analyzer_version = ? AND NOT EXISTS (SELECT 1 FROM content_scores cs WHERE cs.content_item_id = ci.id)",
      [lang, PHONE_ANALYZER],
    );
    if (unscored.length) scoreItems(db, lang, unscored.map((r) => Number(r[0])));
  });
}

/** Something the phone found by itself (discover.ts, web-search.ts), not you: a candidate, as the computer's finds are. */
export interface Found {
  creator?: string | null;
  meta: Record<string, unknown>;
}

export const mergeMeta = (db: LocalDb, itemId: number, meta: Record<string, unknown>) =>
  db.run("UPDATE content_items SET metadata_json = json_patch(metadata_json, ?) WHERE id = ?", [pyJson(meta, false), itemId]);

/** Store a document as a library item and its paragraphs (services/reading.py import_document). */
export function importDocument(
  db: LocalDb, lang: string, doc: Doc, type: string, source: string, sourceUrl: string | null = null, found: Found | null = null,
): number {
  if (sourceUrl) {
    const existing = db.value<number>("SELECT id FROM content_items WHERE source = ? AND external_id = ?", [source, sourceUrl]);
    if (existing !== null) return existing;
  }
  const id = db.tx(() => {
    const itemId = db.run(
      "INSERT INTO content_items (language_code, type, title, creator, origin, status, source, source_url, external_id, page_count) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)",
      [lang, type, doc.title.slice(0, 300), (/^https?:\/\//.test(doc.author ?? "") ? null : doc.author) ?? found?.creator ?? null, found ? "scraper" : "user_added", found ? "candidate" : "library",
        source, sourceUrl, sourceUrl],
    ).lastId;
    doc.paragraphs.forEach((paragraph, i) => {
      db.run("INSERT INTO content_chunks (content_item_id, seq, locator, text) VALUES (?, ?, ?, ?)", [itemId, i, `s0:p${i}`, paragraph]);
    });
    const meta = Object.fromEntries(([["image", doc.image], ["site", doc.site]] as const).filter(([, v]) => v));
    Object.assign(meta, found?.meta);
    if (Object.keys(meta).length) mergeMeta(db, itemId, meta);
    return itemId;
  });
  analyseItem(db, id);
  return id;
}

/** The phone answers for itself; before a first sync has finished, only for what it analysed itself. */
function mine(db: LocalDb, itemId: number, ctx: Context): void {
  if (ctx.alone || ctx.offline) return;
  const phone = db.value("SELECT 1 FROM content_analysis WHERE content_item_id = ? AND analyzer_version = ?", [itemId, PHONE_ANALYZER]);
  if (phone === null) throw new NotHere();
}

// ------------------------------------------------------------------------------------------------ adding texts

route("POST", /^\/api\/content\/text$/, (db, _m, _q, body) => {
  const lang = requireLanguage(db, String(body?.lang ?? ""));
  const title = String(body?.title ?? "").trim();
  const text = String(body?.text ?? "");
  if (!title || title.length > 200) throw new LocalApiError(422, "a title of 1 to 200 characters");
  if (!text || text.length > 200_000) throw new LocalApiError(422, "a text of up to 200,000 characters");
  let doc: Doc;
  try {
    doc = parseText(title, text);
  } catch (error) {
    throw new LocalApiError(422, (error as Error).message);
  }
  const id = importDocument(db, lang, doc, "text", "paste");
  return { ...getItem(db, id), analysing_in_background: false };
}, "offline");

route("POST", /^\/api\/content\/article$/, async (db, _m, _q, body) => {
  const lang = requireLanguage(db, String(body?.lang ?? ""));
  const url = String(body?.url ?? "");
  if (!/^https?:\/\//.test(url) || url.length > 1000) throw new LocalApiError(422, "an address starting with https://");
  let doc: Doc;
  try {
    doc = extractArticle(await fetchText(url), url);
  } catch (error) {
    throw new LocalApiError(422, error instanceof DocumentError ? error.message : "could not read that page");
  }
  const id = importDocument(db, lang, doc, "article", "web", url);
  return { ...getItem(db, id), analysing_in_background: false };
}, "offline");

route("POST", /^\/api\/nlp\/tokenize$/, (db, _m, _q, body) => {
  const lang = requireLanguage(db, String(body?.lang ?? ""));
  const text = String(body?.text ?? "");
  if (!text || text.length > 20_000) throw new LocalApiError(422, "a text of 1 to 20,000 characters");
  return annotate(db, lang, text);
}, "offline");

// ------------------------------------------------------------------------------------------------ reading

export const chunksOf = (db: LocalDb, itemId: number) =>
  db.all<Chunk & Record<string, never>>("SELECT seq, locator, text FROM content_chunks WHERE content_item_id = ? ORDER BY seq", [itemId]);

/** Page boundaries: a new page at each section start or every ~2,400 characters (services/reading.py). */
export function pages(chunks: Chunk[]) {
  const out: { n: number; start: number; end: number; chars: number; title: string | null }[] = [];
  let current: (typeof out)[number] | null = null;
  let section: string | null = null;
  for (const { seq, locator, text } of chunks) {
    const thisSection = locator.split(":", 1)[0];
    const title = locator.includes("|") ? locator.slice(locator.indexOf("|") + 1) : null;
    const newSection = thisSection !== section;
    if (current === null || newSection || current.chars + text.length > PAGE_CHARS) {
      current = { n: out.length + 1, start: seq, end: seq, chars: 0, title: newSection ? title : null };
      out.push(current);
    }
    current.end = seq;
    current.chars += text.length;
    section = thisSection;
  }
  return out;
}

const holdsText = (db: LocalDb, itemId: number) => db.value("SELECT 1 FROM content_chunks WHERE content_item_id = ? LIMIT 1", [itemId]) !== null;

const fetching = new Map<number, Promise<void>>(); // the page and the list of pages are asked for at once: one download

/** The item's text is on the phone. A suggested article's isn't at first: with no computer to ask, the phone reads it
 * from the site itself, as you open it. (It isn't analysed here: the computer's own analysis stands.) */
async function needText(db: LocalDb, itemId: number, ctx: Context): Promise<void> {
  if (holdsText(db, itemId)) return;
  const row = db.rows("SELECT type, origin, source_url FROM content_items WHERE id = ?", [itemId])[0];
  const url = String(row?.[2] ?? "");
  // the text of an article you added yourself comes with sync
  if (!row || row[0] !== "article" || row[1] === "user_added" || !/^https?:\/\//.test(url)) throw new NotHere();
  if ((!ctx.alone && !ctx.offline) || (await ctx.saved?.(itemId))) throw new NotHere();
  let job = fetching.get(itemId);
  if (!job) {
    job = (async () => {
      const doc = extractArticle(await fetchText(url), url);
      if (holdsText(db, itemId)) return;
      db.tx(() =>
        doc.paragraphs.forEach((paragraph, i) =>
          db.run("INSERT INTO content_chunks (content_item_id, seq, locator, text) VALUES (?, ?, ?, ?)", [itemId, i, `s0:p${i}`, paragraph]),
        ),
      );
    })().finally(() => fetching.delete(itemId));
    fetching.set(itemId, job);
  }
  try {
    await job;
  } catch (error) {
    throw new LocalApiError(422, error instanceof DocumentError ? error.message : "could not read that page");
  }
}

route("GET", /^\/api\/content\/(\d+)\/pages$/, async (db, m, _q, _b, ctx) => {
  const id = Number(m[1]);
  const book = await onDisk.book(db, id, ctx);
  if (!book) await needText(db, id, ctx);
  mine(db, id, ctx);
  const all = pages(book ?? chunksOf(db, id));
  return { total: all.length, pages: all.map((p) => ({ n: p.n, title: p.title })) };
});

route("GET", /^\/api\/content\/(\d+)\/page\/(\d+)$/, async (db, m, q, _b, ctx) => {
  const id = Number(m[1]);
  const book = await onDisk.book(db, id, ctx);
  if (!book) await needText(db, id, ctx);
  mine(db, id, ctx);
  const item = getItem(db, id);
  const chunks = book ?? chunksOf(db, id);
  const all = pages(chunks);
  const number = Math.max(1, Math.min(Number(m[2]), all.length));
  const bounds = all[number - 1];
  const paragraphs: Record<string, unknown>[] = chunks
    .filter((c) => c.seq >= bounds.start && c.seq <= bounds.end)
    .map(({ seq, locator, text }) => ({ seq, locator, text }));
  const { tokens, summary } = annotateSegments(db, String(item.language), paragraphs.map((p) => String(p.text)));
  paragraphs.forEach((paragraph, i) => {
    paragraph.tokens = tokens[i];
    const locator = String(paragraph.locator);
    if (locator.includes(IMAGE_MARK)) paragraph.image = locator.split(IMAGE_MARK)[1].replace("%7C", "|");
  });
  if (q.get("peek") !== "true") {
    db.run("UPDATE content_items SET position_ref = ?, last_opened_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?", [`page:${number}`, id]);
  }
  return { item, page: number, pages: all.length, title: bounds.title, paragraphs, summary };
});

// ------------------------------------------------------------------------------------------------ YouTube videos

export const cuesOf = (db: LocalDb, itemId: number) =>
  db.all<Cue & { id: number; seq: number }>(
    "SELECT tc.id, tc.seq, tc.start_ms, tc.end_ms, tc.text FROM transcript_cues tc JOIN transcripts t ON t.id = tc.transcript_id " +
      "WHERE t.content_item_id = ? AND t.is_primary = 1 ORDER BY tc.seq",
    [itemId],
  );

/** Replace the item's transcript with these lines (services/content.py save_transcript). Stays on this phone. */
export function saveTranscript(db: LocalDb, itemId: number, lang: string, track: Pick<Track, "auto">, cues: Cue[], format = "json3"): void {
  db.tx(() => {
    db.run("DELETE FROM transcript_cues WHERE transcript_id IN (SELECT id FROM transcripts WHERE content_item_id = ?)", [itemId]);
    db.run("DELETE FROM transcripts WHERE content_item_id = ?", [itemId]);
    db.run("DELETE FROM content_chunks WHERE content_item_id = ?", [itemId]);
    const transcriptId = db.run(
      "INSERT INTO transcripts (content_item_id, language_code, kind, source_format, is_primary) VALUES (?, ?, ?, ?, 1)",
      [itemId, lang, track.auto ? "auto_caption" : "manual", format],
    ).lastId;
    cues.forEach((c, i) => {
      db.run("INSERT INTO transcript_cues (transcript_id, seq, start_ms, end_ms, text) VALUES (?, ?, ?, ?, ?)", [
        transcriptId, i, c.start_ms, Math.max(c.end_ms, c.start_ms + 300), c.text,
      ]);
      db.run("INSERT INTO content_chunks (content_item_id, seq, locator, text) VALUES (?, ?, ?, ?)", [itemId, i, `ms:${c.start_ms}`, c.text]);
    });
  });
}

async function youtube<T>(ask: Promise<T>): Promise<T> {
  try {
    return await ask;
  } catch (error) {
    throw new LocalApiError(422, error instanceof YouTubeError ? error.message : "YouTube's answer couldn't be read");
  }
}

/** Fetch a video's subtitles in its language and keep them; false when it has none. */
async function fetchTranscript(db: LocalDb, itemId: number, lang: string, video: Video): Promise<boolean> {
  const track = chooseTrack(video.tracks, lang);
  const cues = track ? await youtube(fetchCues(track)) : [];
  if (!track || !cues.length) return false;
  saveTranscript(db, itemId, lang, track, cues);
  // a level the computer worked out stands; a video it hasn't measured is measured here
  if (db.value("SELECT 1 FROM content_scores WHERE content_item_id = ?", [itemId]) === null) analyseItem(db, itemId);
  return true;
}

/** The video's row, added when it isn't here yet (services/content.py upsert_youtube). */
export function upsertVideo(db: LocalDb, lang: string, video: Video, origin: "user_added" | "scraper" | "csv_import", finished: string | null = null): number {
  return db.tx(() => {
    let channel: number | null = null;
    if (video.channel) {
      channel =
        db.value<number>("SELECT id FROM collections WHERE language_code = ? AND kind = 'youtube_channel' AND title = ? LIMIT 1", [lang, video.channel]) ??
        db.run("INSERT INTO collections (language_code, kind, title) VALUES (?, 'youtube_channel', ?)", [lang, video.channel]).lastId;
    }
    db.run(
      "INSERT OR IGNORE INTO content_items (language_code, type, title, creator, collection_id, origin, source, source_url, external_id, " +
        "duration_sec, status, finished_at) VALUES (?, 'youtube', ?, ?, ?, ?, 'youtube', ?, ?, ?, ?, ?)",
      [lang, video.title, video.channel, channel, origin, `https://www.youtube.com/watch?v=${video.id}`, video.id, video.duration,
        origin === "scraper" ? "candidate" : finished ? "finished" : "library", finished],
    );
    return Number(db.value("SELECT id FROM content_items WHERE source = 'youtube' AND external_id = ?", [video.id]));
  });
}

/** Keep a video the phone found, measured from its subtitles. They aren't kept themselves: a video you may never open
 * would take their room, and opening one fetches them. */
export function storeFoundVideo(db: LocalDb, lang: string, video: Video, track: Track, cues: Cue[], found: Found): number {
  const id = upsertVideo(db, lang, video, "scraper");
  if (db.value("SELECT origin FROM content_items WHERE id = ?", [id]) === "scraper") {
    mergeMeta(db, id, { ...found.meta, captions: track.auto ? "auto_caption" : "manual", caption_track: track.lang });
  }
  if (db.value("SELECT 1 FROM content_scores WHERE content_item_id = ?", [id]) === null) analyseItem(db, id, cues.map((c) => c.text));
  return id;
}

/** A pasted YouTube link. */
route("POST", /^\/api\/content\/youtube$/, async (db, _m, _q, body, ctx) => {
  const lang = requireLanguage(db, String(body?.lang ?? ""));
  const videoId = parseVideoId(String(body?.url ?? ""));
  if (!videoId) throw new LocalApiError(422, "That doesn't look like a YouTube link.");
  const video = await youtube(fetchVideo(videoId));
  const id = upsertVideo(db, lang, video, "user_added");
  db.run("UPDATE content_items SET last_opened_at = ? WHERE id = ?", [nowOf(ctx).toISOString(), id]);
  // added even if its subtitles don't come: opening it asks for them again
  if (!cuesOf(db, id).length) await fetchTranscript(db, id, String(getItem(db, id).language), video).catch(() => false);
  return getItem(db, id);
}, "offline");

route("POST", /^\/api\/content\/(\d+)\/captions$/, async (db, m) => {
  const id = Number(m[1]);
  const item = getItem(db, id);
  if (item.source !== "youtube") throw new LocalApiError(422, "Captions can only be fetched for YouTube videos.");
  const video = await youtube(fetchVideo(String(item.external_id)));
  if (!(await fetchTranscript(db, id, String(item.language), video))) throw new LocalApiError(404, "This video has no captions in this language.");
  return getItem(db, id);
}, "offline");

route("GET", /^\/api\/content\/(\d+)\/transcript$/, async (db, m, _q, _b, ctx) => {
  const id = Number(m[1]);
  const cues = await publisherLines(db, id, ctx); // a podcast's own transcript is fetched when it has one
  if (!cues.length) throw new NotHere();
  const item = getItem(db, id);
  const { tokens, summary } = annotateSegments(db, String(item.language), cues.map((c) => c.text));
  return { item, cues: cues.map((c, i) => ({ ...c, tokens: tokens[i] })), summary };
}, "offline");

/** English under each line: YouTube's own subtitles (the AI's translation, when there are none, is the computer's). */
route("GET", /^\/api\/content\/(\d+)\/translation$/, async (db, m) => {
  const item = getItem(db, Number(m[1]));
  const none = (reason: string) => ({ to: "en", available: false, source: null, cues: [], reason });
  if (item.source !== "youtube") return none("Translations come with YouTube videos only.");
  const track = chooseTrack((await youtube(fetchVideo(String(item.external_id)))).tracks, "en");
  const cues = track ? await youtube(fetchCues(track)) : [];
  return cues.length ? { to: "en", available: true, source: "youtube", cues, reason: null } : none("This video has no English captions on YouTube.");
}, "offline");

// ------------------------------------------------------------------------------------------------ podcasts

const REFRESH_HOURS = 12;
const [MIN_MINUTES, MAX_MINUTES] = [2, 300];

function showOf(db: LocalDb, collectionId: number) {
  const row = db.rows(
    "SELECT c.id, c.title, c.creator, c.source_url, c.metadata_json, c.subscribed, " +
      "(SELECT COUNT(*) FROM content_items e WHERE e.collection_id = c.id), " +
      "(SELECT COUNT(*) FROM content_items e WHERE e.collection_id = c.id AND (e.status = 'finished' OR EXISTS " +
      " (SELECT 1 FROM activity_sessions s WHERE s.content_item_id = e.id))), " +
      "(SELECT MAX(published_at) FROM content_items e WHERE e.collection_id = c.id) FROM collections c WHERE c.id = ? AND c.kind = 'podcast'",
    [collectionId],
  )[0];
  if (!row) throw new LocalApiError(404, "no such show");
  const meta = JSON.parse(String(row[4] || "{}"));
  return {
    id: row[0], title: row[1], author: row[2], feed_url: row[3], image: meta.image ?? null, description: meta.description ?? null,
    link: meta.link ?? null, subscribed: Boolean(row[5]), episodes: row[6], listened: row[7], latest: row[8],
  };
}

function published(value: string | null): string | null {
  if (!value) return null;
  const t = Date.parse(value);
  return Number.isNaN(t) ? null : new Date(t).toISOString();
}

/** The name an episode is stored under, the same on every device (services/podcasts.py episode_id): a guid made to be
 * unique (an address, a long id) as it is; a short one ("1", "ep-2", which collide between shows) after the feed's address. */
export function episodeId(feedUrl: string, guid: string): string {
  return [...guid].length >= 16 || guid.includes("://") ? guid : `${feedUrl}#${guid}`;
}

/** The key to store an episode under, or null when this show has it already, also under the names older versions gave
 * it (services/podcasts.py _episode_key). */
function episodeKey(db: LocalDb, collectionId: number, guid: string): string | null {
  const [feedUrl, gid] = (db.rows("SELECT source_url, gid FROM collections WHERE id = ?", [collectionId])[0] ?? [null, null]).map((v) => String(v ?? ""));
  const key = episodeId(feedUrl, guid);
  const had = db.value(
    "SELECT 1 FROM content_items WHERE source = 'podcast' AND collection_id = ? AND external_id IN (?, ?, ?, ?)",
    [collectionId, key, guid, `${collectionId}:${guid}`, `${gid}:${guid}`],
  );
  if (had !== null) return null;
  if (db.value("SELECT 1 FROM content_items WHERE source = 'podcast' AND external_id = ?", [key]) === null) return key;
  // the same long guid in another feed (a show published twice): this feed's copy carries its address
  const scoped = `${feedUrl}#${guid}`;
  return scoped === key || db.value("SELECT 1 FROM content_items WHERE source = 'podcast' AND external_id = ?", [scoped]) !== null ? null : scoped;
}

export function storeEpisodes(db: LocalDb, lang: string, collectionId: number, show: Podcast, origin: string): number {
  let added = 0;
  db.tx(() => {
    for (const ep of show.episodes) {
      if (ep.duration_sec && !(MIN_MINUTES * 60 <= ep.duration_sec && ep.duration_sec <= MAX_MINUTES * 60)) continue;
      const key = episodeKey(db, collectionId, ep.guid);
      if (key === null) continue;
      const meta = {
        enclosure_url: ep.audio_url, enclosure_type: ep.audio_type, enclosure_bytes: ep.audio_bytes, image: ep.image,
        description: ep.description, link: ep.link, transcript_urls: inOrder(ep.transcripts),
      };
      const result = db.run(
        "INSERT OR IGNORE INTO content_items (language_code, type, title, creator, collection_id, collection_index, origin, source, " +
          "source_url, external_id, duration_sec, published_at, status, metadata_json, analysis_status) " +
          "VALUES (?, 'podcast_episode', ?, ?, ?, ?, ?, 'podcast', ?, ?, ?, ?, ?, ?, 'pending')",
        [lang, ep.title, show.title, collectionId, ep.number, origin, ep.link ?? ep.audio_url, key, ep.duration_sec,
          published(ep.published), origin === "user_added" ? "library" : "candidate", pyJson(meta)],
      );
      if (result.changes) added += 1;
    }
  });
  return added;
}

const markFetched = (db: LocalDb, collectionId: number, now: Date) =>
  db.run("UPDATE collections SET metadata_json = json_set(metadata_json, '$.fetched_at', ?) WHERE id = ?", [now.toISOString(), collectionId]);

export async function readShow(url: string): Promise<Podcast> {
  try {
    return parsePodcast(await fetchText(url));
  } catch (error) {
    throw new LocalApiError(422, error instanceof DocumentError ? error.message : "could not read that feed");
  }
}

route("GET", /^\/api\/podcasts$/, (db, _m, q) => {
  const lang = requireLanguage(db, q.get("lang"));
  const ids = db.rows("SELECT id FROM collections WHERE language_code = ? AND kind = 'podcast' AND subscribed = 1 ORDER BY title", [lang]);
  return { shows: ids.map((r) => showOf(db, Number(r[0]))) };
});

// Apple's directory, asked from the phone (the computer's answer, when it's in reach, leans toward the kinds you finish)
route("GET", /^\/api\/podcasts\/search$/, async (db, _m, q, _b, ctx) => {
  const lang = requireLanguage(db, q.get("lang"));
  const followed = new Set(
    db.rows("SELECT source_url FROM collections WHERE language_code = ? AND kind = 'podcast' AND subscribed = 1", [lang]).map((r) => String(r[0])),
  );
  const results = await searchPodcasts(lang, (q.get("q") ?? "").slice(0, 200), { day: dayOrdinal(nowOf(ctx)) });
  return { results: results.map((r) => ({ ...r, following: followed.has(r.feed_url) })) };
}, "offline");

route("GET", /^\/api\/podcasts\/(\d+)\/episodes$/, (db, m, q) => {
  const id = Number(m[1]);
  const offset = int(q.get("offset"), 0, 0, 1_000_000);
  const limit = int(q.get("limit"), 30, 1, 100);
  const show = showOf(db, id);
  const rows = db.rows(
    "SELECT id FROM content_items WHERE collection_id = ? AND type = 'podcast_episode' ORDER BY COALESCE(published_at, added_at) DESC LIMIT ? OFFSET ?",
    [id, limit, offset],
  );
  const total = Number(db.value("SELECT COUNT(*) FROM content_items WHERE collection_id = ?", [id]) ?? 0);
  const items = rows.map((r) => shownLevel(getItem(db, Number(r[0]))));
  return { show, total, items, next_offset: offset + items.length < total ? offset + items.length : null };
});

route("POST", /^\/api\/podcasts\/subscribe$/, async (db, _m, _q, body, ctx) => {
  const lang = requireLanguage(db, String(body?.lang ?? ""));
  const url = String(body?.feed_url ?? "").trim();
  if (!/^https?:\/\/[^/]+/.test(url)) throw new LocalApiError(422, "that isn't a feed address (it should start with https://)");
  const show = await readShow(url);
  const meta = pyJson({ image: show.image, description: show.description, link: show.link, feed_language: show.language });
  const existing = db.value<number>("SELECT id FROM collections WHERE language_code = ? AND kind = 'podcast' AND source_url = ?", [lang, url]);
  const id = db.tx(() => {
    if (existing !== null) {
      db.run("UPDATE collections SET subscribed = 1, metadata_json = ? WHERE id = ?", [meta, existing]);
      return existing;
    }
    return db.run(
      "INSERT INTO collections (language_code, kind, title, creator, source_url, subscribed, metadata_json) VALUES (?, 'podcast', ?, ?, ?, 1, ?)",
      [lang, show.title, show.author, url, meta],
    ).lastId;
  });
  const added = storeEpisodes(db, lang, id, show, "user_added");
  rememberTranscripts(db, id, url, show);
  estimateShow(db, lang, id); // its transcripts are read by the refresh that follows
  markFetched(db, id, nowOf(ctx));
  return { ...showOf(db, id), collection_id: id, added };
}, "offline");

route("POST", /^\/api\/podcasts\/refresh$/, async (db, _m, _q, body, ctx) => {
  const lang = requireLanguage(db, String(body?.lang ?? ""));
  const now = nowOf(ctx);
  const rows = db.rows(
    "SELECT id, source_url, json_extract(metadata_json, '$.fetched_at') FROM collections WHERE language_code = ? AND kind = 'podcast' AND subscribed = 1",
    [lang],
  );
  let added = 0;
  const errors: string[] = [];
  for (const [id, url, fetched] of rows) {
    if (!body?.force && fetched && now.getTime() - Date.parse(String(fetched)) < REFRESH_HOURS * 3600_000) continue;
    let show: Podcast;
    try {
      show = await readShow(String(url));
    } catch (error) {
      errors.push((error as Error).message);
      continue;
    }
    added += storeEpisodes(db, lang, Number(id), show, "scraper");
    rememberTranscripts(db, Number(id), String(url), show);
    markFetched(db, Number(id), now);
  }
  const measured = await measureEpisodes(db, lang, ctx, Boolean(body?.force || body?.followed));
  added += await exploreShows(db, lang, ctx).catch(() => 0);
  return { added, errors, measured };
}, "offline");

route("DELETE", /^\/api\/podcasts\/(\d+)$/, async (db, m, _q, _b, ctx) => {
  const id = Number(m[1]);
  // an episode downloaded to this phone stays, so what's under Downloads still opens
  const downloaded: number[] = [];
  for (const [item] of db.rows("SELECT id FROM content_items WHERE collection_id = ?", [id])) if (await ctx.saved?.(Number(item))) downloaded.push(Number(item));
  return db.tx(() => {
    const found = db.run("UPDATE collections SET subscribed = 0 WHERE id = ? AND kind = 'podcast'", [id]).changes;
    db.run(
      "DELETE FROM content_items WHERE collection_id = ? AND type = 'podcast_episode' AND last_opened_at IS NULL " +
        "AND json_extract(metadata_json, '$.saved_at') IS NULL AND NOT EXISTS (SELECT 1 FROM activity_sessions s WHERE s.content_item_id = content_items.id)" +
        (downloaded.length ? ` AND id NOT IN (${downloaded.join(", ")})` : ""),
      [id],
    );
    if (!found) throw new LocalApiError(404, "no such show");
    return { unsubscribed: true };
  });
});

export { cleanTitle };
