// This device's own safe place (docs/PEERS.md): your AI keys and your voice recordings. In the Android app that's the
// Secret plugin (android/.../SecretPlugin.java): keys are encrypted with Android's Keystore, never come back to the web
// side, and like the recordings are left out of Android's cloud backup. A browser has no such place for a key, so there
// it says no; recordings go to the browser's own storage.
import { Capacitor, type PluginListenerHandle, registerPlugin } from "@capacitor/core";

import { SecretError, type Secrets } from "../local/ai-providers.ts";
import type { Recordings } from "../local/shadowing.ts";
import { base64 } from "./folder";
import { isNativeApp } from "./remote";

interface SecretPlugin {
  set(options: { name: string; value: string; origin: string }): Promise<{ hint: string }>;
  list(): Promise<{ keys: Record<string, { hint: string; origin: string }> }>;
  remove(options: { name: string }): Promise<void>;
  request(options: {
    id: string; name?: string; url: string; headers: Record<string, string>; body?: string; timeoutMs: number; stream: boolean;
  }): Promise<{ status: number; body: string }>;
  cancel(options: { id: string }): Promise<void>;
  putFile(options: { name: string; data: string }): Promise<void>;
  getFile(options: { name: string }): Promise<{ data?: string }>;
  removeFile(options: { name: string }): Promise<void>;
  files(): Promise<{ files: { name: string; size: number; at: number }[] }>;
  addListener(event: "line", heard: (event: { id: string; line: string }) => void): Promise<PluginListenerHandle>;
}

const Native = registerPlugin<SecretPlugin>("Secret");

const failed = (error: unknown): SecretError => {
  if (error instanceof SecretError) return error;
  const { code, message } = (error ?? {}) as { code?: string; message?: string };
  return new SecretError(code || "network", message || "it didn't work");
};

/** Capacitor's debug builds write each plugin call to the log: not one that carries a key. */
async function unlogged<T>(work: () => Promise<T>): Promise<T> {
  const bridge = Capacitor as unknown as { isLoggingEnabled?: boolean };
  const was = bridge.isLoggingEnabled;
  bridge.isLoggingEnabled = false;
  try {
    return await work();
  } finally {
    bridge.isLoggingEnabled = was;
  }
}

/** Ends the wait for good: a line that keeps dripping in would otherwise never end. */
function within<T>(work: Promise<T>, ms: number, stop: () => void): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => {
      stop();
      reject(new SecretError("timeout", "no answer in time"));
    }, ms);
    work.then(resolve, reject).finally(() => window.clearTimeout(timer));
  });
}

const STREAM_MS = 110_000; // a reply that is being written may take longer than its first word

const nativeSecrets: Secrets = {
  secure: true,
  keys: async () => (await Native.list()).keys,
  async set(name, value, url) {
    try {
      await unlogged(() => Native.set({ name, value, origin: url }));
    } catch (error) {
      throw failed(error);
    }
  },
  async remove(name) {
    try {
      await Native.remove({ name });
    } catch (error) {
      throw failed(error);
    }
  },
  async request({ onLine, ...request }) {
    const id = crypto.randomUUID();
    const lines = onLine ? await Native.addListener("line", (event) => event.id === id && onLine(event.line)) : null;
    try {
      return await within(Native.request({ ...request, id, stream: Boolean(onLine) }), onLine ? STREAM_MS : request.timeoutMs + 5_000, () => void Native.cancel({ id }));
    } catch (error) {
      throw failed(error);
    } finally {
      void lines?.remove();
    }
  },
};

/** In a browser: only what needs no key (a server of your own at home, if it lets a browser in). */
const browserSecrets: Secrets = {
  secure: false,
  keys: () => Promise.resolve({}),
  set: () => Promise.reject(new SecretError("storage", "a browser can't keep a key safely")),
  remove: () => Promise.resolve(),
  async request({ name, url, headers, body, timeoutMs, onLine }) {
    if (name) throw new SecretError("nokey", "no key saved");
    const stop = new AbortController();
    const work = (async () => {
      const response = await fetch(url, { method: body === undefined ? "GET" : "POST", headers, body, signal: stop.signal, credentials: "omit", redirect: "error" });
      if (!onLine || !response.ok || !response.body) return { status: response.status, body: await response.text() };
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let rest = "";
      for (;;) {
        const { value, done } = await reader.read();
        const parts = (rest + (value ?? "")).split(/\r?\n/);
        rest = done ? "" : (parts.pop() ?? "");
        parts.filter(Boolean).forEach(onLine);
        if (done) return { status: response.status, body: "" };
      }
    })();
    try {
      return await within(work, onLine ? STREAM_MS : timeoutMs, () => stop.abort());
    } catch (error) {
      throw error instanceof SecretError ? error : new SecretError("network", "no connection");
    }
  },
};

// ------------------------------------------------------------------------------------------------ recordings

const AUDIO: Record<string, string> = { webm: "audio/webm", ogg: "audio/ogg", m4a: "audio/mp4", mp3: "audio/mpeg", wav: "audio/wav" };

const nativeRecordings: Recordings = {
  put: async (name, audio) => Native.putFile({ name, data: base64(new Uint8Array(await audio.arrayBuffer())) }),
  async get(name) {
    const { data } = await Native.getFile({ name });
    if (!data) return null;
    const binary = atob(data);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new Blob([bytes], { type: AUDIO[name.split(".").pop() ?? ""] ?? "audio/webm" });
  },
  remove: (name) => Native.removeFile({ name }),
  list: async () => (await Native.files()).files,
};

const STORE = "recordings";

/** One request to this browser's database of recordings. */
function stored<T>(mode: IDBTransactionMode, ask: (store: IDBObjectStore) => IDBRequest): Promise<T> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open("lingo-recordings", 1);
    open.onupgradeneeded = () => open.result.createObjectStore(STORE, { keyPath: "name" });
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const transaction = db.transaction(STORE, mode);
      const request = ask(transaction.objectStore(STORE));
      transaction.oncomplete = () => {
        db.close();
        resolve(request.result as T);
      };
      transaction.onabort = transaction.onerror = () => {
        db.close();
        reject(transaction.error);
      };
    };
  });
}

type Kept = { name: string; at: number; audio: Blob };

const browserRecordings: Recordings = {
  put: async (name, audio) => void (await stored("readwrite", (s) => s.put({ name, at: Date.now(), audio } satisfies Kept))),
  get: async (name) => (await stored<Kept | undefined>("readonly", (s) => s.get(name)))?.audio ?? null,
  remove: async (name) => void (await stored("readwrite", (s) => s.delete(name))),
  list: async () => (await stored<Kept[]>("readonly", (s) => s.getAll())).map(({ name, at, audio }) => ({ name, at, size: audio.size })),
};

export const secrets: Secrets = isNativeApp() ? nativeSecrets : browserSecrets;
export const recordings: Recordings = isNativeApp() ? nativeRecordings : browserRecordings;
