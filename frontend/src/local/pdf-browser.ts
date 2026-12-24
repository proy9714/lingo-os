// What pdf.js needs in the app: its worker, and the character tables of Japanese, Chinese and Korean PDFs, all from the
// app's own files (nothing is fetched from the internet). In a file of its own because only the app's build knows these
// imports; the tests run pdf.ts without it.
import PdfWorker from "pdfjs-dist/legacy/build/pdf.worker.min.mjs?worker";

const tables = import.meta.glob("../../node_modules/pdfjs-dist/cmaps/*.bcmap", { query: "?url&no-inline", import: "default", eager: true }) as Record<string, string>;
const urls = new Map(Object.entries(tables).map(([path, url]) => [path.split("/").pop()!, url]));

export const startWorker = (): Worker => new PdfWorker();

/** Gives pdf.js the tables it asks for by name; anything else (fonts to draw with) it does without. */
export class OwnFiles {
  async fetch({ kind, filename }: { kind: string; filename: string }): Promise<Uint8Array> {
    const url = kind === "cMapUrl" ? urls.get(filename) : undefined;
    if (!url) throw new Error(`${filename} isn't in the app`);
    return new Uint8Array(await (await fetch(url)).arrayBuffer());
  }
}
