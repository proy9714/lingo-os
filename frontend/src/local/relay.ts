// A sync account on the phone (docs/SYNC.md, phase 7): the same keys from the same name and passphrase as the
// computer (backend/app/sync/accounts.py), and the same steps (backend/app/sync/relay.py): read the blobs stored since
// the last sync, then store one with what the relay lacks. The relay can't read them; the passphrase never leaves
// the phone, and only the keys made from it are kept (in the phone's own settings, never synced).
import { b64d, b64e } from "../sync/crypto.ts";
import { device, missing, receive, versions, type Entry } from "./changelog.ts";
import type { LocalDb } from "./db.ts";
import { putSetting, setting } from "./router.ts";

const ROUNDS = 210_000;
const ACCOUNT = "sync.relay";
const STATE = "sync.relay.state";
const LAST = "sync.relay.last";
const PER_BLOB = 20_000;
const encoder = new TextEncoder();

export class RelayError extends Error {}

export interface RelayLast {
  at: string;
  ok: boolean;
  applied?: number;
  sent?: number;
  error?: string;
}

export interface Keys {
  account: string;
  auth: Uint8Array<ArrayBuffer>;
  enc: Uint8Array<ArrayBuffer>;
}

interface Stored {
  url: string;
  name: string;
  account: string;
  auth: string;
  enc: string;
}

interface State {
  account: string;
  url: string;
  after: number;
  versions: Record<string, string>;
}

export const normalise = (name: string) => name.trim().toLowerCase().normalize("NFC");

const hex = (bytes: ArrayBuffer) => Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");

export async function deriveKeys(name: string, passphrase: string): Promise<Keys> {
  const who = normalise(name);
  if (!who || !passphrase) throw new RelayError("an account name and a passphrase are needed");
  if (passphrase.length < 8) throw new RelayError("use a passphrase of at least 8 characters");
  const base = await crypto.subtle.importKey("raw", encoder.encode(passphrase), "PBKDF2", false, ["deriveBits"]);
  const master = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: encoder.encode("lingo-relay|" + who), iterations: ROUNDS }, base, 256);
  const hkdf = await crypto.subtle.importKey("raw", master, "HKDF", false, ["deriveBits"]);
  const expand = async (info: string) =>
    new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(32), info: encoder.encode(info) }, hkdf, 256));
  return {
    account: hex(await crypto.subtle.digest("SHA-256", encoder.encode("lingo-relay-account|" + who))),
    auth: await expand("lingo-relay auth"),
    enc: await expand("lingo-relay enc"),
  };
}

const token = (keys: Keys) => `${keys.account}.${b64e(keys.auth)}`;
const aad = (keys: Keys) => encoder.encode("lingo-relay|" + keys.account);

async function through(bytes: Uint8Array, stream: CompressionStream | DecompressionStream): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await new Response(new Blob([bytes as Uint8Array<ArrayBuffer>]).stream().pipeThrough(stream)).arrayBuffer());
}

export async function seal(keys: Keys, body: unknown): Promise<Uint8Array<ArrayBuffer>> {
  const raw = await through(encoder.encode(JSON.stringify(body)), new CompressionStream("gzip"));
  const key = await crypto.subtle.importKey("raw", keys.enc, "AES-GCM", false, ["encrypt"]);
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce, additionalData: aad(keys) }, key, raw));
  const out = new Uint8Array(12 + sealed.length);
  out.set(nonce);
  out.set(sealed, 12);
  return out;
}

export async function openBlob(keys: Keys, blob: Uint8Array<ArrayBuffer>): Promise<{ entries?: Entry[] }> {
  const key = await crypto.subtle.importKey("raw", keys.enc, "AES-GCM", false, ["decrypt"]);
  let raw: Uint8Array;
  try {
    raw = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: blob.slice(0, 12), additionalData: aad(keys) }, key, blob.slice(12)));
  } catch {
    throw new RelayError("a stored change can't be opened with this passphrase");
  }
  return JSON.parse(new TextDecoder().decode(await through(raw, new DecompressionStream("gzip"))));
}

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

export class Relay {
  readonly base: string;
  readonly keys: Keys;
  private readonly fetchFn: Fetch;

  constructor(url: string, keys: Keys, fetchFn: Fetch = (u, i) => fetch(u, i)) {
    this.base = url.replace(/\/+$/, "") + "/relay/v1";
    this.keys = keys;
    this.fetchFn = fetchFn;
  }

  async call<T>(method: string, path: string, body?: Uint8Array<ArrayBuffer>, headers: Record<string, string> = {}): Promise<T> {
    let response: Response;
    try {
      response = await this.fetchFn(this.base + path, { method, body, headers: { Authorization: `Bearer ${token(this.keys)}`, ...headers } });
    } catch {
      throw new RelayError("can't reach the relay");
    }
    const text = await response.text();
    if (!response.ok) {
      let detail: unknown = null;
      try {
        detail = JSON.parse(text).detail;
      } catch {
        // not JSON
      }
      throw new RelayError(typeof detail === "string" ? detail : `the relay answered ${response.status}`);
    }
    return (text ? JSON.parse(text) : null) as T;
  }

  signIn(invite?: string | null) {
    return this.call<{ created: boolean }>("POST", "/accounts", undefined, invite ? { "X-Relay-Invite": invite } : {});
  }

  async blobs(after: number): Promise<{ blobs: [number, Uint8Array<ArrayBuffer>][]; more: boolean }> {
    const page = await this.call<{ blobs: { seq: number; data: string }[]; more: boolean }>("GET", `/blobs?after=${after}&limit=50`);
    return { blobs: page.blobs.map((b) => [b.seq, b64d(b.data)]), more: page.more };
  }

  async store(blob: Uint8Array<ArrayBuffer>): Promise<number> {
    return (await this.call<{ seq: number }>("POST", "/blobs", blob, { "Content-Type": "application/octet-stream" })).seq;
  }

  delete() {
    return this.call<{ deleted: boolean }>("DELETE", "/accounts");
  }
}

const carried = (entries: Entry[], base: Record<string, string>) => {
  const out = { ...base };
  for (const e of entries) if (e.hlc > (out[e.device] ?? "")) out[e.device] = e.hlc;
  return out;
};

/** One sync with the relay: read what's new there, then store what it lacks. */
export async function syncWith(db: LocalDb, relay: Relay) {
  let state = setting<State | null>(db, STATE, null);
  if (!state || state.account !== relay.keys.account || state.url !== relay.base) state = { account: relay.keys.account, url: relay.base, after: 0, versions: {} };
  const entries: Entry[] = [];
  let blobs = 0;
  for (;;) {
    const page = await relay.blobs(state.after);
    for (const [seq, blob] of page.blobs) {
      const got = ((await openBlob(relay.keys, blob)).entries ?? []).filter((e) => e && e.hlc);
      entries.push(...got);
      state.versions = carried(got, state.versions);
      state.after = seq;
      blobs += 1;
    }
    if (!page.more || !page.blobs.length) break;
  }
  entries.sort((a, b) => (a.hlc < b.hlc ? -1 : a.hlc > b.hlc ? 1 : 0));
  const received = entries.length ? receive(db, entries) : { applied: 0, duplicates: 0, skipped: 0, errors: [] };
  let sent = 0;
  for (;;) {
    const batch = missing(db, state.versions, PER_BLOB);
    if (!batch.entries.length) break;
    const body = { format: "lingo-changes", version: 1, device: device(db), made_at: new Date().toISOString().replace(/\.\d+Z$/, "Z"), versions: versions(db), entries: batch.entries };
    const seq = await relay.store(await seal(relay.keys, body));
    if (seq === state.after + 1) state.after = seq; // nobody stored one meanwhile: no need to read our own back
    state.versions = carried(batch.entries, state.versions);
    sent += batch.entries.length;
    if (!batch.more) break;
  }
  const done = state;
  db.tx(() => putSetting(db, STATE, done));
  return { read_blobs: blobs, received: entries.length, applied: received.applied, duplicates: received.duplicates, errors: received.errors.slice(0, 20), sent };
}

// ------------------------------------------------------------------------------------------------ as the app uses it

export async function signIn(db: LocalDb, url: string, name: string, passphrase: string, invite?: string | null, fetchFn?: Fetch) {
  if (!/^https?:\/\//.test(url)) throw new RelayError("the relay's address starts with https://");
  const keys = await deriveKeys(name, passphrase);
  const answer = await new Relay(url, keys, fetchFn).signIn(invite);
  const stored: Stored = { url: url.replace(/\/+$/, ""), name: name.trim(), account: keys.account, auth: b64e(keys.auth), enc: b64e(keys.enc) };
  db.tx(() => putSetting(db, ACCOUNT, stored));
  return { ...relayStatus(db), created: answer.created };
}

export function relayStatus(db: LocalDb) {
  const account = setting<Stored | null>(db, ACCOUNT, null);
  return { signed_in: Boolean(account), url: account?.url ?? null, name: account?.name ?? null, last: setting<RelayLast | null>(db, LAST, null) };
}

export function configured(db: LocalDb, fetchFn?: Fetch): Relay | null {
  const account = setting<Stored | null>(db, ACCOUNT, null);
  return account ? new Relay(account.url, { account: account.account, auth: b64d(account.auth), enc: b64d(account.enc) }, fetchFn) : null;
}

/** Sync with the account the phone is signed in to, if any, and note how it went. */
export async function syncConfigured(db: LocalDb, fetchFn?: Fetch) {
  const relay = configured(db, fetchFn);
  if (!relay) return null;
  const at = new Date().toISOString().replace(/\.\d+Z$/, "Z");
  try {
    const result = await syncWith(db, relay);
    db.tx(() => putSetting(db, LAST, { at, ok: true, applied: result.applied, sent: result.sent }));
    return result;
  } catch (error) {
    db.tx(() => putSetting(db, LAST, { at, ok: false, error: (error as Error).message }));
    throw error;
  }
}

export async function signOut(db: LocalDb, deleteAccount = false) {
  if (deleteAccount) await configured(db)?.delete();
  db.tx(() => {
    for (const key of [ACCOUNT, STATE, LAST]) db.run("DELETE FROM app_settings WHERE key = ?", [key]);
  });
  return relayStatus(db);
}
