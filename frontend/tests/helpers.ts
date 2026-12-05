// Shared by the phone-copy tests (run with `npm test` in frontend/, under Node: no browser needed).
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import initSqlJs from "sql.js";

import { start } from "../src/local/changelog.ts";
import { LocalDb, migrate, type Migration } from "../src/local/db.ts";
import { preparePacks } from "../src/local/packs.ts";

const here = dirname(fileURLToPath(import.meta.url));
export const ROOT = join(here, "..", "..");
const MIGRATIONS_DIR = join(ROOT, "backend", "app", "db", "migrations", "main");

export const MIGRATIONS: Migration[] = readdirSync(MIGRATIONS_DIR)
  .filter((f) => f.endsWith(".sql"))
  .sort()
  .map((f) => ({ version: f.replace(/\.sql$/, ""), sql: readFileSync(join(MIGRATIONS_DIR, f), "utf-8") }));

const SQL = await initSqlJs();

/** A phone's copy: migrated with the computer's own files, recording changes under `device`. */
export function phone(device = "PHONE", bytes?: Uint8Array): LocalDb {
  const db = new LocalDb(new SQL.Database(bytes));
  migrate(db, MIGRATIONS);
  preparePacks(db);
  start(db, device);
  return db;
}

export function addGerman(db: LocalDb): void {
  db.run("INSERT INTO languages (code, name, native_name, position) VALUES ('de', 'German', 'Deutsch', 1) ON CONFLICT DO NOTHING");
}
