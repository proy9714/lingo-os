// A paired phone's uploads go through the encrypted channel as a message (src/sync/upload.ts); the computer's listener
// turns it back into a multipart form (backend/tests/test_sync_hub.py checks that side).
import assert from "node:assert/strict";
import { test } from "node:test";

import { b64e, toBase64 } from "../src/sync/crypto.ts";
import { formMessage, UploadTooBig } from "../src/sync/upload.ts";

const random = (n: number) => {
  const bytes = new Uint8Array(n);
  for (let i = 0; i < n; i += 65536) crypto.getRandomValues(bytes.subarray(i, Math.min(n, i + 65536)));
  return bytes;
};

test("a form becomes a message with its fields and the file's exact bytes", async () => {
  const bytes = random(100_001); // several blocks of the encoder, and a length that needs padding
  const form = new FormData();
  form.append("lang", "de");
  form.append("file", new File([bytes], "Buch.epub", { type: "application/epub+zip" }));
  const message = await formMessage(form, 1024 * 1024);
  assert.deepEqual(message.fields, { lang: "de" });
  assert.deepEqual([message.files.file.name, message.files.file.type], ["Buch.epub", "application/epub+zip"]);
  assert.deepEqual(new Uint8Array(Buffer.from(message.files.file.b64, "base64")), bytes);
  assert.equal(message.files.file.b64, Buffer.from(bytes).toString("base64"));
});

test("a recording without a type or name still goes, and a file over the limit is refused before it's read", async () => {
  const form = new FormData();
  form.append("audio", new Blob([random(10)]));
  form.append("heard", "Hallo");
  const message = await formMessage(form, 1024);
  assert.equal(message.files.audio.type, "application/octet-stream");
  assert.ok(message.files.audio.name);
  const big = new FormData();
  big.append("file", new File([random(2048)], "big.zip"));
  await assert.rejects(formMessage(big, 1024), UploadTooBig);
});

test("the faster encoder gives the same envelopes as before", () => {
  const bytes = random(70_000);
  assert.equal(toBase64(bytes), Buffer.from(bytes).toString("base64"));
  assert.equal(b64e(bytes), Buffer.from(bytes).toString("base64url"));
});
