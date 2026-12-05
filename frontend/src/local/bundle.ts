// Sync files on the phone (docs/SYNC.md, phase 6): the phone's changes packed into one file to move to the computer
// any way you like (Quick Share, email, a USB cable, a cloud folder), and the computer's files read back. The format
// is backend/app/sync/bundle.py's, byte for byte compatible: gzip-compressed JSON, or that sealed with AES-256-GCM
// under a key PBKDF2-SHA256 makes from a passphrase.
import { b64d, b64e } from "../sync/crypto.ts";
import { device, missing, receive, versions, type Entry, type ReceiveResult } from "./changelog.ts";
import type { LocalDb } from "./db.ts";
import { PACK_NAMES, packVersions, storePack, type PackName } from "./packs.ts";
import { putSetting, setting } from "./router.ts";

export const FORMAT = "lingo-changes";
export const ENCRYPTED = "lingo-changes-encrypted";
const VERSION = 1;
const ITERATIONS = 210_000;
const AAD = new TextEncoder().encode("lingo-changes");
const PEERS = "sync.peers"; // a device setting: stays on the phone

export class BundleError extends Error {}

export interface Bundle {
  format: string;
  version: number;
  device: string;
  made_at: string;
  versions: Record<string, string>;
  entries: Entry[];
  /** Only in a computer's files: the phone's offline packs ({lang: {name: {version, body}}}), for a phone that syncs
   * without Wi-Fi (backend/app/sync/phone_packs.py). */
  packs?: Record<string, Partial<Record<PackName, { version: string; body: unknown } | null>>>;
}

async function through(bytes: Uint8Array, stream: CompressionStream | DecompressionStream): Promise<Uint8Array<ArrayBuffer>> {
  const out = new Response(new Blob([bytes as Uint8Array<ArrayBuffer>]).stream().pipeThrough(stream));
  return new Uint8Array(await out.arrayBuffer());
}

export async function passphraseKey(passphrase: string, salt: Uint8Array<ArrayBuffer>, iterations = ITERATIONS): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey("raw", new TextEncoder().encode(passphrase), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

export async function pack(from: string, have: Record<string, string>, entries: Entry[], passphrase?: string | null): Promise<Uint8Array<ArrayBuffer>> {
  const body: Bundle = {
    format: FORMAT, version: VERSION, device: from, made_at: new Date().toISOString().replace(/\.\d+Z$/, "Z"), versions: have, entries,
  };
  const raw = await through(new TextEncoder().encode(JSON.stringify(body)), new CompressionStream("gzip"));
  if (!passphrase) return raw;
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const key = await passphraseKey(passphrase, salt);
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce, additionalData: AAD }, key, raw));
  const wrapper = {
    format: ENCRYPTED, version: VERSION, kdf: { name: "pbkdf2-sha256", iterations: ITERATIONS, salt: b64e(salt) }, nonce: b64e(nonce), data: b64e(sealed),
  };
  return new TextEncoder().encode(JSON.stringify(wrapper));
}

export const isEncrypted = (data: Uint8Array) => data[0] === 0x7b; // "{"

export async function unpack(data: Uint8Array, passphrase?: string | null): Promise<Bundle> {
  let raw: Uint8Array = data;
  if (isEncrypted(data)) {
    let wrapper: { format?: string; version?: number; kdf?: { name: string; iterations: number; salt: string }; nonce: string; data: string };
    try {
      wrapper = JSON.parse(new TextDecoder().decode(data));
    } catch {
      throw new BundleError("this isn't a Lingo OS sync file");
    }
    if (wrapper.format !== ENCRYPTED) throw new BundleError("this isn't a Lingo OS sync file");
    if (Number(wrapper.version ?? 0) > VERSION) throw new BundleError("this sync file comes from a newer Lingo OS: update this one first");
    if (!passphrase) throw new BundleError("this sync file is protected with a passphrase");
    if (wrapper.kdf?.name !== "pbkdf2-sha256") throw new BundleError("this sync file is protected in a way this Lingo OS doesn't know");
    const key = await passphraseKey(passphrase, b64d(wrapper.kdf.salt), Number(wrapper.kdf.iterations));
    try {
      raw = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: b64d(wrapper.nonce), additionalData: AAD }, key, b64d(wrapper.data)));
    } catch {
      throw new BundleError("wrong passphrase");
    }
  }
  let body: Bundle;
  try {
    body = JSON.parse(new TextDecoder().decode(await through(raw, new DecompressionStream("gzip"))));
  } catch {
    throw new BundleError("this isn't a Lingo OS sync file, or it's incomplete");
  }
  if (!body || body.format !== FORMAT) throw new BundleError("this isn't a Lingo OS sync file");
  if (Number(body.version ?? 0) > VERSION) throw new BundleError("this sync file comes from a newer Lingo OS: update this one first");
  if (!Array.isArray(body.entries)) throw new BundleError("this sync file has no changes in it");
  return body;
}

export const peers = (db: LocalDb) => setting<Record<string, Record<string, string>>>(db, PEERS, {});

/** A sync file with every change a device that has `have` lacks; or, `to` a device a file came from, what it lacks. */
export async function exportBundle(db: LocalDb, options: { to?: string | null; passphrase?: string | null } = {}) {
  let have: Record<string, string> = {};
  if (options.to) {
    const known = peers(db)[options.to];
    if (!known) throw new BundleError(`no sync file from ${options.to} has been read here yet: export everything instead`);
    have = { ...known };
  }
  const entries: Entry[] = [];
  for (;;) {
    const batch = missing(db, have, 20_000);
    entries.push(...batch.entries);
    for (const e of batch.entries) if (e.hlc > (have[e.device] ?? "")) have[e.device] = e.hlc;
    if (!batch.more) break;
  }
  return { data: await pack(device(db), versions(db), entries, options.passphrase), entries: entries.length };
}

/** Keep the packs a computer's file carries for the languages on this phone, those whose version is new here.
 * After the entries, so the suggestions find the items they score. Returns how many were kept. */
export function storePacks(db: LocalDb, packs: Bundle["packs"]): number {
  if (!packs || typeof packs !== "object") return 0;
  let kept = 0;
  const here = new Set(db.rows("SELECT code FROM languages").map((r) => String(r[0])));
  for (const [lang, made] of Object.entries(packs)) {
    if (!here.has(lang) || !made || typeof made !== "object") continue;
    const have = packVersions(db, lang);
    for (const name of PACK_NAMES) {
      const pack = made[name];
      if (!pack?.version || pack.body === undefined || have[name] === pack.version) continue;
      storePack(db, name, lang, pack.version, pack.body);
      kept++;
    }
  }
  return kept;
}

/** Merge a sync file in (oldest change first; those already here are skipped), keep any packs it carries, and
 * remember what its writer has. */
export async function importBundle(db: LocalDb, data: Uint8Array, passphrase?: string | null): Promise<ReceiveResult & { from: string; made_at: string; entries: number; packs: number }> {
  const body = await unpack(data, passphrase);
  const entries = body.entries.filter((e) => e && e.hlc).sort((a, b) => (a.hlc < b.hlc ? -1 : a.hlc > b.hlc ? 1 : 0));
  const result = receive(db, entries);
  const packs = storePacks(db, body.packs);
  if (body.device && body.device !== device(db) && body.versions && typeof body.versions === "object") {
    db.tx(() => putSetting(db, PEERS, { ...peers(db), [body.device]: body.versions }));
  }
  return { ...result, errors: result.errors.slice(0, 20), from: body.device, made_at: body.made_at, entries: entries.length, packs };
}
