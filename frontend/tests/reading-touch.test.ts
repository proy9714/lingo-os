// What the phone does under the finger: phrases, the place you were reading, and what other apps share.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { AnnotatedToken } from "../src/api/types.ts";
import { phraseOf, spanOf, wordBeside } from "../src/lib/phrase.ts";
import { paragraphAt, placeIn, savePlace } from "../src/lib/readingPlace.ts";
import { pictureKey, repeatsTitle, samePicture } from "../src/lib/repeats.ts";
import { keyIsTaken } from "../src/lib/keys.ts";
import { goesSideways, swiped } from "../src/lib/swipe.ts";
import { byPartOfSpeech, shortMeaning } from "../src/lib/senses.ts";
import { readShared } from "../src/lib/shared.ts";

const TEXT = "Das ist, auf jeden Fall, gut.";
const tokens = [...TEXT.matchAll(/[\p{L}]+|[^\p{L}\s]/gu)].map(
  (m) =>
    ({ start: m.index, end: m.index + m[0].length, word: /\p{L}/u.test(m[0]), lemma: m[0], display: m[0], reading: "", pos: "", learnable: true, forms: [m[0]], rank: null, status: "none", p: null }) as AnnotatedToken,
);
const at = (word: string) => tokens.findIndex((t) => t.lemma === word);

test("a phrase is the words dragged over, either way, without the punctuation at its ends", () => {
  assert.equal(phraseOf(TEXT, tokens, at("auf"), at("Fall"))?.lemma, "auf jeden Fall");
  assert.equal(phraseOf(TEXT, tokens, at("Fall"), at("auf"))?.lemma, "auf jeden Fall");
  assert.equal(phraseOf(TEXT, tokens, at("ist") + 1, at("Fall") + 1)?.lemma, "auf jeden Fall");
  assert.equal(phraseOf(TEXT, tokens, at("ist"), at("auf"))?.lemma, "ist, auf");
  assert.equal(phraseOf(TEXT, tokens, at("gut"), at("gut")), tokens[at("gut")]); // one word stays that word
  assert.equal(phraseOf(TEXT, tokens, at("ist") + 1, at("ist") + 1), null); // a comma alone is nothing
});

test("a phrase grows a word at a time, past punctuation, to the ends of its line", () => {
  const phrase = phraseOf(TEXT, tokens, at("auf"), at("Fall"))!;
  assert.deepEqual(spanOf(tokens, phrase), [at("auf"), at("Fall")]);
  assert.equal(wordBeside(tokens, at("auf"), -1), at("ist"));
  assert.equal(wordBeside(tokens, at("Fall"), 1), at("gut"));
  assert.equal(wordBeside(tokens, at("Das"), -1), -1);
  assert.equal(wordBeside(tokens, at("gut"), 1), -1);
});

test("a text opens at the paragraph you left, while its page is still the same", () => {
  const kept = new Map<string, string>();
  const store = { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v) };
  const boxes = [{ seq: 4, top: -300, bottom: 50 }, { seq: 5, top: 60, bottom: 260 }, { seq: 6, top: 270, bottom: 400 }];
  assert.deepEqual(paragraphAt(boxes, 160), { seq: 5, into: 0.5 });
  assert.equal(paragraphAt(boxes, 900), null);
  savePlace(7, { page: 3, seq: 5, into: 0.5 }, store);
  assert.equal(placeIn(7, 3, store)?.seq, 5);
  assert.equal(placeIn(7, 4, store), null); // read on, on another device
  assert.equal(placeIn(8, 3, store), null);
  for (let id = 100; id < 200; id++) savePlace(id, { page: 1, seq: 1, into: 0 }, store);
  assert.equal(placeIn(7, 3, store), null); // only the latest texts are kept
  assert.equal(placeIn(7, 3, { getItem: () => "{broken", setItem: () => undefined }), null);
});

test("what another app shares is told apart by its link", () => {
  assert.deepEqual(readShared("Ein Tag in Köln https://youtu.be/dQw4w9WgXcQ?si=abc"), { kind: "video", url: "https://youtu.be/dQw4w9WgXcQ?si=abc" });
  assert.equal(readShared("https://m.youtube.com/watch?v=dQw4w9WgXcQ&list=PL123")?.kind, "video");
  assert.equal(readShared("https://www.youtube.com/shorts/dQw4w9WgXcQ")?.kind, "video");
  assert.deepEqual(readShared("https://youtube.com/playlist?list=PLabc123"), { kind: "playlist", url: "https://youtube.com/playlist?list=PLabc123", id: "PLabc123" });
  assert.deepEqual(readShared("https://youtube.com/@EasyGerman/videos?si=x"), { kind: "channel", url: "https://www.youtube.com/@EasyGerman" });
  assert.deepEqual(readShared('"Ein Zitat"\n https://www.dw.com/de/artikel#:~:text=Zitat'), { kind: "article", url: "https://www.dw.com/de/artikel" });
  assert.deepEqual(readShared("Lies das (https://example.org/a)."), { kind: "article", url: "https://example.org/a" });
  assert.deepEqual(readShared("Es war einmal\nein König.", "Märchen"), { kind: "text", title: "Märchen", text: "Es war einmal\nein König." });
  assert.equal(readShared(`${"Ein langer Text. ".repeat(60)} siehe https://example.org und mehr dazu.`)?.kind, "text");
  assert.equal(readShared("   "), null);
});

test("an article's lead picture is known again in another size, and two pictures aren't one", () => {
  const same = (a: string, b: string) => samePicture(`https://a.org/x/${a}`, `https://b.org/y/${b}`);
  assert.ok(same("80248420_6.jpg", "80248420_605.jpg"));
  assert.ok(same("c66ee8b0-e4ef-11f1-8781-bf15c9202663.jpg", "c66ee8b0-e4ef-11f1-8781-bf15c9202663.jpg.webp"));
  assert.ok(same("Hennes-dpa-2-scaled.jpg", "Hennes-dpa-2-scaled-1110x500.jpg"));
  assert.ok(same("960px-Flag_of_Brazil.svg.png", "330px-Flag_of_Brazil.svg.png"));
  assert.ok(!same("Hennes-dpa-2-scaled.jpg", "Hennes-dpa-1-300x200.jpg"));
  assert.ok(!same("07-170644.webp", "07-170642.webp"));
  assert.ok(!same("20261221_1.jpg", "20261221_2.jpg"));
  assert.ok(!same("840_560.jpeg", "840_560.jpeg")); // only a size: any picture's name
  assert.equal(pictureKey("not a link"), null);
});

test("a first line that is the title again is told from one that isn't", () => {
  assert.ok(repeatsTitle("Keine Lust auf Fast Food? Hier kocht Oma!", "Keine Lust auf Fast Food? Hier kocht Oma!"));
  assert.ok(repeatsTitle("Keine Lust auf Fast Food? Hier kocht Oma!", "Keine Lust auf Fast Food – Hier kocht Oma | DW"));
  assert.ok(!repeatsTitle("Keine Lust", "Keine Lust auf Fast Food? Hier kocht Oma!"));
  assert.ok(!repeatsTitle("21. Dezember 2026", "Keine Lust auf Fast Food?"));
  assert.ok(!repeatsTitle("…", "Titel"));
});

test("what a word is in its sentence picks its meaning; unknown, it shows more than one", () => {
  const entry = (term: string, pos: string[], glosses: string[], via = false) => ({ dictionary: "d", term, reading: "", pos, glosses, note: null, via_inflection: via });
  const ihr = [entry("ihr", ["pron", "pl"], ["you, ye (plural, familiar)"]), entry("ihr", ["det"], ["her (possessive)"]), entry("ihr", ["det"], ["their"]), entry("er", ["pron"], ["he"], true)];
  assert.equal(byPartOfSpeech(ihr, "DET")[0].glosses[0], "her (possessive)");
  assert.equal(shortMeaning(ihr, "DET"), "her (possessive) · their");
  assert.equal(shortMeaning(ihr, "PRON"), "you, ye (plural, familiar)");
  assert.equal(shortMeaning(ihr, ""), "you, ye (plural, familiar) · her (possessive) · their");
  assert.deepEqual(byPartOfSpeech(ihr, "NUM"), ihr);
  const weg = [entry("weg", ["adv"], ["away"]), entry("Weg", ["n", "masc"], ["path"])];
  assert.equal(shortMeaning(weg, "NOUN"), "path");
  assert.equal(shortMeaning([], "NOUN"), null);
});

test("a sideways swipe turns the page; a scroll, a small move and a slanted one don't", () => {
  assert.equal(swiped(-80, 10, 400), "left");
  assert.equal(swiped(80, -10, 400), "right");
  assert.equal(swiped(-40, 5, 120), "left"); // quick and short
  assert.equal(swiped(-40, 5, 600), null); // slow and short
  assert.equal(swiped(-80, 70, 300), null);
  assert.equal(goesSideways(5, 5), null); // too early to tell
  assert.equal(goesSideways(30, 4), true);
  assert.equal(goesSideways(10, 30), false);
});

test("arrow keys turn pages only when nothing else wants them", () => {
  const key = (tagName: string, more = {}) => ({ altKey: false, ctrlKey: false, metaKey: false, target: { tagName, isContentEditable: false } as unknown as EventTarget, ...more });
  assert.equal(keyIsTaken(key("BODY")), false);
  assert.equal(keyIsTaken(key("SELECT")), true); // the list of pages
  assert.equal(keyIsTaken(key("INPUT")), true);
  assert.equal(keyIsTaken(key("BODY", { altKey: true })), true); // the browser's Back
});
