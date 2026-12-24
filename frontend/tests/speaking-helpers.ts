// A made-up safe place and AI provider for the tests: nothing here ever reaches the network.
import { originOf, SecretError, type SecretRequest, type Secrets } from "../src/local/ai-providers.ts";
import { answer } from "../src/local/api.ts";
import type { LocalDb } from "../src/local/db.ts";
import type { Recordings } from "../src/local/shadowing.ts";

export const KEY = "test-0123456789-secret";

export type Asked = SecretRequest & { json: Record<string, unknown> };

export function fakeSecrets(reply: (asked: Asked) => { status?: number; body?: unknown; lines?: unknown[] }, secure = true) {
  const kept = new Map<string, { value: string; origin: string }>();
  const asked: Asked[] = [];
  const secrets: Secrets = {
    secure,
    keys: async () => Object.fromEntries([...kept].map(([name, k]) => [name, { hint: `…${k.value.slice(-4)}`, origin: k.origin }])),
    set: async (name, value, url) => void kept.set(name, { value, origin: originOf(url) }),
    remove: async (name) => void kept.delete(name),
    async request(request) {
      if (request.name && !kept.has(request.name)) throw new SecretError("nokey", "no key");
      const one = { ...request, json: request.body ? (JSON.parse(request.body) as Record<string, unknown>) : {} };
      asked.push(one);
      const { status = 200, body = "", lines } = reply(one);
      if (request.onLine && status === 200) for (const line of lines ?? []) request.onLine(`data: ${JSON.stringify(line)}`);
      return { status, body: typeof body === "string" ? body : JSON.stringify(body) };
    },
  };
  return { secrets, asked, kept };
}

export function fakeRecordings() {
  const files = new Map<string, { audio: Blob; at: number }>();
  let clock = 0;
  const recordings: Recordings = {
    put: async (name, audio) => void files.set(name, { audio, at: ++clock }),
    get: async (name) => files.get(name)?.audio ?? null,
    remove: async (name) => void files.delete(name),
    list: async () => [...files].map(([name, f]) => ({ name, size: f.audio.size, at: f.at })),
  };
  return { recordings, files };
}

export const call = (db: LocalDb, method: string, path: string, body: Record<string, unknown> | null = null, ctx = {}) => {
  const url = new URL(path, "http://phone");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return answer(db, method, url.pathname, url.searchParams, body, ctx) as Promise<any>;
};

/** Everything the database holds, as text: to look for what must never be in it. */
export const dump = (db: LocalDb) =>
  JSON.stringify(
    db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'").map(({ name }) => db.all(`SELECT * FROM "${name}"`)),
  );
