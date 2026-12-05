// A sync account on the phone (docs/SYNC.md, phase 7), against a relay kept in memory here;
// backend/tests/test_sync_relay.py syncs the phone with the computer through the real one.
import assert from "node:assert/strict";
import { test } from "node:test";

import { answer } from "../src/local/api.ts";
import { snapshot } from "../src/local/changelog.ts";
import type { LocalDb } from "../src/local/db.ts";
import { deriveKeys, openBlob, relayStatus, seal, signIn, signOut, syncConfigured, type Fetch } from "../src/local/relay.ts";
import { addGerman, phone } from "./helpers.ts";

/** What the relay does: accounts by token, blobs in order. It only ever sees bytes it can't read. */
function memoryRelay() {
  const accounts = new Map<string, string>();
  const blobs = new Map<string, Uint8Array[]>();
  const seen: Uint8Array[] = [];
  const fetchFn: Fetch = async (url, init) => {
    const { pathname, searchParams } = new URL(url);
    const [account, auth] = String((init.headers as Record<string, string>).Authorization).slice(7).split(".");
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    if (pathname.endsWith("/accounts") && init.method === "POST") {
      if (accounts.has(account) && accounts.get(account) !== auth) return json({ detail: "this account exists, with another passphrase" }, 401);
      const created = !accounts.has(account);
      accounts.set(account, auth);
      return json({ created });
    }
    if (accounts.get(account) !== auth) return json({ detail: "unknown account or wrong passphrase" }, 401);
    const list = blobs.get(account) ?? [];
    blobs.set(account, list);
    if (init.method === "POST") {
      const data = new Uint8Array(init.body as Uint8Array);
      list.push(data);
      seen.push(data);
      return json({ seq: list.length });
    }
    const after = Number(searchParams.get("after"));
    return json({ blobs: list.slice(after).map((data, i) => ({ seq: after + i + 1, data: Buffer.from(data).toString("base64url") })), more: false });
  };
  return { fetchFn, seen };
}

const status = (db: LocalDb, lemma: string, value: string) =>
  answer(db, "POST", "/api/vocab/status", new URLSearchParams(), { lang: "de", lemma, status: value });

test("two phones sync through a relay that only ever sees sealed bytes", async () => {
  const relay = memoryRelay();
  const a = phone("PHONEA");
  const b = phone("PHONEB");
  addGerman(a);
  await status(a, "Haus", "learning");
  assert.equal((await signIn(a, "https://relay.test", "Ana", "lange Passphrase", null, relay.fetchFn)).created, true);
  await assert.rejects(signIn(b, "https://relay.test", "ana", "falsche Passphrase", null, relay.fetchFn), /another passphrase/);
  assert.equal((await signIn(b, "https://relay.test", " ANA ", "lange Passphrase", null, relay.fetchFn)).created, false);

  assert.ok((await syncConfigured(a, relay.fetchFn))!.sent > 0);
  assert.equal((await syncConfigured(a, relay.fetchFn))!.read_blobs, 0, "its own blob isn't read back");
  assert.ok((await syncConfigured(b, relay.fetchFn))!.applied > 0);
  await status(b, "Haus", "known");
  await syncConfigured(b, relay.fetchFn);
  await syncConfigured(a, relay.fetchFn);
  assert.deepEqual(snapshot(a), snapshot(b));
  assert.equal(relayStatus(a).last?.ok, true);
  for (const bytes of relay.seen) assert.ok(!Buffer.from(bytes).toString("latin1").includes("Haus"));

  const keys = await deriveKeys("ana", "lange Passphrase");
  assert.deepEqual(await openBlob(keys, await seal(keys, { entries: [] })), { entries: [] });
  await assert.rejects(openBlob(await deriveKeys("ana", "andere Passphrase"), await seal(keys, {})), /can't be opened/);
  assert.equal((await signOut(a)).signed_in, false);
  assert.equal(await syncConfigured(a, relay.fetchFn), null);
});
