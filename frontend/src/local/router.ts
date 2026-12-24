// The local API's router and shared helpers (docs/SYNC.md, phases 3 and 4): handlers register their paths here.
import { LANGUAGE_CATALOG, type CatalogEntry } from "../generated/languages.ts";
import type { Secrets } from "./ai-providers.ts";
import type { LocalDb } from "./db.ts";
import type { LookupResult } from "./dictionary.ts";
import type { Recordings } from "./shadowing.ts";

export class LocalApiError extends Error {
  readonly status: number;
  constructor(status: number, detail: string) {
    super(detail);
    this.status = status;
  }
}

/** A language's dictionary on this device, as the language catalog shows it. */
export interface DictionaryState {
  has: boolean;
  install: { id: number; status: string; progress: number; message: string; error: string | null } | null;
}

/** What the browser side provides: the dictionaries on the phone, and the clock (tests pin it). */
export interface Context {
  /** a word looked up in the phone's dictionaries (forms[0] is the lemma) */
  dictionary?: (lang: string, forms: string[], reading: string) => Promise<LookupResult> | LookupResult;
  /** the phone's dictionaries per language, and starting a language's download */
  dictionaries?: { states(): Promise<Record<string, DictionaryState>>; install(code: string): void };
  now?: () => Date;
  defaultGoalMinutes?: number;
  alone?: boolean; // the phone is used without a computer
  offline?: boolean; // the phone answers for itself: always, once a paired computer's first sync is in
  /** an item was saved on this phone (Downloads): what's saved is shown rather than fetched from the web */
  saved?: (itemId: number) => Promise<boolean>;
  /** the language's frequency list, put in place when the phone doesn't have it yet (levels need it) */
  ranks?: (lang: string) => Promise<void>;
  /** there is an internet connection; it's mobile data (background searches then wait for Wi-Fi) */
  internet?: () => boolean;
  mobileData?: () => boolean;
  /** this copy is still the one in use (not forgotten or replaced meanwhile): work in the background stops when not */
  live?: () => boolean;
  /** a computer is paired but can't be reached right now */
  unreachable?: boolean;
  /** this device's safe place for your own AI keys, and its voice recordings (sync/secret.ts) */
  secrets?: Secrets;
  recordings?: Recordings;
}

export type Query = URLSearchParams;
export type Body = Record<string, unknown> | null;
type Handler = (db: LocalDb, match: RegExpMatchArray, query: Query, body: Body, ctx: Context) => unknown;

/**
 * When the phone answers a request itself:
 *   always   whenever its copy is ready (the everyday requests: the same answer either way);
 *   offline  when it stands on its own: used alone, or paired and past its first sync (local/phone.ts), whether or not
 *            the computer is in reach. Until then the computer answers, as the phone has nothing of yours yet;
 *   alone    only when the phone is used without a computer.
 * A handler can also decline (throw NotHere): the request then goes to the computer.
 */
export type Mode = "always" | "offline" | "alone";
const routes: [string, RegExp, Handler, Mode][] = [];
export const route = (method: string, pattern: RegExp, handler: Handler, mode: Mode = "always") => {
  routes.push([method, pattern, handler, mode]);
};

/** Thrown by a handler that leaves this request to the computer. */
export class NotHere extends Error {}

export interface Where {
  alone?: boolean; // no computer paired
  offline?: boolean; // the phone answers for itself (past its first sync, or the computer is out of reach)
}

/** Whether the phone answers this request itself, here and now. */
export function handles(method: string, path: string, where: Where = {}): boolean {
  return routes.some(([m, pattern, , mode]) => m === method && pattern.test(path) && allowed(mode, where));
}

const allowed = (mode: Mode, where: Where) =>
  mode === "always" || (mode === "offline" && Boolean(where.alone || where.offline)) || (mode === "alone" && Boolean(where.alone));

export async function answer(db: LocalDb, method: string, path: string, query: Query, body: Body, ctx: Context = {}): Promise<unknown> {
  for (const [m, pattern, handler] of routes) {
    const match = path.match(pattern);
    if (m === method && match) return await handler(db, match, query, body, ctx);
  }
  throw new LocalApiError(404, "not available on the phone");
}

// ------------------------------------------------------------------------------------------------ time and helpers

export const nowOf = (ctx: Context) => (ctx.now ? ctx.now() : new Date());
export const toIso = (moment: Date) => moment.toISOString();
const pad = (n: number) => String(n).padStart(2, "0");
/** The local calendar day of a stored UTC time, as YYYY-MM-DD. */
export const localDay = (value: string | Date) => {
  const d = typeof value === "string" ? new Date(value) : value;
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};
export const localMidnight = (day: string) => {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(y, m - 1, d, 0, 0, 0, 0);
};
export const addDays = (day: string, n: number) => {
  const [y, m, d] = day.split("-").map(Number);
  return localDay(new Date(y, m - 1, d + n, 12));
};
/** Python's round(): halves go to the even neighbour. */
export function pyRound(value: number, digits = 0): number {
  if (digits < 0) {
    const step = 10 ** -digits; // to tens, hundreds…: exact for whole numbers
    return pyRound(value / step) * step;
  }
  const factor = 10 ** digits;
  const x = value * factor;
  const floor = Math.floor(x);
  const diff = x - floor;
  let rounded: number;
  if (Math.abs(diff - 0.5) < 1e-9) rounded = floor % 2 === 0 ? floor : floor + 1;
  else rounded = Math.round(x);
  return rounded / factor;
}
export const minutes = (seconds: number) => pyRound(seconds / 60);
export const hours = (seconds: number, digits = 1) => pyRound(seconds / 3600, digits);

export const catalog = new Map<string, CatalogEntry>(LANGUAGE_CATALOG.map((l) => [l.code, l]));

export function setting<T>(db: LocalDb, key: string, fallback: T): T {
  const raw = db.value<string>("SELECT value_json FROM app_settings WHERE key = ?", [key]);
  if (raw === null) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function putSetting(db: LocalDb, key: string, value: unknown): void {
  db.run(
    "INSERT INTO app_settings (key, value_json, updated_at) VALUES (?, ?, strftime('%Y-%m-%dT%H:%M:%fZ','now')) " +
      "ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at",
    [key, pyJson(value, false)], // written as the computer writes it
  );
}

export function addedCodes(db: LocalDb): string[] {
  return db
    .all<{ code: string }>("SELECT code FROM languages WHERE enabled = 1 ORDER BY position, rowid")
    .map((r) => r.code)
    .filter((code) => catalog.has(code));
}

export function requireLanguage(db: LocalDb, code: string | null): string {
  if (!code || db.value("SELECT 1 FROM languages WHERE code = ? AND enabled = 1", [code]) === null) {
    throw new LocalApiError(404, `unknown language '${code}'`);
  }
  return code;
}

export const int = (value: string | null, fallback: number, lo: number, hi: number) => {
  const n = value === null || value === "" ? fallback : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(lo, Math.min(hi, Math.trunc(n)));
};

/** JSON written as Python's json.dumps writes it (", " and ": "; `ascii`: other characters as \u escapes). */
export function pyJson(value: unknown, ascii = true): string {
  const text = JSON.stringify(value).replace(/"(?:[^"\\]|\\.)*"|[,:]/g, (token) => (token === "," ? ", " : token === ":" ? ": " : token));
  return ascii ? text.replace(/[\u0080-￿]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`) : text;
}
