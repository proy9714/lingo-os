// How the phone app behaves in the hand: Back, hiding a suggestion, and items named by a computer.
import assert from "node:assert/strict";
import { test } from "node:test";

import { goBack, parentOf } from "../src/lib/back.ts";
import { answer } from "../src/local/api.ts";
import type { LocalDb } from "../src/local/db.ts";
import { handles } from "../src/local/router.ts";
import { missingItems, toLocalIds } from "../src/local/item-ids.ts";
import { addGerman, phone } from "./helpers.ts";

const call = (db: LocalDb, method: string, path: string, body: Record<string, unknown> | null = null) => {
  const url = new URL(path, "http://phone");
  return answer(db, method, url.pathname, url.searchParams, body, {}) as Promise<Record<string, unknown>>;
};

/** The app's history, as the router keeps it. */
function app(...pages: string[]) {
  return {
    pages,
    path: () => pages.at(-1)!.split("?")[0],
    search: () => pages.at(-1)!.split("?")[1] ?? "",
    canGoBack: () => pages.length > 1,
    back: () => void pages.pop(),
    replace: (path: string) => void pages.splice(-1, 1, path),
  };
}

test("Back goes back a page, then to Today, and only Today leaves the app", () => {
  const nav = app("/", "/watch", "/watch/7");
  assert.equal(goBack(nav), false);
  assert.equal(nav.path(), "/watch");
  assert.equal(goBack(nav), false);
  assert.equal(nav.path(), "/");
  assert.equal(goBack(nav), true);
});

test("Back from a page the app was opened on goes to where that page belongs", () => {
  const settings = app("/settings?section=level");
  assert.equal(goBack(settings), false);
  assert.deepEqual(settings.pages, ["/settings"]);
  assert.equal(goBack(settings), false);
  assert.deepEqual(settings.pages, ["/more"]);
  assert.deepEqual(["/watch/3", "/read/3", "/listen/show/3", "/words", "/more"].map(parentOf), ["/watch", "/read", "/listen", "/more", "/"]);
});

test("hiding an item on the phone lasts, and Undo brings it back as it was", async () => {
  const db = phone();
  addGerman(db);
  const id = db.run(
    "INSERT INTO content_items (language_code, type, title, origin, source, status) VALUES ('de', 'video', 'Ein Tag', 'scraper', 'youtube', 'in_progress')",
  ).lastId;
  const status = () => db.get<{ status: string }>("SELECT status FROM content_items WHERE id = ?", [id])!.status;
  await call(db, "POST", `/api/content/${id}/dismiss`);
  await call(db, "POST", `/api/content/${id}/dismiss`);
  assert.equal(status(), "dismissed");
  await call(db, "POST", `/api/content/${id}/dismiss`, { dismissed: false });
  assert.equal(status(), "in_progress");
});

test("a computer's items get the phone's own numbers, and ones it doesn't have are left out", () => {
  const db = phone();
  addGerman(db);
  for (const title of ["Eins", "Zwei"]) db.run("INSERT INTO content_items (language_code, type, title, origin, source) VALUES ('de', 'video', ?, 'scraper', 'youtube')", [title]);
  const two = db.get<{ id: number; gid: string }>("SELECT id, gid FROM content_items WHERE title = 'Zwei'")!;
  const answered = { items: [{ id: 900, _gid: two.gid, title: "Zwei" }, { id: 901, _gid: "elsewhere", title: "Drei" }] };
  assert.equal(missingItems(db, answered), true);
  assert.deepEqual(toLocalIds(db, "/api/feed", answered), { items: [{ id: two.id, title: "Zwei" }] });
  // suggestions beside a video leave out what you've hidden here since
  db.run("UPDATE content_items SET status = 'dismissed' WHERE id = ?", [two.id]);
  assert.deepEqual(toLocalIds(db, "/api/content/1/related", answered), { items: [] });
});

test("the phone answers its own screens, with a computer in reach or none at all", () => {
  // everything the everyday screens ask for; what still needs a computer is named in docs/PEERS.md
  const asked: [string, string][] = [
    ["GET", "/api/languages"], ["POST", "/api/languages"], ["GET", "/api/languages/catalog"], ["GET", "/api/settings"], ["PATCH", "/api/settings"],
    ["GET", "/api/stats/today"], ["GET", "/api/stats/overview"], ["GET", "/api/level/de/overview"], ["PUT", "/api/languages/de/level"],
    ["GET", "/api/recommend"], ["GET", "/api/feed"], ["POST", "/api/recommend/seen"], ["GET", "/api/content/1/related"],
    ["GET", "/api/content"], ["GET", "/api/content/1"], ["GET", "/api/content/1/pages"], ["GET", "/api/content/1/page/1"], ["GET", "/api/content/1/transcript"],
    ["POST", "/api/content/1/dismiss"], ["POST", "/api/content/1/watched"], ["POST", "/api/content/1/later"], ["POST", "/api/content/1/opinion"],
    ["POST", "/api/content/text"], ["POST", "/api/content/article"], ["POST", "/api/content/youtube"], ["PUT", "/api/content/1/difficulty"],
    ["POST", "/api/nlp/lookup"], ["POST", "/api/vocab/status"], ["GET", "/api/vocab/words"], ["GET", "/api/vocab/summary"],
    ["GET", "/api/podcasts"], ["GET", "/api/podcasts/search"], ["POST", "/api/podcasts/subscribe"], ["POST", "/api/podcasts/refresh"],
    ["GET", "/api/discover/pool"], ["POST", "/api/discover/top-up"], ["POST", "/api/search"], ["GET", "/api/playlists"], ["GET", "/api/sources"],
  ];
  // `offline`: what a paired phone passes once its first sync is in (local/phone.ts)
  for (const where of [{ alone: true }, { offline: true }]) {
    assert.deepEqual(asked.filter(([method, path]) => !handles(method, path, where)), []);
  }
});
