// E-books on the phone: an EPUB is a zip of web pages with a list of their order (backend/app/ingest/documents.py
// parse_epub). Read chapter by chapter from the disk, giving the app its turn in between, and only ever as text.
import { type Book, decodeEntities, DocumentError, htmlSection, type Section } from "./documents.ts";
import { fileEntries, type ZipEntry, ZipError } from "./zip.ts";

export const MAX_CHARS = 6_000_000; // twice War and Peace
export const TOO_LONG = "That's too long for the phone: up to 6 million characters (about twice War and Peace).";
const MAX_UNPACKED = 600 * 1024 * 1024; // pictures included; they aren't unpacked
const MAX_CHAPTER = 20 * 1024 * 1024;
export const LOCKED = "This file is copy-protected (DRM), so it can only be opened in the app it was bought for. Lingo OS reads books without protection.";

export const pause = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

// scrambled fonts are listed as "encrypted" too, in books anyone can read
const FONT_SCRAMBLING = ["http://www.idpf.org/2008/embedding", "http://ns.adobe.com/pdf/enc#RC"];

/** The elements with this name (any prefix) in an XML file: [attributes, text up to the closing tag]. */
function* elements(xml: string, name: string): Generator<[string, string]> {
  for (const m of xml.matchAll(new RegExp(`<(?:[\\w.-]+:)?${name}(?=[\\s/>])([^>]*)>`, "g"))) {
    const from = m.index + m[0].length;
    const end = m[1].endsWith("/") ? from : xml.indexOf("<", from);
    yield [m[1], xml.slice(from, end < 0 ? from : end)];
  }
}

function attribute(attributes: string, name: string): string {
  const found = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(attributes);
  return decodeEntities(found?.[1] ?? found?.[2] ?? "");
}

const textOf = (xml: string, name: string) => {
  for (const [, text] of elements(xml, name)) return decodeEntities(text).split(/\s+/).filter(Boolean).join(" ");
  return "";
};

/** "Text/../Text/one.xhtml" beside the package file → its name in the zip. */
function resolve(base: string, href: string): string {
  const out: string[] = [];
  for (const part of `${base}/${href.split("#")[0]}`.split("/")) {
    if (part === "..") out.pop();
    else if (part && part !== ".") out.push(part);
  }
  return out.join("/");
}

const unescape = (name: string) => {
  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
};

interface Opened {
  files: Map<string, ZipEntry>;
  opf: string;
  base: string;
  items: { id: string; href: string; properties: string }[];
}

const readText = async (file: ZipEntry) => {
  if (file.size > MAX_CHAPTER) throw new DocumentError("a chapter of this book is too big to read here");
  return new TextDecoder().decode(await file.read());
};

async function openEpub(book: Blob): Promise<Opened> {
  let files: Map<string, ZipEntry>;
  try {
    files = new Map((await fileEntries(book, MAX_UNPACKED)).map((f) => [f.name, f]));
  } catch (error) {
    throw new DocumentError(error instanceof ZipError && error.message !== "not a zip file" ? error.message : "not a valid EPUB file");
  }
  const container = files.get("META-INF/container.xml");
  const path = container && [...elements((await readText(container)).replace(/<!--[\s\S]*?-->/g, ""), "rootfile")].map(([a]) => attribute(a, "full-path"))[0];
  const packageFile = path && (files.get(path) ?? files.get(unescape(path)));
  if (!packageFile) throw new DocumentError("EPUB has no readable package file");
  const opf = (await readText(packageFile)).replace(/<!--[\s\S]*?-->/g, "");
  const items = [...elements(opf, "item")].map(([a]) => ({ id: attribute(a, "id"), href: attribute(a, "href"), properties: attribute(a, "properties") }));
  return { files, opf, base: path.split("/").slice(0, -1).join("/"), items };
}

const inBook = ({ files, base }: Opened, href: string) => {
  const name = resolve(base, href);
  return files.get(name) ?? files.get(unescape(name));
};

/** Whether a shop's copy protection covers the text itself. */
async function locked(files: Map<string, ZipEntry>): Promise<boolean> {
  if (files.has("META-INF/license.lcpl") || files.has("META-INF/sinf.xml")) return true;
  const list = files.get("META-INF/encryption.xml");
  if (!list) return false;
  return [...elements(await readText(list), "EncryptionMethod")].some(([a]) => !FONT_SCRAMBLING.includes(attribute(a, "Algorithm")));
}

/** A book's title, author and chapters. `progress`: 0 to 1. */
export async function parseEpub(book: Blob, name: string, progress: (done: number) => void = () => undefined): Promise<Book> {
  const opened = await openEpub(book);
  if (await locked(opened.files)) throw new DocumentError(LOCKED);
  const { opf, items } = opened;
  const chapters = new Map(items.filter((i) => !i.properties.includes("nav")).map((i) => [i.id, i.href]));
  const spine = [...elements(opf, "itemref")].map(([a]) => chapters.get(attribute(a, "idref"))).filter((href): href is string => Boolean(href));
  const sections: Section[] = [];
  let characters = 0;
  for (const [n, href] of spine.entries()) {
    const file = inBook(opened, href);
    if (!file) continue;
    let markup: string;
    try {
      markup = await readText(file);
    } catch (error) {
      if (error instanceof ZipError) throw new DocumentError(`this book is damaged: ${error.message}`);
      throw error;
    }
    const section = htmlSection(markup);
    if (section.paragraphs.length) sections.push(section);
    characters += section.paragraphs.reduce((sum, p) => sum + p.length, 0);
    if (characters > MAX_CHARS) throw new DocumentError(TOO_LONG);
    progress((n + 1) / spine.length);
    await pause();
  }
  if (!sections.length) throw new DocumentError("no readable text found in this EPUB");
  return { title: textOf(opf, "title") || name, author: textOf(opf, "creator") || null, sections };
}

const PICTURES: Record<string, string> = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp" };
const MAX_COVER = 10 * 1024 * 1024;

/** The book's cover picture, if it names one. (Drawings, SVG, are left out: they can carry scripts.) */
export async function epubCover(book: Blob): Promise<Blob | null> {
  const opened = await openEpub(book);
  const named = [...elements(opened.opf, "meta")].filter(([a]) => attribute(a, "name") === "cover").map(([a]) => attribute(a, "content"))[0];
  const item = opened.items.find((i) => i.properties.split(/\s+/).includes("cover-image")) ?? opened.items.find((i) => i.id === named);
  const type = PICTURES[item?.href.split("#")[0].split(".").pop()?.toLowerCase() ?? ""];
  const file = item && inBook(opened, item.href);
  if (!file || !type || file.size > MAX_COVER) return null;
  return new Blob([await file.read()], { type });
}
