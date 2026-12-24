// A phone, driven by a test on the computer (backend/tests/test_phone_copy.py): run with
//   node frontend/tests/tools/phone-device.ts plan.json
// The plan names where the phone's database is kept between runs and lists steps: receive entries, keep a pack from
// the computer, call the local API, take a snapshot, list what another device lacks. Results are written to plan.results as JSON.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import { answer, LocalApiError } from "../../src/local/api.ts";
import { exportBundle, importBundle } from "../../src/local/bundle.ts";
import { device, missing, receive, snapshot, versions, type Entry } from "../../src/local/changelog.ts";
import { makeBackup, readBackup } from "../../src/local/backup.ts";
import { importBookFile } from "../../src/local/books.ts";
import { listOwnFiles, shareFiles } from "../../src/local/file-sync.ts";
import { setDisk } from "../../src/local/library-files.ts";
import { syncFolder } from "../../src/local/folder-sync.ts";
import { packVersions, storePack, type PackName } from "../../src/local/packs.ts";
import type { Folder } from "../../src/sync/folder.ts";
import { phone } from "../helpers.ts";

interface Step {
  receive?: string;
  call?: [string, string, Record<string, unknown> | null];
  snapshot?: boolean;
  missing?: Record<string, string>;
  versions?: boolean;
  pack?: [PackName, string, string, string]; // name, language, version, file with the body
  importFile?: [string, string | null]; // a sync file and its passphrase
  exportFile?: [string, string | null, string | null]; // where, passphrase, to which device
  backup?: string; // write a backup of the phone there
  restore?: [string, string]; // put a backup back, then go on under a new name in the log
  readBackup?: string; // only check whether the phone would take a backup
  tables?: boolean; // every row of every table
  folderSync?: [string, string | null]; // sync with a shared folder on disk, and its passphrase
  addBook?: [string, string]; // add a file on disk to the phone's library, for a language
  listFiles?: boolean; // list the phone's own files in the log
  shareFiles?: [string, string | null]; // files through a shared folder, and its passphrase
  packVersions?: string; // the packs the phone keeps for a language
  name?: string;
}

interface Plan {
  db: string;
  device: string;
  results: string;
  steps: Step[];
}

/** A folder on disk, as the Android app's Folder plugin shows a chosen folder. */
function diskFolder(root: string): Folder {
  return {
    where: root,
    list: async (dir = "") => {
      const at = join(root, dir);
      if (!existsSync(at)) return [];
      return readdirSync(at, { withFileTypes: true }).map((d) => {
        const info = statSync(join(at, d.name));
        return { name: d.name, bytes: d.isDirectory() ? 0 : info.size, modified: info.mtimeMs, dir: d.isDirectory() };
      });
    },
    write: async (path, data) => {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), data);
    },
    read: async (path) => new Uint8Array(readFileSync(join(root, path))),
    remove: async (path) => rmSync(join(root, path), { force: true }),
  };
}

const plan = JSON.parse(readFileSync(process.argv[2], "utf-8")) as Plan;
// the phone's own disk, beside its database
const ownDisk = `${plan.db}-disk`;
setDisk({
  write: async (path, data) => {
    mkdirSync(dirname(join(ownDisk, path)), { recursive: true });
    writeFileSync(join(ownDisk, path), data instanceof Blob ? new Uint8Array(await data.arrayBuffer()) : data);
  },
  read: async (path) => (existsSync(join(ownDisk, path)) ? new Blob([new Uint8Array(readFileSync(join(ownDisk, path)))]) : null),
  remove: async (path) => rmSync(join(ownDisk, path), { force: true, recursive: true }),
  free: async () => null,
});
let db = phone(plan.device, existsSync(plan.db) ? new Uint8Array(readFileSync(plan.db)) : undefined);
const results: Record<string, unknown> = {};

for (const [i, step] of plan.steps.entries()) {
  const name = step.name ?? String(i);
  if (step.receive) results[name] = receive(db, JSON.parse(readFileSync(step.receive, "utf-8")) as Entry[]);
  else if (step.call) {
    const [method, path, body] = step.call;
    const url = new URL(path, "http://phone");
    try {
      results[name] = { status: 200, json: await answer(db, method, url.pathname, url.searchParams, body) };
    } catch (error) {
      if (!(error instanceof LocalApiError)) throw error;
      results[name] = { status: error.status, json: { detail: error.message } };
    }
  } else if (step.snapshot) results[name] = snapshot(db);
  else if (step.missing) results[name] = missing(db, step.missing, 100_000).entries;
  else if (step.versions) results[name] = versions(db);
  else if (step.backup) {
    const made = await makeBackup(db, device(db), { "lingo.remote": "{\"device\":\"HUB\"}" });
    writeFileSync(step.backup, made.data);
    results[name] = made.manifest;
  } else if (step.restore) {
    const found = await readBackup(new Uint8Array(readFileSync(step.restore[0])));
    db = phone(step.restore[1], found.db); // phone() migrates and starts recording under the name given
    results[name] = { manifest: found.manifest, local: found.local, device: device(db) };
  } else if (step.readBackup) {
    try {
      results[name] = { ok: true, manifest: (await readBackup(new Uint8Array(readFileSync(step.readBackup)))).manifest };
    } catch (error) {
      results[name] = { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  } else if (step.tables) {
    const out: Record<string, unknown[]> = {};
    for (const [table] of db.rows("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")) {
      out[String(table)] = db.rows(`SELECT * FROM "${String(table)}"`).map((r) => JSON.stringify(r)).sort();
    }
    results[name] = out;
  } else if (step.importFile) results[name] = await importBundle(db, new Uint8Array(readFileSync(step.importFile[0])), step.importFile[1]);
  else if (step.exportFile) {
    const [file, passphrase, to] = step.exportFile;
    const { data, entries } = await exportBundle(db, { passphrase, to });
    writeFileSync(file, data);
    results[name] = { entries };
  } else if (step.folderSync) {
    try {
      results[name] = await syncFolder(db, diskFolder(step.folderSync[0]), step.folderSync[0], step.folderSync[1]);
    } catch (error) {
      results[name] = { error: error instanceof Error ? error.message : String(error) };
    }
  } else if (step.addBook) {
    const file = step.addBook[0];
    results[name] = await importBookFile(db, step.addBook[1], basename(file), new Uint8Array(readFileSync(file)));
  } else if (step.listFiles) results[name] = await listOwnFiles(db);
  else if (step.shareFiles) results[name] = await shareFiles(db, diskFolder(step.shareFiles[0]), device(db), step.shareFiles[1]);
  else if (step.packVersions) results[name] = packVersions(db, step.packVersions);
  else if (step.pack) {
    const [packName, lang, version, file] = step.pack;
    storePack(db, packName, lang, version, JSON.parse(readFileSync(file, "utf-8")));
  }
}

writeFileSync(plan.db, db.export());
writeFileSync(plan.results, JSON.stringify(results));
