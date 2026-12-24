// Finding podcasts on the phone (docs/PEERS.md, phase C) gives the computer's answers: tests/fixtures/podcast-cases.json
// is written by `lingo phone export` from the computer's own code (a backend test keeps it current).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { PODCAST_DIRECTORY } from "../src/generated/podcasts.ts";
import { episodeId } from "../src/local/content-routes.ts";
import { audienceOf, dayOrdinal, searchPodcasts, type Directory } from "../src/local/podcasts.ts";
import { ROOT } from "./helpers.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const CASES = JSON.parse(readFileSync(join(ROOT, "frontend", "tests", "fixtures", "podcast-cases.json"), "utf-8")) as any;

/** The fixture's directory: (term, country) → shows; a pair it doesn't list doesn't answer. */
function fixtureDirectory(): { directory: Directory; asked: string[] } {
  const asked: string[] = [];
  const directory: Directory = async (term, country) => {
    asked.push(`${term}|${country}`);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return CASES.table.find((t: any) => t.term === term && t.country === country)?.results ?? [];
  };
  return { directory, asked };
}

test("shows made for learners are told apart as on the computer", () => {
  for (const c of CASES.audience) assert.equal(audienceOf(c.title, c.creator), c.audience, `${c.title} · ${c.creator}`);
});

test("a typed search gives the computer's answers, from every country of the language", async () => {
  for (const c of CASES.searches) {
    const { directory, asked } = fixtureDirectory();
    assert.deepEqual(await searchPodcasts(c.lang, c.q, { limit: c.limit, directory }), c.results);
    assert.deepEqual(asked, PODCAST_DIRECTORY.countries.de.map((country) => `krimi|${country}`));
  }
});

test("with nothing typed, shows for learners and for native speakers take turns, the topics changing daily", async () => {
  const asked: string[] = [];
  const directory: Directory = async (term, country) => {
    asked.push(`${term}|${country}`);
    if (country === "us") return [];
    const kind = term === PODCAST_DIRECTORY.learner_queries.de ? "learn" : term;
    return [1, 2].map((n) => ({ collectionName: `${kind} ${country} ${n}`, feedUrl: `https://x.example/${kind}/${country}/${n}` }));
  };
  const day = dayOrdinal(new Date(2026, 11, 6));
  assert.equal(day, 739_956); // date(2026, 12, 6).toordinal()
  const shows = await searchPodcasts("de", "", { day, directory, limit: 40 });
  const natives = PODCAST_DIRECTORY.native_queries.de;
  const topics = [0, 1, 2, 3].map((n) => natives[(day + n) % natives.length]);
  assert.deepEqual(asked, [...PODCAST_DIRECTORY.countries.de.map((c) => `Deutsch lernen|${c}`), "learn german|us", "slow german|us", ...topics.map((t) => `${t}|de`)]);
  // learner, native, learner, native …: the natives one per topic in turn
  assert.deepEqual(shows.slice(0, 4).map((s) => [s.title, s.audience]), [
    ["learn de 1", "learner"], [`${topics[0]} de 1`, "native"], ["learn at 1", "learner"], [`${topics[1]} de 1`, "native"],
  ]);
  assert.equal(shows.length, 6 + 8);
  // the next day browses other topics
  const next: string[] = [];
  await searchPodcasts("de", "", { day: day + 1, directory: async (term) => (next.push(term), []) });
  assert.notDeepEqual(next.slice(-4), topics);
});

test("a country that doesn't answer leaves the others, and nothing is found without an answer", async () => {
  // shows that stopped publishing come last, and word lists to sleep to are left out
  const show = (title: string, releaseDate: string) => ({ collectionName: title, feedUrl: `https://example.org/${title}.xml`, releaseDate });
  const some: Directory = async (term) => (term !== "learn german" ? []
    : [show("Alt", "2019-01-01T00:00:00Z"), show("Learn German While You Sleep", "2099-01-01T00:00:00Z"), show("Neu", "2099-01-01T00:00:00Z")]);
  assert.deepEqual((await searchPodcasts("de", "", { directory: some })).map((s) => s.title), ["Neu", "Alt"]);
  assert.deepEqual(await searchPodcasts("de", "zzz", { directory: async () => [] }), []);
});

test("an episode is named the same on every device: a short guid after its feed's address", () => {
  const feed = "https://example.org/feed.xml";
  assert.equal(episodeId(feed, "1"), "https://example.org/feed.xml#1"); // numbered episodes don't collide between shows
  assert.equal(episodeId(feed, "ep-2"), "https://example.org/feed.xml#ep-2");
  assert.equal(episodeId(feed, "https://example.org/ep/3"), "https://example.org/ep/3"); // made to be unique: as it is
  assert.equal(episodeId(feed, "4b1f9c2e-7d3a-4e8b-9f10-2c5d6e7f8a9b"), "4b1f9c2e-7d3a-4e8b-9f10-2c5d6e7f8a9b");
  assert.equal(episodeId(feed, "ünïcödé-guid-15"), "https://example.org/feed.xml#ünïcödé-guid-15"); // 15 characters, as Python counts
});
