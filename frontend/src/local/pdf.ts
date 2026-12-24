// PDFs on the phone: the text of each page, with Mozilla's pdf.js (the reader inside Firefox), carried in the app and
// loaded only when you add a PDF. It works in a worker of its own, never runs a document's scripts, and only its text
// is used (backend/app/ingest/documents.py parse_pdf does this on the computer).
import { type Book, DocumentError, type Section, splitLong } from "./documents.ts";
import { LOCKED, MAX_CHARS, TOO_LONG } from "./epub.ts";

/** A piece of text on a page, as pdf.js gives it. */
export interface PdfText {
  str: string;
  dir: string;
  transform: number[]; // [a, b, c, d, x, y]
  width: number;
  height: number;
  hasEOL: boolean;
}

// scripts written without spaces: a line's end is no word's end there
const UNSPACED = /[\u3000-\u30ff\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]/;
const WORD = /[\p{L}\p{N}_]/u;

/** Two lines as running text: a word cut by a hyphen is put together, Japanese and Chinese lines follow directly. */
function joined(before: string, after: string): string {
  if (/[\p{L}\p{N}_]-$/u.test(before) && WORD.test(after[0])) return before.slice(0, -1) + after;
  return before + (UNSPACED.test(before.at(-1)!) && UNSPACED.test(after[0]) ? "" : " ") + after;
}

interface Line {
  text: string;
  along: number; // where it starts, along the line
  across: number; // which line it is: how far down the page (or, for vertical text, how far left)
  size: number;
}

function linesOf(items: PdfText[]): Line[] {
  const out: Line[] = [];
  let line: Line | null = null;
  for (const item of items) {
    if (item.str.trim()) {
      const [a, b, c, d, x, y] = item.transform;
      const vertical = item.dir === "ttb";
      line ??= {
        text: "", along: vertical ? -y : x, across: vertical ? -x : -y,
        size: Math.max(Math.hypot(a, b), Math.hypot(c, d)) || item.height || 1,
      };
    }
    if (line) line.text += item.str;
    if (item.hasEOL && line) {
      out.push(line);
      line = null;
    }
  }
  if (line) out.push(line);
  return out.map((l) => ({ ...l, text: l.text.split(/\s+/).filter(Boolean).join(" ") }));
}

/** A page's paragraphs: its lines joined, with a new one after a wider gap, at an indent, or where the size changes. */
export function pageParagraphs(items: PdfText[]): string[] {
  const lines = linesOf(items);
  const gaps = lines.slice(1).map((l, i) => l.across - lines[i].across).filter((g) => g > 0).sort((a, b) => a - b);
  const usual = gaps[Math.floor(gaps.length / 2)] ?? 0;
  const out: string[] = [];
  let current = "";
  lines.forEach((line, i) => {
    const before = lines[i - 1];
    const starts =
      !before ||
      Math.max(line.size, before.size) > 1.2 * Math.min(line.size, before.size) ||
      line.across - before.across > Math.max(usual * 1.35, line.size * 1.2) ||
      (line.along - before.along > line.size * 0.7 && line.along - before.along < line.size * 6 && /[.!?。！？…"”»」』:]$/.test(before.text));
    if (starts) {
      if (current) out.push(current);
      current = line.text;
    } else current = joined(current, line.text);
  });
  if (current) out.push(current);
  return out.flatMap(splitLong);
}

const SCAN = "this PDF has no text in it, only pictures of pages (a scan). Lingo OS can't read those yet";

function explain(error: unknown): DocumentError {
  if (error instanceof DocumentError) return error;
  const { name = "", message = "" } = (error ?? {}) as Error;
  if (name === "PasswordException") return new DocumentError("this PDF is locked with a password. Save a copy without one and add that");
  if (/encryption method|crypto method/i.test(message)) return new DocumentError(LOCKED);
  return new DocumentError(name === "InvalidPDFException" ? "that isn't a PDF, or it's damaged" : "could not open this PDF");
}

/** A PDF's title, author and pages. Takes `data` over: it can't be used afterwards. `progress`: 0 to 1. */
export async function parsePdf(data: Uint8Array<ArrayBuffer>, name: string, progress: (done: number) => void = () => undefined): Promise<Book> {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  // in the app: its own worker and character tables, from the app's files (under Node, the tests, it finds them itself)
  const own = typeof window === "undefined" ? null : await import("./pdf-browser.ts");
  const worker = own?.startWorker();
  const task = pdfjs.getDocument({
    data,
    ...(worker ? { worker: pdfjs.PDFWorker.create({ port: worker }) } : {}),
    ...(own ? { BinaryDataFactory: own.OwnFiles, useWorkerFetch: false } : {}),
    disableFontFace: true, useSystemFonts: false, enableXfa: false, useWasm: false, isOffscreenCanvasSupported: false, isImageDecoderSupported: false,
    verbosity: 0,
  });
  try {
    // a worker that can't start would never answer: say so instead
    const stopped = new Promise<never>((_, reject) => worker?.addEventListener("error", () => reject(new Error("the PDF reader stopped")), { once: true }));
    const document = await Promise.race([task.promise, stopped]);
    const info = ((await document.getMetadata().catch(() => null))?.info ?? {}) as { Title?: unknown; Author?: unknown };
    const sections: Section[] = [];
    let characters = 0;
    for (let n = 1; n <= document.numPages; n++) {
      const page = await document.getPage(n);
      const content = await page.getTextContent();
      const paragraphs = pageParagraphs(content.items.filter((item) => "str" in item) as PdfText[]);
      page.cleanup();
      if (paragraphs.length) sections.push({ title: `Page ${n}`, paragraphs });
      characters += paragraphs.reduce((sum, p) => sum + p.length, 0);
      if (characters > MAX_CHARS) throw new DocumentError(TOO_LONG);
      progress(n / document.numPages);
    }
    if (!sections.length) throw new DocumentError(SCAN);
    const said = (value: unknown) => (typeof value === "string" ? value.trim() : "");
    return { title: said(info.Title) || name, author: said(info.Author) || null, sections };
  } catch (error) {
    throw explain(error);
  } finally {
    await task.destroy().catch(() => undefined);
    worker?.terminate();
  }
}
