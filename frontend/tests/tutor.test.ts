// The tutor on the phone alone: a made-up provider plays the tutor.
import assert from "node:assert/strict";
import { test } from "node:test";

import { entries } from "../src/local/changelog.ts";
import type { LocalDb } from "../src/local/db.ts";
import { NotHere } from "../src/local/router.ts";
import { addGerman, phone } from "./helpers.ts";
import { call, fakeSecrets, KEY, type Asked } from "./speaking-helpers.ts";

const REVIEW = {
  summary: "You talked about your day.", strengths: ["clear sentences"], words_used: [],
  corrections: [{ turn: 1, original: "Ich habe gegangen", corrected: "Ich bin gegangen", explanation: "gehen takes sein", grammar: "Perfekt with sein" }],
};
const say = (text: string) => ({ body: { candidates: [{ content: { parts: [{ text }] } }] } });

async function setup(reply: (asked: Asked) => { status?: number; body?: unknown; lines?: unknown[] }) {
  const db = phone();
  addGerman(db);
  const fake = fakeSecrets(reply);
  const ctx = { alone: true, secrets: fake.secrets };
  await call(db, "PUT", "/api/ai/keys", { provider: "gemini", key: KEY }, ctx);
  return { db, ctx, ...fake };
}

async function settled(db: LocalDb, id: number, ctx: object) {
  for (let i = 0; i < 100; i++) {
    const view = await call(db, "GET", `/api/tutor/sessions/${id}`, null, ctx);
    if (view.review !== "running") return view;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("the review never ended");
}

test("a whole conversation: opening, a reply as it's written, feedback, and all of it in the change log", async () => {
  const { db, ctx, asked } = await setup((r) =>
    r.onLine ? { lines: [say("Wohin ").body, say("denn?").body] } : say(r.body?.includes("Ich habe gegangen") ? JSON.stringify(REVIEW) : "Hallo! Wie geht es dir?"),
  );
  const session = await call(db, "POST", "/api/tutor/sessions", { lang: "de", mode: "conversation" }, ctx);
  assert.ok(session.id < 0, "the phone's conversations can't be mistaken for the computer's");
  assert.equal(session.messages[0].text, "Hallo! Wie geht es dir?");
  const pieces: string[] = [];
  const reply = await call(db, "POST", `/api/tutor/sessions/${session.id}/messages`, { text: "Ich habe gegangen", input_mode: "voice", on_delta: (p: string) => pieces.push(p) }, ctx);
  assert.deepEqual(pieces, ["Wohin ", "denn?"]);
  assert.equal(reply.assistant.text, "Wohin denn?");
  assert.equal(reply.user.input_mode, "voice");
  assert.equal(asked.find((r) => r.onLine)?.name, "gemini");
  assert.deepEqual(await call(db, "POST", `/api/tutor/sessions/${session.id}/end`, {}, ctx), { ended: true, review_job: session.id });
  const after = await settled(db, session.id, ctx);
  assert.equal(after.postprocessed, 1);
  assert.match(after.summary_md, /You talked about your day/);
  assert.equal(after.messages.find((m: { role: string }) => m.role === "user").corrections[0].corrected, "Ich bin gegangen");
  assert.equal((await call(db, "GET", "/api/tutor/grammar?lang=de", null, ctx))[0].title, "Perfekt with sein");
  assert.equal((await call(db, "GET", "/api/tutor/sessions?lang=de", null, ctx))[0].turns, 1);
  await assert.rejects(call(db, "POST", `/api/tutor/sessions/${session.id}/messages`, { text: "noch" }, ctx));
  const logged = JSON.stringify(entries(db));
  assert.ok(logged.includes("Wohin denn?") && logged.includes("You talked about your day") && !logged.includes(KEY));
});

test("a reply that fails keeps nothing half-said; failed feedback says so and can be asked for again", async () => {
  let down = false;
  const { db, ctx } = await setup((r) => (down ? { status: 503, body: "busy" } : say(r.body?.includes("L1:") ? JSON.stringify(REVIEW) : "Hallo!")));
  const session = await call(db, "POST", "/api/tutor/sessions", { lang: "de", mode: "conversation" }, ctx);
  await call(db, "POST", `/api/tutor/sessions/${session.id}/messages`, { text: "Guten Tag" }, ctx);
  down = true;
  await assert.rejects(call(db, "POST", `/api/tutor/sessions/${session.id}/messages`, { text: "Verloren" }, ctx), { status: 503 });
  assert.equal((await call(db, "GET", `/api/tutor/sessions/${session.id}`, null, ctx)).messages.length, 3);
  await call(db, "POST", `/api/tutor/sessions/${session.id}/end`, {}, ctx);
  const stuck = await settled(db, session.id, ctx);
  assert.equal(stuck.review, "failed");
  assert.ok(stuck.review_error);
  down = false;
  await call(db, "POST", `/api/tutor/sessions/${session.id}/review`, {}, ctx);
  assert.equal((await settled(db, session.id, ctx)).postprocessed, 1);
});

test("without a key: a clear answer alone, the computer when it's there", async () => {
  const db = phone();
  addGerman(db);
  const { secrets } = fakeSecrets(() => say("x"));
  assert.equal((await call(db, "GET", "/api/tutor/options?lang=de", null, { alone: true, secrets })).status.enabled, false);
  await assert.rejects(call(db, "POST", "/api/tutor/sessions", { lang: "de", mode: "conversation" }, { alone: true, secrets }), { status: 503 });
  await assert.rejects(call(db, "POST", "/api/tutor/sessions", { lang: "de", mode: "conversation" }, { offline: true, secrets }), NotHere);
});
