// Podcast episodes kept on the phone (sync/episodes.ts): the rules for names, room and leftovers.
import assert from "node:assert/strict";
import { test } from "node:test";

import { episodeFile, explain, makeRoom, strays, type KeptEpisode } from "../src/sync/episode-rules.ts";

const NAME = /^[A-Za-z0-9_-]{1,80}\.(mp3|m4a|aac|ogg|opus|wav|flac|mp4)$/; // what MediaFilePlugin.java accepts

test("a file's name says nothing the feed wrote, and is the same each time", () => {
  const url = "https://cdn.example/show/../../etc/passwd%00/Folge 1 — Größe.mp3?token=a/b";
  assert.match(episodeFile(url, "audio/mpeg"), NAME);
  assert.equal(episodeFile(url, "audio/mpeg"), episodeFile(url, "audio/mpeg"));
  const names = new Set(Array.from({ length: 2000 }, (_, n) => episodeFile(`https://a.example/${n}.mp3`, "")));
  assert.equal(names.size, 2000);
});

test("the ending follows the address, else the type, else mp3", () => {
  const ending = (url: string, mime: string | null) => episodeFile(url, mime).split(".")[1];
  assert.equal(ending("https://a.example/x.m4a?y=.exe", "audio/mpeg"), "m4a");
  assert.equal(ending("https://a.example/play", "audio/x-m4a"), "m4a");
  assert.equal(ending("https://a.example/x.php", "audio/ogg"), "ogg");
  assert.equal(ending("https://a.example/x.exe", null), "mp3");
});

const episode = (id: number, bytes: number, finished: string | null = null): KeptEpisode => ({ id, bytes, finished });

test("room is made from finished episodes, the oldest first, and only as many as it takes", () => {
  const kept = [episode(1, 40, "2026-11-03"), episode(2, 30, "2026-11-01"), episode(3, 20), episode(4, 10, "2026-11-02")];
  assert.deepEqual(makeRoom(kept, 100, 0), { remove: [], room: 0 });
  assert.deepEqual(makeRoom(kept, 100, 25), { remove: [2], room: 30 });
  assert.deepEqual(makeRoom(kept, 100, 35), { remove: [2, 4], room: 40 });
  assert.deepEqual(makeRoom(kept, 100, 35, new Set([2])), { remove: [4, 1], room: 50 }); // the one playing stays
});

test("an episode you haven't finished is never removed, and nothing goes for a download that won't fit anyway", () => {
  assert.deepEqual(makeRoom([episode(1, 90), episode(2, 10, "2026-11-01")], 100, 50), { remove: [], room: 0 });
  // a lower limit: what's finished goes, the rest stays although it's over
  assert.deepEqual(makeRoom([episode(1, 90), episode(2, 10, "2026-11-01")], 50, 0), { remove: [2], room: -40 });
});

test("files of nothing any more are found, also a broken download's beginning", () => {
  assert.deepEqual(strays([{ name: "a.mp3" }, { name: "b.mp3" }, { name: "b.mp3" }, { name: "c.mp3" }], new Set(["a.mp3", "c.mp3"])), ["b.mp3"]);
});

test("only a missing connection waits; the rest says what to do", () => {
  assert.deepEqual(["wifi", "offline", "no_space", "too_large", "not_audio", "http", undefined].map((c) => explain(c).waits), [true, true, false, false, false, false, false]);
});
