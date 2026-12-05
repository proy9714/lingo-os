// Sync files on the phone (docs/SYNC.md, phase 6); backend/tests/test_sync_files.py checks the computer reads them.
import assert from "node:assert/strict";
import { test } from "node:test";

import { answer } from "../src/local/api.ts";
import { BundleError, exportBundle, importBundle, isEncrypted, peers, unpack } from "../src/local/bundle.ts";
import { snapshot } from "../src/local/changelog.ts";
import type { LocalDb } from "../src/local/db.ts";
import { addGerman, phone } from "./helpers.ts";

const status = (db: LocalDb, lemma: string, value: string) =>
  answer(db, "POST", "/api/vocab/status", new URLSearchParams(), { lang: "de", lemma, status: value });

test("two phones that never meet end up the same through sync files, protected or not", async () => {
  const a = phone("PHONEA");
  const b = phone("PHONEB");
  addGerman(a);
  await status(a, "Haus", "learning");

  const first = await exportBundle(a);
  assert.equal(first.data[0], 0x1f); // gzip
  const read = await importBundle(b, first.data);
  assert.equal(read.from, "PHONEA");
  assert.equal(read.applied, first.entries);
  assert.equal((await importBundle(b, first.data)).applied, 0); // opening it twice changes nothing
  assert.ok(peers(b).PHONEA);

  await status(b, "Haus", "known");
  await assert.rejects(exportBundle(b, { to: "NOBODY" }), BundleError);
  const reply = await exportBundle(b, { to: "PHONEA", passphrase: "Brücke 7" });
  assert.ok(isEncrypted(reply.data) && !new TextDecoder().decode(reply.data).includes("Haus"));
  assert.ok(reply.entries < read.applied, "a reply carries only what the other lacks");
  await assert.rejects(importBundle(a, reply.data), /protected/);
  await assert.rejects(importBundle(a, reply.data, "Brücke 8"), /wrong passphrase/);
  assert.equal((await importBundle(a, reply.data, "Brücke 7")).errors.length, 0);
  assert.deepEqual(snapshot(a), snapshot(b));
  await assert.rejects(unpack(new TextEncoder().encode("hello")), BundleError);
});
