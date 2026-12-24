// The app's side of the language store (langstore.worker.ts, docs/PEERS.md phase A): look words up in the
// dictionaries kept on this device, and download a language's dictionary (the same file the computer uses,
// backend/app/languages/registry.py) with its progress. Light on purpose: the worker loads SQLite only when it's needed.
import { LANGUAGE_CATALOG } from "../generated/languages.ts";
import type { InstalledDictionary, LookupResult } from "./dictionary.ts";
import type { Reply, Request, TextsAsk } from "./langstore.worker.ts";
import type { Texts } from "./textstore.ts";

type Ask = Request extends infer R ? (R extends unknown ? Omit<R, "id"> : never) : never;

let worker: Worker | null = null;
let next = 1;
const waiting = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void; progress?: (p: number, m: string) => void }>();

/** Whether this browser may keep dictionaries on the device: workers and a private file system (the worker checks
 * the rest, which only a worker can see: opening those files for SQLite). */
export function storeSupported(): boolean {
  return typeof Worker !== "undefined" && typeof navigator !== "undefined" && typeof navigator.storage?.getDirectory === "function";
}

function ask<T>(request: Ask, transfer: Transferable[] = [], progress?: (p: number, m: string) => void): Promise<T> {
  if (!worker) {
    const started = new Worker(new URL("./langstore.worker.ts", import.meta.url), { type: "module", name: "lingo-languages" });
    started.onmessage = (event: MessageEvent<Reply>) => {
      const reply = event.data;
      const job = waiting.get(reply.id);
      if (!job) return;
      if ("progress" in reply) return job.progress?.(reply.progress, reply.message);
      waiting.delete(reply.id);
      if (reply.ok) job.resolve(reply.result);
      else job.reject(new Error(reply.error));
    };
    started.onerror = (event) => {
      const error = new Error(event.message || "The dictionaries on this device couldn't be opened.");
      for (const job of waiting.values()) job.reject(error);
      waiting.clear();
      started.terminate();
      worker = null;
    };
    worker = started;
  }
  const id = next++;
  return new Promise<T>((resolve, reject) => {
    // listing and looking up are quick: one that never answers must not leave a word loading for good
    const quick = request.op === "list" || request.op === "lookup";
    const timer = quick ? setTimeout(() => waiting.delete(id) && reject(new Error("the dictionaries didn't answer")), 20_000) : undefined;
    const settled = () => clearTimeout(timer);
    waiting.set(id, {
      resolve: (value) => (settled(), resolve(value as T)),
      reject: (error) => (settled(), reject(error)),
      progress,
    });
    worker!.postMessage({ ...request, id }, transfer);
  });
}

// ------------------------------------------------------------------------------------------------ texts (textstore.ts)

const askTexts = <T>(what: TextsAsk): Promise<T> =>
  ask<T>({ op: "texts", ask: what }).catch((error: unknown) => {
    throw new Error(explain(error, false));
  });

const onDisk: Texts = {
  list: () => askTexts({ do: "list" }),
  put: (gid, version, kept, chunks) => askTexts({ do: "put", gid, version, kept, chunks }),
  read: (gid) => askTexts({ do: "read", gid }),
  drop: (gids) => askTexts({ do: "drop", gids }),
  search: (request) => askTexts({ do: "search", request }),
};

let chosen: Texts | null | undefined;
/** The texts on this device's disk; null where the browser can't keep any (they're then in the database). */
export const texts = (): Texts | null => (chosen !== undefined ? chosen : storeSupported() ? onDisk : null);
/** Another store (the tests' own); undefined: the device's again. */
export const setTexts = (other: Texts | null | undefined): void => {
  chosen = other;
};

// ------------------------------------------------------------------------------------------------ what's here

let listed: Promise<InstalledDictionary[]> | null = null;

/** The dictionaries on this device (none where the browser can't keep them). */
export function installed(): Promise<InstalledDictionary[]> {
  if (!storeSupported()) return Promise.resolve([]);
  listed ??= ask<InstalledDictionary[]>({ op: "list" }).catch((error: unknown) => {
    listed = null;
    throw new Error(explain(error, false));
  });
  return listed;
}

/** A word looked up in this device's dictionaries; null if it has none for the language (or can't open them). */
export async function lookupHere(lang: string, forms: string[], reading: string): Promise<LookupResult | null> {
  try {
    if (!(await installed()).some((d) => d.language === lang)) return null;
    return await ask<LookupResult>({ op: "lookup", lang, forms, reading });
  } catch {
    return null;
  }
}

// ------------------------------------------------------------------------------------------------ downloading

export interface InstallState {
  id: number;
  status: "running" | "failed" | "done";
  progress: number;
  message: string;
  error: string | null;
}

const installs = new Map<string, InstallState>();
const running = new Map<string, Promise<void>>();
const listeners = new Set<() => void>();
let installIds = 0;
let version = 0;

const changed = () => {
  version++;
  for (const listener of listeners) listener();
};

/** For React's useSyncExternalStore: call `listener` whenever a download moves on or the dictionaries change. */
export function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
export const storeVersion = () => version;
export const installState = (code: string): InstallState | null => installs.get(code) ?? null;

const set = (code: string, patch: Partial<InstallState>) => {
  installs.set(code, { ...installs.get(code)!, ...patch });
  changed();
};

const MB = 1_000_000;

/** A file's bytes, with progress (0–1) as they arrive. In the Android app the download goes through the phone's own
 * network code (CapacitorHttp), so files from sites that don't allow web pages to fetch them (GitHub's) arrive too. */
async function download(url: string, sizeMb: number, progress: (fraction: number, got: number) => void): Promise<ArrayBuffer> {
  const response = await fetch(url);
  if (!response.ok || !response.body) throw new Error(`the server said ${response.status}`);
  const length = Number(response.headers.get("Content-Length")) || 0;
  const expected = length || sizeMb * MB;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let got = 0;
  for (;;) {
    // a connection that goes quiet half-way: stop and say so, rather than a bar that never moves again
    let idle: ReturnType<typeof setTimeout> | undefined;
    const quiet = new Promise<never>((_, reject) => (idle = setTimeout(() => reject(new TypeError("network: no answer")), 45_000)));
    const { done, value } = await Promise.race([reader.read(), quiet]).finally(() => clearTimeout(idle));
    if (done) break;
    chunks.push(value);
    got += value.length;
    progress(Math.min(1, got / expected), got);
  }
  const out = new Uint8Array(got);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out.buffer;
}

function explain(error: unknown, downloading: boolean, file = "the dictionary file"): string {
  const message = error instanceof Error ? error.message : String(error);
  if (/full|quota/i.test(message)) return "there isn't enough space on this device";
  if (downloading && (error instanceof TypeError || /fetch|network/i.test(message))) {
    return `couldn't download it. Check the connection, or download ${file} yourself and choose it here`;
  }
  if (/access handle|NoModificationAllowed|locked|in use/i.test(message)) {
    return "Lingo OS is open in another tab, which is using the dictionaries: close it and try again";
  }
  return message;
}

/**
 * Get a language's dictionary onto this device: downloaded (or from a file you chose), then imported in the worker.
 * Runs in the background; its progress is in installState(code). A second call while it runs joins it.
 */
export function installDictionary(code: string, file?: File): Promise<void> {
  const spec = LANGUAGE_CATALOG.find((s) => s.code === code);
  if (!spec) return Promise.reject(new Error(`Lingo OS doesn't know the language '${code}'.`));
  const already = running.get(code);
  if (already) return already;
  const job = (async () => {
    installs.set(code, { id: ++installIds, status: "running", progress: 0, message: "Starting the download…", error: null });
    changed();
    let downloading = !file;
    try {
      if (!storeSupported()) throw new Error("this browser can't keep dictionaries on the device");
      // ask the browser not to clear the dictionaries when space runs low (the Android app keeps them anyway)
      void navigator.storage?.persist?.().catch(() => undefined);
      const bytes = file
        ? await file.arrayBuffer()
        : await download(spec.dictionary.url, spec.dictionary.size_mb, (fraction, got) =>
            set(code, { progress: 0.5 * fraction, message: `Downloading the dictionary (${Math.round(got / MB)} of ${spec.dictionary.size_mb} MB)` }),
          );
      downloading = false;
      set(code, { progress: 0.5, message: "Adding the dictionary…" });
      await ask({ op: "install", lang: code, source: file?.name ?? spec.dictionary.file, bytes }, [bytes], (p, message) =>
        set(code, { progress: 0.5 + 0.5 * p, message }),
      );
      listed = null;
      set(code, { status: "done", progress: 1, message: "Ready", error: null });
    } catch (error) {
      set(code, { status: "failed", error: explain(error, downloading, spec.dictionary.file) });
    } finally {
      running.delete(code);
    }
  })();
  running.set(code, job);
  return job;
}

/** Remove a language's dictionaries from this device. */
export async function removeDictionary(code: string): Promise<void> {
  await ask({ op: "remove", lang: code });
  listed = null;
  installs.delete(code);
  changed();
}

/** Per language, for the catalog: whether its dictionary is here, and its download if one is under way. */
export async function dictionaryStates(): Promise<Record<string, { has: boolean; install: InstallState | null }>> {
  const here = new Set((await installed().catch(() => [])).map((d) => d.language));
  return Object.fromEntries(LANGUAGE_CATALOG.map((s) => [s.code, { has: here.has(s.code), install: installs.get(s.code) ?? null }]));
}
