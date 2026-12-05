// Texts the phone adds and reads itself (docs/SYNC.md, phase 5).
import assert from "node:assert/strict";
import { test } from "node:test";

import { answer } from "../src/local/api.ts";
import { entries, receive } from "../src/local/changelog.ts";
import { PHONE_ANALYZER } from "../src/local/content-routes.ts";
import type { LocalDb } from "../src/local/db.ts";
import { cleanTitle, extractArticle, parseDuration, parsePodcast, parseText, splitLong } from "../src/local/documents.ts";
import { NotHere } from "../src/local/router.ts";
import { analyze } from "../src/local/words.ts";
import { addGerman, phone } from "./helpers.ts";

const call = (db: LocalDb, method: string, path: string, body: Record<string, unknown> | null = null, ctx = {}) => {
  const url = new URL(path, "http://phone");
  return answer(db, method, url.pathname, url.searchParams, body, ctx) as Promise<Record<string, unknown>>;
};

test("the phone splits text into words with offsets, German nouns keep their capital", () => {
  const text = "Das Haus ist groß. Die Häuser sind teuer, 2024 auch.";
  const { tokens, sentences } = analyze("de", text);
  const words = tokens.filter((t) => t.is_word);
  assert.deepEqual(words.map((t) => t.lemma), ["das", "Haus", "ist", "groß", "die", "Häuser", "sind", "teuer", "auch"]);
  for (const t of words) assert.equal(text.slice(t.start, t.end).toLowerCase(), t.lemma.toLowerCase());
  assert.equal(tokens.find((t) => t.lemma === "2024")?.pos, "NUM");
  assert.equal(tokens.find((t) => t.lemma === ",")?.is_word, false);
  assert.equal(sentences.length, 2);
  assert.deepEqual(words[0].forms, ["Das"]);

  const ja = analyze("ja", "私は日本語を勉強しています。").tokens.filter((t) => t.is_word);
  assert.ok(ja.length >= 4, "Japanese is split into words without spaces");
  assert.ok(ja.some((t) => t.lemma === "日本語"));
});

test("pasted text becomes paragraphs, long ones cut at sentence ends", () => {
  const doc = parseText("Titel", "Erster Absatz.\n\nZweiter Absatz.\nDritter.");
  assert.deepEqual(doc.paragraphs, ["Erster Absatz.", "Zweiter Absatz.", "Dritter."]);
  const long = Array.from({ length: 60 }, (_, i) => `Das ist der Satz Nummer ${i} in diesem Text.`).join(" ");
  const parts = splitLong(long);
  assert.ok(parts.length > 1 && parts.every((p) => p.length <= 1200 && p.endsWith(".")));
  assert.throws(() => parseText("x", "  \n "));
});

test("an article page gives its title, paragraphs and picture, without menus and scripts", () => {
  const html = `<html><head><title>Ignored</title><meta property="og:title" content="Ein Tag am Meer &amp; mehr">
    <meta property="og:image" content="https://example.org/a.jpg"><meta property="og:site_name" content="Zeitung"></head>
    <body><nav>Startseite Politik Sport Kultur Wetter Wirtschaft Wissen Reisen</nav><article><h1>Ein Tag am Meer</h1>
    <p>Am Morgen fuhren wir mit dem Zug an die Küste, und das Wetter war schöner als erwartet.</p>
    <script>var x = "nicht dies";</script>
    <p>Wir liefen stundenlang am Strand entlang und sammelten Muscheln, bis die Sonne unterging.</p>
    <p>Am Abend aßen wir Fisch in einem kleinen Restaurant am Hafen und sprachen über die Reise.</p></article>
    <footer>Impressum Datenschutz Kontakt</footer></body></html>`;
  const doc = extractArticle(html, "https://example.org/meer");
  assert.equal(doc.title, "Ein Tag am Meer & mehr");
  assert.equal(doc.image, "https://example.org/a.jpg");
  assert.equal(doc.site, "Zeitung");
  assert.equal(doc.paragraphs.length, 3);
  assert.ok(!doc.paragraphs.join(" ").includes("nicht dies"));
  assert.throws(() => extractArticle("<title>Just a moment...</title><p>x</p>", "https://example.org"));
});

test("a podcast feed gives the show and its episodes with audio", () => {
  const xml = `<?xml version="1.0"?><rss xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd"><channel>
    <title>Langsam gesprochen</title><itunes:author>Radio X</itunes:author><language>de</language>
    <itunes:image href="https://example.org/show.jpg"/><description><![CDATA[Nachrichten <b>langsam</b>]]></description>
    <item><title>Folge 1 &amp; mehr</title><guid>ep-1</guid><pubDate>Mon, 02 Nov 2026 08:00:00 GMT</pubDate>
      <enclosure url="https://example.org/1.mp3" length="1234" type="audio/mpeg"/><itunes:duration>12:30</itunes:duration>
      <itunes:episode>1</itunes:episode></item>
    <item><title>Kein Ton</title><guid>ep-2</guid></item>
  </channel></rss>`;
  const show = parsePodcast(xml);
  assert.equal(show.title, "Langsam gesprochen");
  assert.equal(show.author, "Radio X");
  assert.equal(show.image, "https://example.org/show.jpg");
  assert.equal(show.description, "Nachrichten langsam");
  assert.equal(show.episodes.length, 1);
  const [ep] = show.episodes;
  assert.deepEqual([ep.title, ep.guid, ep.duration_sec, ep.number, ep.audio_bytes, ep.image], ["Folge 1 & mehr", "ep-1", 750, 1, 1234, "https://example.org/show.jpg"]);
  assert.equal(parseDuration("1:02:05"), 3725);
  assert.equal(cleanTitle("JR&lt;ruby&gt;渋谷駅&lt;rt&gt;しぶやえき&lt;/rt&gt;&lt;/ruby&gt;"), "JR渋谷駅");
  assert.throws(() => parsePodcast("<html></html>"));
});

test("a text pasted on the phone is read there page by page, and its paragraphs sync", async () => {
  const db = phone("PHONE");
  addGerman(db);
  db.run("INSERT INTO lexemes (language_code, lemma, reading, pos) VALUES ('de', 'Haus', '', 'NOUN')");
  db.run("INSERT INTO user_words (lexeme_id, status, p_known) VALUES ((SELECT id FROM lexemes WHERE lemma = 'Haus'), 'known', 0.98)");
  const text = Array.from({ length: 12 }, (_, i) => `Das Haus Nummer ${i} steht am Ende der langen Straße, und davor wächst ein alter Baum mit vielen Blättern. `.repeat(3)).join("\n\n");
  const item = await call(db, "POST", "/api/content/text", { lang: "de", title: "Die Straße", text }, { offline: true });
  const id = Number(item.id);
  assert.equal(item.analysing_in_background, false);
  assert.ok(Number(db.value("SELECT word_count FROM content_items WHERE id = ?", [id])) > 100);
  assert.equal(db.value("SELECT analyzer_version FROM content_analysis WHERE content_item_id = ?", [id]), PHONE_ANALYZER);
  assert.ok(Number(db.value("SELECT COUNT(*) FROM content_lemmas WHERE content_item_id = ?", [id])) > 10);

  // the phone analysed it, so it answers for it even when the computer is in reach
  const pages = await call(db, "GET", `/api/content/${id}/pages`);
  assert.ok(Number(pages.total) >= 2);
  const page = await call(db, "GET", `/api/content/${id}/page/1`);
  const paragraphs = page.paragraphs as { text: string; tokens: { start: number; end: number; lemma: string; status: string }[] }[];
  const first = paragraphs[0];
  for (const t of first.tokens) assert.ok(t.start >= 0 && t.end <= first.text.length);
  assert.equal(first.tokens.find((t) => t.lemma === "Haus")?.status, "known");
  assert.equal(db.value("SELECT position_ref FROM content_items WHERE id = ?", [id]), "page:1");

  const tokenized = await call(db, "POST", "/api/nlp/tokenize", { lang: "de", text: "Das Haus." }, { offline: true });
  assert.equal((tokenized.summary as Record<string, unknown>).words, 2);

  // the paragraphs travel with the item, so the computer (and any other device) can read and analyse it
  const log = entries(db);
  const chunks = log.filter((e) => e.entity === "content_chunks");
  assert.equal(chunks.length, Number(db.value("SELECT COUNT(*) FROM content_chunks WHERE content_item_id = ?", [id])));
  assert.ok(!log.some((e) => e.entity === "content_lemmas" || e.entity === "content_analysis"));
  const other = phone("OTHER");
  const result = receive(other, log);
  assert.deepEqual(result.errors, []);
  const gid = db.value("SELECT gid FROM content_items WHERE id = ?", [id]);
  const there = other.value<number>("SELECT id FROM content_items WHERE gid = ?", [gid]);
  assert.equal(other.value("SELECT group_concat(text, '|') FROM (SELECT text FROM content_chunks WHERE content_item_id = ? ORDER BY seq)", [there]),
    db.value("SELECT group_concat(text, '|') FROM (SELECT text FROM content_chunks WHERE content_item_id = ? ORDER BY seq)", [id]));
  // a device that didn't analyse it leaves the reading to the computer while it can reach it, and reads it itself when not
  await assert.rejects(call(other, "GET", `/api/content/${there}/pages`), NotHere);
  assert.equal((await call(other, "GET", `/api/content/${there}/pages`, null, { offline: true })).total, pages.total);
});

test("text the computer holds without paragraphs here stays the computer's to show", async () => {
  const db = phone("PHONE");
  addGerman(db);
  const id = db.run("INSERT INTO content_items (language_code, type, title, origin, source) VALUES ('de', 'epub', 'Buch', 'user_added', 'epub')").lastId;
  await assert.rejects(call(db, "GET", `/api/content/${id}/pages`, null, { offline: true }), NotHere);
});
