// Shadowing on the phone: clips, recordings that stay here, and scores measured as the computer measures them.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { entries } from "../src/local/changelog.ts";
import { breath, LIMIT } from "../src/local/shadowing.ts";
import { matched, score, timing, wordDiff } from "../src/local/spoken-match.ts";
import { addGerman, phone, ROOT } from "./helpers.ts";
import { call, fakeRecordings } from "./speaking-helpers.ts";

interface Case { lang: string; expected: string; heard: string; diff: { text: string; ok: boolean }[]; score: number }
const cases = JSON.parse(readFileSync(join(ROOT, "frontend", "tests", "fixtures", "speaking-cases.json"), "utf-8")) as Case[];

test("the phone compares what was heard as the computer does", () => {
  assert.ok(cases.length > 10);
  for (const c of cases) {
    assert.deepEqual(wordDiff(c.lang, c.expected, c.heard), c.diff, `${c.lang}: ${c.expected}`);
    const own = score(c.lang, c.expected, c.heard);
    // Japanese readings come from the phone's own table: close, not always equal
    if (c.lang === "ja") assert.ok(Math.abs(own - c.score) <= 0.15, `${c.expected}: ${own} for ${c.score}`);
    else assert.equal(own, c.score, `${c.lang}: ${c.expected}`);
  }
  assert.deepEqual(matched([..."abxcd"], [..."abcd"]), [true, true, false, true, true]);
  assert.equal(score("de", "...", "x"), 0);
});

const RATE = 8000;
const sound = (parts: [seconds: number, loud: number][]) =>
  Float32Array.from(parts.flatMap(([s, loud]) => Array.from({ length: s * RATE }, (_, i) => loud * Math.sin(i / 3) + 0.001 * Math.sin(i * 7))));

test("timing is measured from the sound, or not given at all", () => {
  const got = timing(sound([[0.5, 0], [1, 0.4], [0.6, 0], [0.8, 0.4], [0.5, 0]]), RATE);
  assert.ok(got && Math.abs(got.speech_ms - 2400) <= 60 && got.pauses === 1 && Math.abs(got.pause_ms - 600) <= 60, JSON.stringify(got));
  assert.equal(timing(sound([[1, 0.4], [0.1, 0], [1, 0.4]]), RATE)?.pauses, 0, "a short gap is no pause");
  assert.equal(timing(sound([[2, 0]]), RATE), null);
  assert.equal(timing(new Float32Array(0), RATE), null);
});

function setup() {
  const db = phone();
  addGerman(db);
  const fake = fakeRecordings();
  return { db, ctx: { alone: true, recordings: fake.recordings }, ...fake };
}
const audio = (size = 1000) => new Blob([new Uint8Array(size)], { type: "audio/webm;codecs=opus" });

test("a clip is practised: a recording gets no score, recognised words get one", async () => {
  const { db, ctx, files } = setup();
  const clip = await call(db, "POST", "/api/shadow/clips", { lang: "de", text: "  Ich rufe  dich an. " }, ctx);
  assert.deepEqual([clip.text, clip.reference_kind, clip.attempts.length], ["Ich rufe dich an.", "tts", 0]);
  assert.equal((await call(db, "POST", "/api/shadow/clips", { lang: "de", text: "Ich rufe dich an." }, ctx)).id, clip.id);
  const path = `/api/shadow/clips/${clip.id}/attempts`;
  const recorded = await call(db, "POST", path, { audio: audio(), duration_ms: 1500, heard: "", timing: { speech_ms: 1200, pauses: 0, pause_ms: 0 } }, ctx);
  assert.deepEqual([recorded.similarity, recorded.heard, recorded.audio, recorded.timing.speech_ms], [null, null, "here", 1200]);
  const said = await call(db, "POST", path, { heard: "ich rufe an", duration_ms: 1400 }, ctx);
  assert.deepEqual([said.similarity, said.audio, said.timing], [0.75, null, null]);
  await assert.rejects(call(db, "POST", path, { heard: "" }, ctx), { status: 422 });
  await assert.rejects(call(db, "POST", path, { audio: audio(0) }, ctx), { status: 422 });
  await assert.rejects(call(db, "POST", path, { audio: new Blob(["x"], { type: "text/html" }) }, ctx), { status: 422 });
  const [listed] = await call(db, "GET", "/api/shadow/clips?lang=de", null, ctx);
  assert.deepEqual([listed.best, listed.practice_count, files.size], [0.75, 2, 1]);
  assert.equal((await call(db, "GET", `/api/shadow/attempts/${recorded.id}/audio`, null, ctx)).size, 1000);
  assert.ok(JSON.stringify(entries(db)).includes("ich rufe an"), "attempts sync");
  // another device made this one
  db.run("INSERT INTO shadow_attempts (clip_id, recording_path, duration_ms) VALUES (?, 'recordings/shadow/1/x.webm', 1)", [clip.id]);
  assert.equal((await call(db, "GET", `/api/shadow/clips/${clip.id}`, null, ctx)).attempts[0].audio, "elsewhere");
  await call(db, "DELETE", `/api/shadow/clips/${clip.id}`, null, ctx);
  assert.equal(files.size, 0);
});

test("recordings can be deleted, one or all, and never outgrow their limit; scores stay", async () => {
  const { db, ctx, files } = setup();
  const clip = await call(db, "POST", "/api/shadow/clips", { lang: "de", text: "Guten Tag" }, ctx);
  const path = `/api/shadow/clips/${clip.id}/attempts`;
  const scored = await call(db, "POST", path, { audio: audio(), heard: "guten tag" }, ctx);
  await call(db, "DELETE", `/api/shadow/attempts/${scored.id}/audio`, null, ctx);
  const [left] = (await call(db, "GET", `/api/shadow/clips/${clip.id}`, null, ctx)).attempts;
  assert.deepEqual([left.id, left.similarity, left.audio, files.size], [scored.id, 1, null, 0]);
  const big = () => ({ size: LIMIT * 0.15, type: "audio/webm" });
  for (let i = 0; i < 7; i++) {
    const blob = audio(1);
    Object.defineProperty(blob, "size", { value: big().size });
    await call(db, "POST", path, { audio: blob, heard: "" }, ctx);
  }
  const room = await call(db, "GET", "/api/shadow/recordings", null, ctx);
  assert.ok(room.count === 6 && room.bytes <= LIMIT, JSON.stringify(room));
  assert.equal((await call(db, "DELETE", "/api/shadow/recordings", null, ctx)).count, 0);
  assert.equal((await call(db, "GET", `/api/shadow/clips/${clip.id}`, null, ctx)).attempts.length, 1);
});

test("videos with a transcript and the phone's own texts can be shadowed line by line", async () => {
  const { db, ctx } = setup();
  const video = db.run("INSERT INTO content_items (language_code, type, source, origin, external_id, title) VALUES ('de', 'youtube', 'youtube', 'user_added', 'abc', 'Ein Video')").lastId;
  assert.deepEqual(await call(db, "GET", "/api/shadow/sources?lang=de", null, ctx), []);
  const transcript = db.run("INSERT INTO transcripts (content_item_id, language_code, kind, is_primary) VALUES (?, 'de', 'manual', 1)", [video]).lastId;
  db.run("INSERT INTO transcript_cues (transcript_id, seq, start_ms, end_ms, text) VALUES (?, 0, 1000, 2500, 'Guten Tag')", [transcript]);
  assert.deepEqual((await call(db, "GET", "/api/shadow/sources?lang=de&q=ein", null, ctx)).map((s: { id: number; lines: number }) => [s.id, s.lines]), [[video, 1]]);
  const clip = await call(db, "POST", "/api/shadow/clips", { lang: "de", text: "Guten Tag", content_item_id: video, start_ms: 1000, end_ms: 2500 }, ctx);
  assert.deepEqual([clip.reference_kind, clip.item_title], ["media", "Ein Video"]);
  assert.equal((await call(db, "GET", `/api/shadow/items/${video}`, null, ctx))[0].start_ms, 1000);

  const added = await call(db, "POST", "/api/content/text", { lang: "de", title: "Mein Text", text: "Das ist gut. Das ist schön!\n\nEnde." }, ctx);
  const [text] = await call(db, "GET", "/api/shadow/texts?lang=de", null, ctx);
  assert.equal(text.title, "Mein Text", JSON.stringify(added));
  assert.deepEqual((await call(db, "GET", `/api/shadow/texts/${text.id}`, null, ctx)).lines, ["Das ist gut.", "Das ist schön!", "Ende."]);
  const long = breath(`${"ein langes Stück Text ".repeat(12)}, ${"und noch mehr davon ".repeat(12)}`);
  assert.ok(long.length > 1 && long.every((l) => l.length <= 220));
});
