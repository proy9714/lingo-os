// A small zip writer and reader, for backups (docs/SYNC.md, phase 7) and dictionaries (docs/PEERS.md, phase A). The
// phone's backups are the same kind of file as the computer's (backend/app/services/backup.py, Python's zipfile),
// deflated with the browser's own CompressionStream. No zip64: a phone backup or a dictionary stays far below 4 GB.

const TABLE = (() => {
  const out = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    out[n] = c >>> 0;
  }
  return out;
})();

export function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) c = TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

async function through(bytes: Uint8Array, stream: CompressionStream | DecompressionStream): Promise<Uint8Array<ArrayBuffer>> {
  const out = new Response(new Blob([bytes as Uint8Array<ArrayBuffer>]).stream().pipeThrough(stream));
  return new Uint8Array(await out.arrayBuffer());
}

export class ZipError extends Error {}

function dosTime(when: Date): [number, number] {
  const time = (when.getHours() << 11) | (when.getMinutes() << 5) | Math.floor(when.getSeconds() / 2);
  const date = ((Math.max(1980, when.getFullYear()) - 1980) << 9) | ((when.getMonth() + 1) << 5) | when.getDate();
  return [time, date];
}

/** A zip of `files` (name → bytes), each deflated. */
export async function zip(files: Record<string, Uint8Array>, when = new Date()): Promise<Uint8Array<ArrayBuffer>> {
  const encoder = new TextEncoder();
  const [time, date] = dosTime(when);
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  for (const [name, data] of Object.entries(files)) {
    const nameBytes = encoder.encode(name);
    const packed = await through(data, new CompressionStream("deflate-raw"));
    const crc = crc32(data);
    const local = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true); // names in UTF-8
    lv.setUint16(8, 8, true); // deflate
    lv.setUint16(10, time, true);
    lv.setUint16(12, date, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, packed.length, true);
    lv.setUint32(22, data.length, true);
    lv.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30);
    const central = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 8, true);
    cv.setUint16(12, time, true);
    cv.setUint16(14, date, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, packed.length, true);
    cv.setUint32(24, data.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    central.set(nameBytes, 46);
    locals.push(local, packed);
    centrals.push(central);
    offset += local.length + packed.length;
  }
  const centralSize = centrals.reduce((n, c) => n + c.length, 0);
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, centrals.length, true);
  ev.setUint16(10, centrals.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  const out = new Uint8Array(offset + centralSize + end.length);
  let at = 0;
  for (const part of [...locals, ...centrals, end]) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** One file in a zip, read when asked: a dictionary's zip holds hundreds of megabytes once unpacked. */
export interface ZipEntry {
  name: string;
  size: number;
  read(): Promise<Uint8Array<ArrayBuffer>>;
}

interface Listed {
  name: string;
  method: number;
  locked: boolean;
  crc: number;
  packedSize: number;
  size: number;
  localAt: number;
}

const DEFLATE_MOST = 1032; // deflate can't pack better than this: an entry claiming more is damaged, or a zip bomb

// names in the old DOS alphabet, as Python's zipfile reads the ones that aren't marked as UTF-8
const CP437 =
  "ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■\u00a0";

function nameOf(bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes); // most zips, marked as UTF-8 or not
  } catch {
    return Array.from(bytes, (b) => (b < 128 ? String.fromCharCode(b) : CP437[b - 128])).join("");
  }
}

/** Where the list of files is, from the zip's last bytes. */
function ending(tail: Uint8Array): { count: number; size: number; at: number } {
  const view = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);
  for (let i = tail.length - 22; i >= 0; i--) {
    if (view.getUint32(i, true) !== 0x06054b50) continue;
    const at = view.getUint32(i + 16, true);
    if (at === 0xffffffff) throw new ZipError("this zip file is too big to open here");
    return { count: view.getUint16(i + 10, true), size: view.getUint32(i + 12, true), at };
  }
  throw new ZipError("not a zip file");
}
const TAIL = 22 + 0xffff;

function listed(central: Uint8Array, count: number): Listed[] {
  const view = new DataView(central.buffer, central.byteOffset, central.byteLength);
  const out: Listed[] = [];
  let at = 0;
  for (let n = 0; n < count; n++) {
    if (at + 46 > central.length || view.getUint32(at, true) !== 0x02014b50) throw new ZipError("damaged zip file");
    const nameLength = view.getUint16(at + 28, true);
    const name = nameOf(central.subarray(at + 46, at + 46 + nameLength));
    if (!name.endsWith("/")) {
      out.push({
        name, locked: Boolean(view.getUint16(at + 8, true) & 1), method: view.getUint16(at + 10, true), crc: view.getUint32(at + 16, true),
        packedSize: view.getUint32(at + 20, true), size: view.getUint32(at + 24, true), localAt: view.getUint32(at + 42, true),
      });
    }
    at += 46 + nameLength + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
  }
  return out;
}

/** Unpack to exactly the size the zip states: one that turns out bigger stops at once, before it fills the memory. */
async function inflate(packed: Blob, file: Listed): Promise<Uint8Array<ArrayBuffer>> {
  const damaged = new ZipError(`${file.name} is damaged`);
  if (file.size > file.packedSize * DEFLATE_MOST + 1024) throw damaged;
  const out = new Uint8Array(file.size);
  let at = 0;
  const reader = packed.stream().pipeThrough(new DecompressionStream("deflate-raw")).getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (at + value.length > out.length) throw damaged;
      out.set(value, at);
      at += value.length;
    }
  } catch {
    void reader.cancel().catch(() => undefined);
    throw damaged;
  }
  if (at !== out.length) throw damaged;
  return out;
}

async function unpack(file: Listed, part: (from: number, to: number) => Promise<Blob>): Promise<Uint8Array<ArrayBuffer>> {
  if (file.locked) throw new ZipError("this zip file is locked with a password");
  const head = new DataView(await (await part(file.localAt, file.localAt + 30)).arrayBuffer());
  if (head.byteLength < 30 || head.getUint32(0, true) !== 0x04034b50) throw new ZipError("damaged zip file");
  const start = file.localAt + 30 + head.getUint16(26, true) + head.getUint16(28, true);
  const packed = await part(start, start + file.packedSize);
  if (file.method !== 0 && file.method !== 8) throw new ZipError(`unsupported compression in ${file.name}`);
  const body = file.method === 0 ? new Uint8Array(await packed.arrayBuffer()) : await inflate(packed, file);
  if (body.length !== file.size || crc32(body) !== file.crc) throw new ZipError(`${file.name} is damaged`);
  return body;
}

/** The files in a zip, each unpacked only when it's read. Stored and deflated entries; anything else is refused. */
export function entries(data: Uint8Array): ZipEntry[] {
  const { count, at } = ending(data.subarray(Math.max(0, data.length - TAIL)));
  const part = async (from: number, to: number) => new Blob([data.subarray(from, to) as Uint8Array<ArrayBuffer>]);
  return listed(data.subarray(at), count).map((file) => ({ name: file.name, size: file.size, read: () => unpack(file, part) }));
}

/** The same for a zip that stays on the disk: only its list, and the file being read, come into memory. A zip that
 * unpacks to more than `most` bytes in all, or that holds too many files, is refused before anything is unpacked. */
export async function fileEntries(blob: Blob, most: number, mostFiles = 20_000): Promise<ZipEntry[]> {
  const bytes = async (from: number, to: number) => new Uint8Array(await blob.slice(from, to).arrayBuffer());
  const { count, size, at } = ending(await bytes(Math.max(0, blob.size - TAIL), blob.size));
  if (count > mostFiles || size > 64 * 1024 * 1024) throw new ZipError("this zip file holds too many files");
  const files = listed(await bytes(at, at + size), count);
  if (files.reduce((n, f) => n + f.size, 0) > most) throw new ZipError("this file is too big once unpacked");
  const part = async (from: number, to: number) => blob.slice(from, to);
  return files.map((file) => ({ name: file.name, size: file.size, read: () => unpack(file, part) }));
}

/** The files in a zip (name → bytes). */
export async function unzip(data: Uint8Array): Promise<Record<string, Uint8Array>> {
  const out: Record<string, Uint8Array> = {};
  for (const entry of entries(data)) out[entry.name] = await entry.read();
  return out;
}

const JAN_1980 = 0x21;

/** A zip of files that are packed already (page images), put together without reading them into memory at once: the
 * same files give the same bytes every time, as the computer's do (backend/app/sync/blobs.py _zip_parts). */
export async function storedZip(files: [name: string, data: Blob][]): Promise<Blob> {
  const parts: BlobPart[] = [];
  const centrals: Uint8Array<ArrayBuffer>[] = [];
  let offset = 0;
  for (const [name, data] of files) {
    const nameBytes = new TextEncoder().encode(name);
    const crc = crc32(new Uint8Array(await data.arrayBuffer()));
    const head = (at: number, size: number, signature: number) => {
      const out = new Uint8Array(size + nameBytes.length);
      const view = new DataView(out.buffer);
      view.setUint32(0, signature, true);
      view.setUint16(at, 20, true);
      view.setUint16(at + 2, 0x0800, true); // names in UTF-8
      view.setUint16(at + 8, JAN_1980, true);
      view.setUint32(at + 10, crc, true);
      view.setUint32(at + 14, data.size, true);
      view.setUint32(at + 18, data.size, true);
      view.setUint16(at + 22, nameBytes.length, true);
      out.set(nameBytes, size);
      return out;
    };
    const local = head(4, 30, 0x04034b50);
    const central = head(6, 46, 0x02014b50);
    new DataView(central.buffer).setUint16(4, 20, true);
    new DataView(central.buffer).setUint32(42, offset, true);
    parts.push(local, data);
    centrals.push(central);
    offset += local.length + data.size;
  }
  const size = centrals.reduce((n, c) => n + c.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, centrals.length, true);
  end.setUint16(10, centrals.length, true);
  end.setUint32(12, size, true);
  end.setUint32(16, offset, true);
  return new Blob([...parts, ...centrals, end.buffer]);
}
