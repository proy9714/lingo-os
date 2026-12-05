// The phone's backups (docs/SYNC.md, phase 7): the zip, the names, the schedule, what's kept beside the database.
import assert from "node:assert/strict";
import { test } from "node:test";

import { fileName, isDue, localState, makeBackup, nextAt, ownBackups, putLocalState, readBackup, BackupError, DEFAULT_SCHEDULE } from "../src/local/backup.ts";
import { unzip, zip, crc32 } from "../src/local/zip.ts";
import { addGerman, phone } from "./helpers.ts";

class MemoryStorage implements Storage {
  private data = new Map<string, string>();
  get length() {
    return this.data.size;
  }
  clear() {
    this.data.clear();
  }
  getItem(key: string) {
    return this.data.get(key) ?? null;
  }
  key(index: number) {
    return [...this.data.keys()][index] ?? null;
  }
  removeItem(key: string) {
    this.data.delete(key);
  }
  setItem(key: string, value: string) {
    this.data.set(key, value);
  }
}

test("a zip round-trips, and a damaged one is refused", async () => {
  assert.equal(crc32(new TextEncoder().encode("123456789")), 0xcbf43926);
  const files = { "a.txt": new TextEncoder().encode("hello ".repeat(1000)), "dir/b.bin": new Uint8Array([0, 1, 2, 255]) };
  const data = await zip(files);
  const back = await unzip(data);
  assert.deepEqual(Object.keys(back).sort(), ["a.txt", "dir/b.bin"]);
  assert.deepEqual(back["dir/b.bin"], files["dir/b.bin"]);
  assert.equal(new TextDecoder().decode(back["a.txt"]), "hello ".repeat(1000));
  const broken = data.slice();
  broken[40] ^= 0xff; // inside the first file's compressed data
  await assert.rejects(unzip(broken));
  await assert.rejects(unzip(new Uint8Array([1, 2, 3])));
});

test("a backup carries the database and what the app keeps beside it, and comes back the same", async () => {
  const db = phone("PHONEABC123");
  addGerman(db);
  const storage = new MemoryStorage();
  storage.setItem("lingo.remote", '{"device":"HUB"}');
  storage.setItem("lingo.local.synced", "HUB");
  storage.setItem("lingo.query-cache", "big cache"); // made again from the data: not kept
  storage.setItem("lingo.cache.x", "y");
  storage.setItem("other-app", "theirs");
  const made = await makeBackup(db, "PHONEABC123", localState(storage), { when: new Date(2026, 11, 5, 9, 30, 0) });
  assert.equal(made.name, "lingo-os-2026-12-05-093000-phone-ABC123.lingo");
  assert.equal(made.manifest.kind, "phone");
  assert.deepEqual(made.manifest.languages, ["de"]);
  const found = await readBackup(made.data);
  assert.deepEqual(found.db, db.export());
  assert.deepEqual(found.local, { "lingo.remote": '{"device":"HUB"}', "lingo.local.synced": "HUB" });

  storage.setItem("lingo.remote", '{"device":"OTHER"}');
  storage.setItem("lingo.local.standalone", "1");
  putLocalState(storage, found.local);
  assert.equal(storage.getItem("lingo.remote"), '{"device":"HUB"}');
  assert.equal(storage.getItem("lingo.local.standalone"), null);
  assert.equal(storage.getItem("lingo.query-cache"), null);
  assert.equal(storage.getItem("other-app"), "theirs"); // another app's keys are left alone
});

test("a computer's backup, or anything else, is refused on the phone", async () => {
  const computer = await zip({
    "manifest.json": new TextEncoder().encode(JSON.stringify({ format: 1, app: "Lingo OS", kind: "computer" })),
    "lingo.db": new Uint8Array(),
  });
  await assert.rejects(readBackup(computer), (e: unknown) => e instanceof BackupError && /computer/.test(e.message));
  const older = await zip({ "manifest.json": new TextEncoder().encode(JSON.stringify({ format: 1, app: "Lingo OS" })), "lingo.db": new Uint8Array() });
  await assert.rejects(readBackup(older), /computer/); // a backup with no kind is a computer's (made before phones had any)
  const newer = await zip({ "manifest.json": new TextEncoder().encode(JSON.stringify({ format: 9, app: "Lingo OS", kind: "phone" })), "lingo.db": new Uint8Array() });
  await assert.rejects(readBackup(newer), /newer/);
  await assert.rejects(readBackup(new TextEncoder().encode("not a zip")), BackupError);
});

test("each device tidies up only its own scheduled backups, and the schedule says when the next is due", () => {
  const names = [
    fileName("PHONEABC123", new Date(2026, 0, 1)),
    fileName("PHONEABC123", new Date(2026, 0, 2)),
    fileName("PHONEABC123", new Date(2026, 0, 3), "before-restore"),
    fileName("PHONEXYZ789", new Date(2026, 0, 1)),
    "lingo-os-2026-01-01-000000-computer-ABC123.lingo",
    "notes.txt",
  ];
  assert.deepEqual(ownBackups(names, "PHONEABC123"), [names[0], names[1]]);

  const now = new Date("2026-12-05T12:00:00Z");
  assert.ok(isDue(DEFAULT_SCHEDULE, null, now)); // never backed up: at once
  const last = { at: "2026-12-05T00:00:00Z", ok: true, ok_at: "2026-12-05T00:00:00Z" };
  assert.equal(nextAt(DEFAULT_SCHEDULE, last, now), "2026-12-06T00:00:00Z");
  assert.ok(!isDue(DEFAULT_SCHEDULE, last, now));
  assert.ok(isDue({ ...DEFAULT_SCHEDULE, every_hours: 6 }, last, now));
  assert.equal(nextAt({ ...DEFAULT_SCHEDULE, every_hours: 0 }, last, now), null); // off
  // a failed attempt doesn't count: still due
  assert.ok(isDue(DEFAULT_SCHEDULE, { at: "2026-12-05T11:00:00Z", ok: false, ok_at: "2026-12-01T00:00:00Z" }, now));
});
