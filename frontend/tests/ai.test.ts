// The phone's own AI: keys, providers, explanations. A fake provider answers; nothing is sent anywhere.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { addressProblem, isPrivateHost, redact } from "../src/local/ai-providers.ts";
import { conform, fill, parseJson } from "../src/local/ai.ts";
import { entries } from "../src/local/changelog.ts";
import { NotHere } from "../src/local/router.ts";
import { AI } from "../src/generated/ai.ts";
import { addGerman, phone, ROOT } from "./helpers.ts";
import { call, dump, fakeSecrets, KEY, type Asked } from "./speaking-helpers.ts";

const GLOSS = { meaning: "to call", sense: 0, note: "separable", translation: "I'll call you." };
const gemini = (value: unknown) => ({
  body: { candidates: [{ content: { parts: [{ text: JSON.stringify(value) }] } }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 } },
});
const claude = (value: unknown) => ({
  body: { content: [{ type: "text", text: JSON.stringify(value) }], stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 5 } },
});
const openai = (value: unknown) => ({ body: { choices: [{ message: { content: JSON.stringify(value) } }], usage: { prompt_tokens: 10, completion_tokens: 5 } } });
const ASK = { lang: "de", sentence: "Ich rufe dich an.", surface: "rufe", lemma: "anrufen" };
const german = () => {
  const db = phone();
  addGerman(db);
  return db;
};

test("without a key the AI is calmly off; a paired phone in reach leaves it to the computer", async () => {
  const db = german();
  const { secrets } = fakeSecrets(() => gemini(GLOSS));
  const alone = { alone: true, secrets };
  const status = await call(db, "GET", "/api/ai/status", null, alone);
  assert.deepEqual([status.context.enabled, status.context.reason], [false, "no key on this phone yet"]);
  await assert.rejects(call(db, "POST", "/api/ai/gloss", ASK, alone), { status: 503 });
  await assert.rejects(call(db, "GET", "/api/ai/status", null, { offline: true, secrets }), NotHere);
  // the computer can't be reached: the phone says so itself
  assert.equal((await call(db, "GET", "/api/ai/status", null, { offline: true, unreachable: true, secrets })).context.enabled, false);
});

test("a key is kept in the safe place only: never in the database, an answer or an error", async () => {
  const db = german();
  // a service that quotes the key back in its error
  const { secrets, kept, asked } = fakeSecrets(() => ({ status: 500, body: { error: { message: `bad sk-${KEY} used` } } }));
  const ctx = { alone: true, secrets };
  const saved = await call(db, "PUT", "/api/ai/keys", { provider: "gemini", key: ` ${KEY} ` }, ctx);
  assert.equal(kept.get("gemini")?.value, KEY);
  const own = saved.providers.find((p: { id: string }) => p.id === "gemini");
  assert.deepEqual([own.has_key, own.key_hint, own.key_env], [true, `…${KEY.slice(-4)}`, null]);
  assert.ok(!JSON.stringify(saved).includes(KEY));
  const failed = await call(db, "POST", "/api/ai/gloss", ASK, ctx).catch((e: Error) => e);
  assert.ok(failed instanceof Error && !failed.message.includes(KEY));
  assert.ok(asked.length > 0 && !JSON.stringify(asked).includes(KEY), "requests name the key, they don't carry it");
  assert.ok(!dump(db).includes(KEY));
  await call(db, "PUT", "/api/ai/choice", { provider: "gemini" }, ctx);
  const synced = JSON.stringify(entries(db));
  assert.ok(!synced.includes(KEY) && !synced.includes(KEY.slice(-4)) && !synced.includes("ai."), "nothing about the AI syncs");
  assert.equal((await call(db, "PUT", "/api/ai/keys", { provider: "gemini", key: "" }, ctx)).active, null);
  assert.equal(kept.size, 0);
});

test("a browser has no safe place: it says so and keeps nothing", async () => {
  const db = german();
  const { secrets, kept } = fakeSecrets(() => ({}), false);
  await assert.rejects(call(db, "PUT", "/api/ai/keys", { provider: "gemini", key: KEY }, { alone: true, secrets }), { status: 409 });
  assert.equal(kept.size, 0);
  assert.ok(!dump(db).includes(KEY));
});

test("each kind of provider is asked in its own format, and answers are kept", async () => {
  for (const [id, reply, path] of [
    ["gemini", gemini(GLOSS), ":generateContent"], ["claude", claude(GLOSS), "/v1/messages"], ["chatgpt", openai(GLOSS), "/chat/completions"],
  ] as const) {
    const db = german();
    const { secrets, asked } = fakeSecrets(() => reply);
    const ctx = { alone: true, secrets };
    await call(db, "PUT", "/api/ai/keys", { provider: id, key: KEY }, ctx);
    const first = await call(db, "POST", "/api/ai/gloss", ASK, ctx);
    assert.deepEqual([first.meaning, first.provider, first.cached], ["to call", id, false]);
    assert.ok(asked[0].url.startsWith("https://") && asked[0].url.includes(path), asked[0].url);
    assert.ok(asked[0].body?.includes("Ich rufe dich an."));
    assert.equal((await call(db, "POST", "/api/ai/gloss", ASK, ctx)).cached, true);
    assert.equal(asked.length, 1);
    const usage = await call(db, "GET", "/api/ai/usage", null, ctx);
    assert.deepEqual([usage.calls, usage.cache_hits, usage.tasks[0].tokens_in], [1, 1, 10]);
  }
});

test("an answer in the wrong shape is asked for once more, then given up", async () => {
  const db = german();
  let n = 0;
  const { secrets, asked } = fakeSecrets(() => (n++ ? gemini(GLOSS) : gemini({ nothing: 1 })));
  const ctx = { alone: true, secrets };
  await call(db, "PUT", "/api/ai/keys", { provider: "gemini", key: KEY }, ctx);
  assert.equal((await call(db, "POST", "/api/ai/gloss", ASK, ctx)).meaning, "to call");
  assert.equal(asked.length, 2);
});

test("a grammar breakdown keeps only pieces that are in the sentence", async () => {
  const db = german();
  const part = (text: string) => ({ text, gloss: "g", role: "r" });
  const { secrets } = fakeSecrets(() => gemini({ translation: "t", literal: "l", parts: [part("rufe"), part("invented")], points: [] }));
  const ctx = { alone: true, secrets };
  await call(db, "PUT", "/api/ai/keys", { provider: "gemini", key: KEY }, ctx);
  const got = await call(db, "POST", "/api/ai/grammar", { lang: "de", sentence: ASK.sentence }, ctx);
  assert.deepEqual(got.parts.map((p: { text: string }) => p.text), ["rufe"]);
});

test("your own address: https, or plain http at home; its key never follows to another address", async () => {
  assert.equal(addressProblem("http://192.168.1.20:11434/v1"), null);
  for (const bad of ["http://example.com/v1", "http://192.168.1.20.example.com/v1", "https://me:pw@example.com/v1", "ftp://x", "example.com"]) {
    assert.ok(addressProblem(bad), bad);
  }
  assert.deepEqual(["10.0.0.1", "172.32.0.1", "[::1]", "localhost", "8.8.8.8"].map(isPrivateHost), [true, false, true, true, false]);

  const db = german();
  const { secrets, kept, asked } = fakeSecrets(() => openai(GLOSS));
  const ctx = { alone: true, secrets };
  await call(db, "PUT", "/api/ai/custom", { base_url: "https://one.example/v1", model: "m" }, ctx);
  await call(db, "PUT", "/api/ai/keys", { provider: "custom", key: KEY }, ctx);
  assert.equal(kept.size, 1);
  await call(db, "PUT", "/api/ai/custom", { base_url: "https://two.example/v1", model: "m" }, ctx);
  assert.equal(kept.size, 0);
  // a server at home needs no key
  await call(db, "PUT", "/api/ai/custom", { base_url: "http://192.168.1.20:11434/v1", model: "m" }, ctx);
  await call(db, "POST", "/api/ai/gloss", ASK, ctx);
  assert.equal((asked[0] as Asked).name, undefined);
  await assert.rejects(call(db, "PUT", "/api/ai/custom", { base_url: "http://example.com/v1", model: "m" }, ctx), { status: 422 });
});

test("prompts are filled once, answers read out of what surrounds them, keys struck from errors", () => {
  assert.equal(fill("${a} $b $$", { a: "$b", b: "x" }), "$b x $");
  assert.deepEqual(parseJson('```json\n{"ok": true}\n```'), { ok: true });
  assert.throws(() => conform(AI.schemas.context_gloss as never, { meaning: 3 }));
  assert.ok(!redact("Incorrect key sk-abcdef123456 given").includes("abcdef"));
});

test("around the key: no cloud backup, no log, never on its way to the computer", () => {
  const read = (...path: string[]) => readFileSync(join(ROOT, "frontend", ...path), "utf-8");
  const plugin = read("android", "app", "src", "main", "java", "app", "lingoos", "phone", "SecretPlugin.java");
  assert.match(plugin, /getNoBackupFilesDir/);
  assert.doesNotMatch(plugin, /getFilesDir|SharedPreferences|\bLog(ger)?\.|printStackTrace|System\.(out|err)/);
  // Capacitor logs every plugin call with its contents in debug builds unless told not to
  assert.match(read("capacitor.config.ts"), /loggingBehavior: "none"/);
  const client = read("src", "api", "client.ts");
  const guard = client.indexOf('if (url.pathname === "/api/ai/keys") throw');
  assert.ok(guard > 0 && guard < client.indexOf("await rpc(method, url.pathname"));
});

test("a provider at its limit is said plainly and rests; a button still asks it", async () => {
  const db = german();
  let limited = true;
  const { secrets, asked } = fakeSecrets(() => (limited ? { status: 429, body: { error: { message: "You exceeded your quota, see https://ai.google.dev" } } } : gemini(GLOSS)));
  const ctx = { alone: true, secrets };
  await call(db, "PUT", "/api/ai/keys", { provider: "gemini", key: KEY }, ctx);
  await call(db, "PUT", "/api/ai/choice", { provider: "gemini" }, ctx);
  const first = await call(db, "POST", "/api/ai/gloss", ASK, ctx).catch((e: Error) => e);
  assert.match(first.message, /has reached its limit for now\)\. Try again later\.$/);
  assert.ok(!first.message.includes("http"));
  const before = asked.length;
  const next = await call(db, "POST", "/api/ai/gloss", { ...ASK, surface: "dich", lemma: "du" }, ctx).catch((e: Error) => e);
  assert.equal(next.message, first.message);
  assert.equal(asked.length, before, "the next word doesn't ask it again");
  await call(db, "POST", "/api/ai/grammar", { lang: "de", sentence: ASK.sentence }, ctx).catch(() => null);
  assert.ok(asked.length > before, "a button does");
  limited = false;
  await call(db, "POST", "/api/ai/test", null, ctx).catch(() => null);
  assert.equal((await call(db, "POST", "/api/ai/gloss", ASK, ctx)).meaning, GLOSS.meaning);
});
