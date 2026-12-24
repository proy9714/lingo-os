// A podcast publisher's own transcript (Podcasting 2.0 <podcast:transcript>): WebVTT, SRT and JSON have timings, so the
// lines can follow the episode; HTML and plain text have none and only say what is spoken, which is enough to work out
// the level. Which it is shows in the text itself: publishers often name the wrong type. The timed ones are read as the
// computer reads them (backend/app/ingest/subtitles.py).
import { decodeEntities, extractArticle } from "./documents.ts";
import type { Cue } from "./youtube.ts";

export interface Transcript {
  /** the lines with their times; none for a plain text */
  cues: Cue[];
  /** what is spoken, line by line */
  lines: string[];
}

const SENTENCE_END = /[.?!…。！？]['"»”)]?$/;
const NOISE = /^\s*[[(][^\])]{1,40}[\])]\s*$/; // [Musik], (Applaus)
const TIME = /(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{3})/;
const [MAX_WORDS, PAUSE_MS] = [22, 1200];
const MIN_LINES = 5;
const MIN_WORDS = 60; // of an untimed text: less is a note ("transcript coming soon"), not a transcript

const clean = (text: string) => decodeEntities(text.replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();
const wordsIn = (text: string) => text.split(/\s+/).filter(Boolean).length;

function ms(value: string): number | null {
  const m = TIME.exec(value);
  return m ? ((Number(m[1] ?? 0) * 60 + Number(m[2])) * 60 + Number(m[3])) * 1000 + Number(m[4]) : null;
}

/** WebVTT and SRT: the same blocks; a line repeated by the next block (rolling captions) counts once. */
function parseSubtitles(raw: string): Cue[] {
  const out: Cue[] = [];
  for (const block of raw.trim().split(/\r?\n\s*\r?\n/)) {
    const lines = block.trim().split(/\r?\n/);
    const at = lines.findIndex((line) => line.includes("-->"));
    if (at < 0) continue;
    const [from, to] = lines[at].split("-->").map(ms);
    const text = clean(lines.slice(at + 1).join(" "));
    if (from === null || to === null || !text || NOISE.test(text)) continue;
    const last = out[out.length - 1];
    if (last?.text === text) last.end_ms = to;
    else out.push({ start_ms: from, end_ms: to, text });
  }
  return out;
}

/** Single words joined into sentences: at a full stop, a long pause, or once a line gets too long. */
function sentences(words: Cue[]): Cue[] {
  const out: Cue[] = [];
  let current: Cue[] = [];
  const flush = () => {
    const text = clean(current.map((w) => w.text).join(" "));
    if (text && !NOISE.test(text)) out.push({ start_ms: current[0].start_ms, end_ms: current[current.length - 1].end_ms, text });
    current = [];
  };
  for (const word of words) {
    if (current.length && (word.start_ms - current[current.length - 1].end_ms > PAUSE_MS || current.length >= MAX_WORDS)) flush();
    current.push(word);
    if (SENTENCE_END.test(word.text)) flush();
  }
  flush();
  return out;
}

function parseJson(raw: string): Cue[] {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return [];
  }
  const segments = Array.isArray(data) ? data : (data as { segments?: unknown } | null)?.segments;
  const words: Cue[] = [];
  for (const seg of (Array.isArray(segments) ? segments : []) as Record<string, unknown>[]) {
    const text = seg && typeof seg === "object" ? clean(String(seg.body ?? seg.text ?? "")) : "";
    const [from, to] = text ? [Number(seg.startTime ?? seg.start ?? 0), Number(seg.endTime ?? seg.end ?? 0)] : [NaN, NaN];
    if (!Number.isFinite(from) || !Number.isFinite(to)) continue;
    const start = Math.trunc(from * 1000);
    words.push({ start_ms: start, end_ms: Math.max(Math.trunc(to * 1000), start + 120), text });
  }
  const single = words.length > 0 && words.reduce((n, w) => n + wordsIn(w.text), 0) < 2.5 * words.length && words.some((w) => w.text.length < 12);
  return single ? sentences(words) : words.filter((w) => !NOISE.test(w.text));
}

/** A line of a plain transcript without its time stamp and the name of who speaks. */
const spoken = (line: string) =>
  line.replace(/^[\s[(]*\d{1,2}(?::\d{2}){1,2}(?:[.,]\d+)?[\])]?\s*[-–:]?\s*/, "").replace(/^(?:speaker|sprecher|locutor|intervenant)[ _]?\w{1,3}\s*:?\s*/i, "").trim();

function parseText(raw: string): string[] {
  let text = raw;
  if (/<(?:html|body)\b/i.test(raw)) {
    // a whole web page: the article in it, not its menus
    try {
      return extractArticle(raw, "").paragraphs.map(spoken).filter(Boolean);
    } catch {
      return [];
    }
  }
  if (/<(?:p|br|div|cite|time)\b/i.test(raw)) {
    text = raw.replace(/<(script|style|cite|time)\b[\s\S]*?<\/\1\s*>/gi, " ").replace(/<(?:br|\/p|\/div|\/li|\/h\d)\b[^>]*>/gi, "\n");
  }
  return text.split(/\r?\n/).map((line) => spoken(clean(line))).filter((line) => line && !NOISE.test(line));
}

/** Read a transcript in whichever form it is; null when there's nothing worth calling one. */
export function parseTranscript(body: string): Transcript | null {
  const raw = body.replace(/^\uFEFF/, "").trimStart();
  const timed = /^[{[]\s*["{[\d]/.test(raw) ? parseJson(raw) : raw.includes("-->") ? parseSubtitles(raw) : null;
  if (timed) return timed.length >= MIN_LINES ? { cues: timed, lines: timed.map((c) => c.text) } : null;
  const lines = parseText(raw);
  const letters = lines.join("");
  return lines.reduce((n, line) => n + wordsIn(line), 0) >= MIN_WORDS || [...letters].length >= MIN_WORDS * 5 ? { cues: [], lines } : null;
}

const FORMS = ["vtt", "srt", "subrip", "json", "html", "plain"];
/** The addresses to try, the ones with timings first. */
export function inOrder(transcripts: [string, string][]): string[] {
  const place = ([url, type]: [string, string]) => {
    const at = FORMS.findIndex((form) => type.includes(form) || url.toLowerCase().split("?")[0].endsWith(`.${form}`));
    return at < 0 ? FORMS.length : at;
  };
  return [...new Set([...transcripts].sort((a, b) => place(a) - place(b)).map(([url]) => url))];
}
