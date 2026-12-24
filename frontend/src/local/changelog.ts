// The change log on the phone: the same entries and the same merge rules as backend/app/sync/changelog.py (read
// that file's comments for the why). The triggers that record changes come with the migrations; this file receives
// other devices' entries, says what this copy has, and picks what another device lacks. Keep the two in step:
// backend/tests/test_phone_copy.py runs both on the same entries and compares the results.
import type { SqlValue } from "sql.js";

import { SYNC_SPEC, type EntitySpec } from "../generated/sync-spec.ts";
import type { LocalDb } from "./db.ts";

export const LOG = "change_log";
export const CLOCK = "sync_clock";

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type Data = Record<string, Json>;

export interface Entry {
  hlc: string;
  device: string;
  entity: string;
  key: Json[];
  op: "insert" | "update" | "delete";
  data: Data | null;
}

export interface ReceiveResult {
  applied: number;
  duplicates: number;
  skipped: number;
  errors: { hlc: string; error: string }[];
  moved?: number;
}

export interface MergeErrors {
  count: number;
  last_at: string | null;
  recent: { hlc: string; error: string; at?: string }[];
}

const ENTITIES = SYNC_SPEC.entities;
const TARGETS = SYNC_SPEC.targets;
export const BY_TABLE = new Map(ENTITIES.map((e) => [e.table, e]));

class ReplayError extends Error {}
class Skip extends Error {}

const fieldName = (e: EntitySpec, column: string) => e.refs[column] ?? column;

function tableColumns(db: LocalDb, table: string) {
  return db.all<{ name: string; type: string; notnull: number; pk: number }>(`PRAGMA table_info(${table})`);
}

export function syncedColumns(e: EntitySpec, all: string[]): string[] {
  const skip = new Set(["id", ...e.local]);
  return all.filter((c) => !skip.has(c));
}

function refValue(targetName: string, valueSql: string): string {
  const target = TARGETS[targetName];
  if (target.columns.length === 1) return `(SELECT ${target.columns[0]} FROM ${target.table} WHERE id = ${valueSql})`;
  return `json((SELECT json_array(${target.columns.join(", ")}) FROM ${target.table} WHERE id = ${valueSql}))`;
}

function valueSql(e: EntitySpec, column: string, alias: string): string {
  const ref = e.refs[column];
  return ref ? refValue(ref, `${alias}.${column}`) : `${alias}.${column}`;
}

export const keySql = (e: EntitySpec, alias: string) => `json_array(${e.key.map((c) => valueSql(e, c, alias)).join(", ")})`;

export const imageSql = (e: EntitySpec, columns: string[], alias: string) =>
  `json_object(${columns.map((c) => `'${fieldName(e, c)}', ${valueSql(e, c, alias)}`).join(", ")})`;

/** The rows of a table that sync (settings have a condition: the machine's own settings stay on it). */
const onlySql = (e: EntitySpec, alias: string) => (e.only ? e.only.replaceAll("X.", `${alias}.`) : "1");

const dumps = (value: unknown) => JSON.stringify(value);

// ---------------------------------------------------------------------------------------------------------------
// Running it
// ---------------------------------------------------------------------------------------------------------------

/** Name this device in the clock and switch recording on (the first time, record any rows already there). */
export function start(db: LocalDb, device: string): { device: string; baseline_rows: number; moved: number; compacted: number; caught_up: number } {
  if (!device || device.includes("-")) throw new Error("device id must be non-empty and contain no '-'");
  return db.tx(() => {
    db.run(`UPDATE ${CLOCK} SET device = ? WHERE id = 1`, [device]);
    const baselineAt = db.value(`SELECT baseline_at FROM ${CLOCK} WHERE id = 1`);
    const recorded = baselineAt ? 0 : baseline(db);
    db.run(`UPDATE ${CLOCK} SET capture = 1 WHERE id = 1`);
    return { device, baseline_rows: recorded, moved: canonicalize(db), compacted: compact(db), caught_up: catchUp(db) };
  });
}

/** Rows of tables this app didn't know when their entries arrived (another device was updated first), made from the
 * log now that it does (changelog.catch_up in Python). Returns how many. */
function catchUp(db: LocalDb): number {
  let made = 0;
  const resolver = new Resolver(db);
  for (const e of ENTITIES) {
    if (db.value(`SELECT 1 FROM ${e.table} LIMIT 1`) !== null) continue;
    const rows = db.rows(
      `SELECT l.hlc, l.device_id, l.entity, l.entity_key, l.op, l.data_json FROM ${LOG} l JOIN (SELECT entity_key AS k, MAX(hlc) AS last ` +
        `FROM ${LOG} WHERE entity = ? GROUP BY entity_key) n ON l.entity = ? AND l.entity_key = n.k AND l.hlc = n.last ` +
        "WHERE l.op <> 'delete' ORDER BY l.seq",
      [e.table, e.table],
    );
    if (!rows.length) continue;
    const table = new Table(db, e);
    const before = made;
    db.run(`UPDATE ${CLOCK} SET capture = 0 WHERE id = 1`);
    try {
      for (const row of rows) {
        db.exec("SAVEPOINT entry");
        try {
          if (settle(db, table, toEntry(row), String(row[3]), resolver, true) === "applied") made++;
        } catch {
          db.exec("ROLLBACK TO entry"); // it was noted when it arrived
        }
        db.exec("RELEASE entry");
      }
    } finally {
      db.run(`UPDATE ${CLOCK} SET capture = 1 WHERE id = 1`);
    }
    if (made > before) {
      const noted = mergeErrors(db);
      const left = (noted.recent ?? []).filter((n) => !new RegExp(`^unknown entity or op '?${e.table}\\b`).test(n.error));
      if (left.length !== (noted.recent ?? []).length) {
        clearMergeErrors(db);
        if (left.length) noteErrors(db, left);
      }
    }
  }
  return made;
}

function baseline(db: LocalDb): number {
  db.run(`UPDATE ${CLOCK} SET capture = 0 WHERE id = 1`);
  let total = 0;
  const [millis, counter] = db.rows(`SELECT millis, counter FROM ${CLOCK} WHERE id = 1`)[0] as number[];
  const base = Math.max(Number(millis), Date.now());
  let offset = Number(counter);
  for (const e of ENTITIES) {
    const all = tableColumns(db, e.table).map((c) => c.name);
    const cols = syncedColumns(e, all);
    let image = imageSql(e, cols, "r");
    if (all.includes("id")) image = image.slice(0, -1) + ", '#id', r.id)";
    const n = `(${offset} + row_number() OVER (ORDER BY r.rowid))`;
    const { changes } = db.run(
      `INSERT INTO ${LOG} (hlc, device_id, entity, entity_key, op, data_json) ` +
        `SELECT printf('%016d-%04d-%s', ${base} + ${n} / 10000, ${n} % 10000, c.device), c.device, '${e.table}', ` +
        `${keySql(e, "r")}, 'insert', ${image} FROM ${e.table} r JOIN ${CLOCK} c ON c.id = 1 WHERE ${onlySql(e, "r")} ORDER BY r.rowid`,
    );
    offset += changes;
    total += changes;
  }
  db.run(
    `UPDATE ${CLOCK} SET millis = ?, counter = ?, baseline_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = 1`,
    [base + Math.floor(offset / 10000), offset % 10000],
  );
  return total;
}

export function device(db: LocalDb): string {
  return String(db.value(`SELECT device FROM ${CLOCK} WHERE id = 1`) ?? "");
}

/** For every device this log has entries from, the latest one's stamp: exactly what this copy has. */
export function versions(db: LocalDb): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [device, last] of db.rows(`SELECT device_id, MAX(hlc) FROM ${LOG} GROUP BY device_id`)) out[String(device)] = String(last);
  return out;
}

function toEntry(row: SqlValue[]): Entry {
  const [hlc, device, entity, key, op, data] = row;
  return {
    hlc: String(hlc), device: String(device), entity: String(entity), key: JSON.parse(String(key)) as Json[],
    op: op as Entry["op"], data: data === null ? null : (JSON.parse(String(data)) as Data),
  };
}

/** The entries a device that has `have` lacks, in this log's order; and whether there are more. */
export function missing(db: LocalDb, have: Record<string, string>, limit = 2000): { entries: Entry[]; more: boolean } {
  const rows = db.rows(
    `SELECT l.hlc, l.device_id, l.entity, l.entity_key, l.op, l.data_json FROM ${LOG} l ` +
      "LEFT JOIN json_each(?) h ON h.key = l.device_id WHERE h.value IS NULL OR l.hlc > h.value ORDER BY l.seq LIMIT ?",
    [dumps(have ?? {}), limit + 1],
  );
  return { entries: rows.slice(0, limit).map(toEntry), more: rows.length > limit };
}

/** How many entries a device that has `have` lacks (for a sync's progress). */
export function countMissing(db: LocalDb, have: Record<string, string>): number {
  return Number(
    db.value(
      `SELECT COUNT(*) FROM ${LOG} l LEFT JOIN json_each(?) h ON h.key = l.device_id WHERE h.value IS NULL OR l.hlc > h.value`,
      [dumps(have ?? {})],
    ) ?? 0,
  );
}

export function entries(db: LocalDb): Entry[] {
  return db.rows(`SELECT hlc, device_id, entity, entity_key, op, data_json FROM ${LOG} ORDER BY seq`).map(toEntry);
}

/** Forget what led up to a deletion: a row whose last entry deletes it keeps only that entry (always safe). */
export function compact(db: LocalDb): number {
  return db.run(
    `DELETE FROM ${LOG} WHERE seq IN (SELECT l.seq FROM ${LOG} l JOIN (SELECT entity, entity_key, MAX(hlc) AS last FROM ${LOG} ` +
      `GROUP BY entity, entity_key) k ON k.entity = l.entity AND k.entity_key = l.entity_key JOIN ${LOG} d ON d.hlc = k.last ` +
      "AND d.op = 'delete' WHERE l.hlc < k.last)",
  ).changes;
}

// ---------------------------------------------------------------------------------------------------------------
// One row for the same thing found on two devices (changelog.canonicalize in Python)
// ---------------------------------------------------------------------------------------------------------------

export const ALIAS_TABLE = "sync_aliases";
export const MERGE_ERRORS = "sync.merge_errors"; // a setting of this device only: what a merge couldn't apply

/** Move rows that carry another global id than their natural one to it, recorded like any change; old ids are kept
 * in sync_aliases for entries that still name them. Returns how many rows moved. */
export function canonicalize(db: LocalDb): number {
  const [device, was] = db.rows(`SELECT device, capture FROM ${CLOCK} WHERE id = 1`)[0] ?? ["", 0];
  if (!device) return 0;
  let moved = 0;
  db.run(`UPDATE ${CLOCK} SET capture = 1 WHERE id = 1`);
  try {
    for (const e of ENTITIES) {
      if (!e.natural) continue;
      const rows = db.rows(
        `SELECT id, gid, ${e.natural} FROM ${e.table} WHERE gid IS NOT NULL AND ${e.natural} IS NOT NULL AND gid <> ${e.natural} ORDER BY id`,
      );
      for (const [id, gid, natural] of rows) {
        move(db, e, Number(id), String(gid), String(natural), true);
        db.run(`DELETE FROM ${e.table} WHERE id = ?`, [id]);
        moved++;
      }
    }
  } finally {
    db.run(`UPDATE ${CLOCK} SET capture = ? WHERE id = 1`, [was]);
  }
  return moved;
}

/** Point what points at row `rowId` to the row named `natural` (first copied there when `copy` and there's none), and
 * remember `gid` as an old name of it. False when there was no row to move to. The caller deletes the old row. */
function move(db: LocalDb, e: EntitySpec, rowId: number, gid: string, natural: string, copy: boolean): boolean {
  let target = db.value(`SELECT id FROM ${e.table} WHERE gid = ?`, [natural]);
  if (target === null) {
    if (!copy) return false;
    const names = tableColumns(db, e.table).map((c) => c.name).filter((c) => c !== "id" && c !== "gid").join(", ");
    db.run(`INSERT INTO ${e.table} (${names}, gid) SELECT ${names}, ? FROM ${e.table} WHERE id = ?`, [natural, rowId]);
    target = db.value(`SELECT id FROM ${e.table} WHERE gid = ?`, [natural]);
  } else {
    for (const column of e.keep_max) {
      db.run(`UPDATE ${e.table} SET ${column} = MAX(${column}, (SELECT ${column} FROM ${e.table} WHERE id = ?)) WHERE id = ?`, [rowId, target]);
    }
  }
  for (const [table, column] of e.moves) db.run(`UPDATE ${table} SET ${column} = ? WHERE ${column} = ?`, [target, rowId]);
  db.run(`INSERT OR REPLACE INTO ${ALIAS_TABLE} (entity, alias, gid) VALUES (?, ?, ?)`, [e.table, gid, natural]);
  db.run(`UPDATE ${ALIAS_TABLE} SET gid = ? WHERE entity = ? AND gid = ?`, [natural, e.table, gid]);
  return true;
}

/** A row about to be deleted that another device moved to its natural id: what points at it here follows it. */
function movedAway(db: LocalDb, e: EntitySpec, rowid: number): void {
  if (!e.natural) return;
  const found = db.rows(`SELECT gid, ${e.natural} FROM ${e.table} WHERE rowid = ?`, [rowid])[0];
  if (found && found[0] && found[1] && found[0] !== found[1]) move(db, e, rowid, String(found[0]), String(found[1]), false);
}

/** What merges couldn't apply on this device, kept where the sync screens show it (as the computer does). */
export function mergeErrors(db: LocalDb): MergeErrors {
  const raw = db.value<string>("SELECT value_json FROM app_settings WHERE key = ?", [MERGE_ERRORS]);
  return raw ? (JSON.parse(raw) as MergeErrors) : { count: 0, last_at: null, recent: [] };
}

export function clearMergeErrors(db: LocalDb): void {
  db.run("DELETE FROM app_settings WHERE key = ?", [MERGE_ERRORS]);
}

function noteErrors(db: LocalDb, errors: ReceiveResult["errors"]): void {
  const now = new Date().toISOString();
  const old = mergeErrors(db);
  const value: MergeErrors = { count: (old.count || 0) + errors.length, last_at: now, recent: [...errors.map((e) => ({ ...e, at: now })), ...(old.recent || [])].slice(0, 20) };
  db.run(
    "INSERT INTO app_settings (key, value_json, updated_at) VALUES (?, ?, ?) " +
      "ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at",
    [MERGE_ERRORS, dumps(value), now],
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Receiving another device's entries
// ---------------------------------------------------------------------------------------------------------------

class Resolver {
  private readonly db: LocalDb;
  constructor(db: LocalDb) {
    this.db = db;
  }

  localId(targetName: string, value: Json, create = true): number | null {
    if (value === null || value === undefined) return null;
    const target = TARGETS[targetName];
    const values = target.columns.length > 1 ? value : [value];
    if (!Array.isArray(values) || values.length !== target.columns.length) throw new ReplayError(`bad reference to ${targetName}: ${dumps(value)}`);
    const where = target.columns.map((c) => `${c} = ?`).join(" AND ");
    let found = this.db.value(`SELECT id FROM ${target.table} WHERE ${where}`, values as unknown[]);
    if (found === null && target.columns.length === 1 && target.columns[0] === "gid") {
      // a row that moved to its natural id (canonicalize)
      found = this.db.value(
        `SELECT t.id FROM ${ALIAS_TABLE} a JOIN ${target.table} t ON t.gid = a.gid WHERE a.entity = ? AND a.alias = ?`,
        [target.table, values[0]],
      );
    }
    if (found === null && targetName === "lexeme" && create) {
      ensureLexeme(this.db, String(values[0]), String(values[1]), String(values[2]));
      return Number(this.db.value(`SELECT id FROM ${target.table} WHERE ${where}`, values as unknown[]));
    }
    return found === null ? null : Number(found);
  }
}

/** A word's identity row (dictionary data stays on the computer; only its key travels). */
export function ensureLexeme(db: LocalDb, lang: string, lemma: string, reading: string, pos = "", rank: number | null = null): number {
  db.run(
    "INSERT OR IGNORE INTO lexemes (language_code, lemma, reading, pos, freq_rank, is_proper) VALUES (?, ?, ?, ?, ?, ?)",
    [lang, lemma, reading, pos, rank, pos === "PROPN" ? 1 : 0],
  );
  const [id, known] = db.rows("SELECT id, freq_rank FROM lexemes WHERE language_code = ? AND lemma = ? AND reading = ?", [lang, lemma, reading])[0];
  // a word first met while there was no frequency list gets its rank now
  if (rank !== null && known === null) db.run("UPDATE lexemes SET freq_rank = ? WHERE id = ?", [rank, id]);
  return Number(id);
}

class Table {
  readonly entity: EntitySpec;
  readonly columns: string[];
  readonly nullable: Set<string>;
  readonly byField: Map<string, string>;
  readonly select: string;
  readonly hasId: boolean;
  readonly parents: [number, string][] = [];

  constructor(db: LocalDb, entity: EntitySpec) {
    const info = tableColumns(db, entity.table);
    this.entity = entity;
    this.columns = syncedColumns(entity, info.map((r) => r.name));
    this.nullable = new Set(info.filter((r) => !r.notnull && !r.pk).map((r) => r.name));
    this.hasId = info.some((r) => r.name === "id");
    this.byField = new Map(this.columns.map((c) => [fieldName(entity, c), c]));
    this.select = `SELECT rowid, ${imageSql(entity, this.columns, "r")} FROM ${entity.table} r`;
    entity.key.forEach((column, i) => {
      const targetName = entity.refs[column];
      const target = targetName ? TARGETS[targetName] : undefined;
      const parent = target ? BY_TABLE.get(target.table) : undefined;
      if (parent && target && parent.key.join() === target.columns.join()) this.parents.push([i, parent.table]);
    });
  }
}

function rowWhere(e: EntitySpec, key: Json[], resolver: Resolver): [string, unknown[]] | null {
  if (!Array.isArray(key) || key.length !== e.key.length) throw new ReplayError(`bad key for ${e.table}: ${dumps(key)}`);
  const parts: string[] = [];
  const params: unknown[] = [];
  for (let i = 0; i < e.key.length; i++) {
    const column = e.key[i];
    let value: Json | number | null = key[i];
    if (e.refs[column]) {
      value = resolver.localId(e.refs[column], key[i], e.refs[column] === "lexeme");
      if (value === null) return null;
    }
    parts.push(`r.${column} = ?`);
    params.push(value);
  }
  return [parts.join(" AND "), params];
}

function localValues(table: Table, state: Data, resolver: Resolver): Record<string, unknown> {
  const e = table.entity;
  const values: Record<string, unknown> = {};
  for (const [name, raw] of Object.entries(state)) {
    const column = table.byField.get(name);
    if (column === undefined) continue; // a column this version doesn't have, or a merge note (+x, ^x, #id)
    let value: unknown = raw;
    if (e.refs[column] && raw !== null) {
      const local = resolver.localId(e.refs[column], raw);
      if (local === null) {
        if (table.nullable.has(column)) value = null; // what it pointed at was deleted
        else throw new Skip(name);
      } else value = local;
    } else if (raw !== null && typeof raw === "object") value = dumps(raw);
    values[column] = value;
  }
  return values;
}

const isNumber = (v: unknown): v is number => typeof v === "number";

/** One step of folding a row's entries, oldest first: the same rules as changelog._merge in Python. */
export function merge(e: EntitySpec, state: Data | null, op: string, data: Data | null): Data | null {
  if (op === "delete") return null;
  const d = data ?? {};
  if (state === null) {
    if (op !== "insert") return null;
    return Object.fromEntries(Object.entries(d).filter(([k]) => k[0] !== "+" && k[0] !== "^"));
  }
  const merged: Data = { ...state };
  for (const [name, value] of Object.entries(d)) {
    if (name[0] === "+" || name[0] === "^") continue;
    if (e.sums.includes(name)) {
      const delta = op === "update" ? d[`+${name}`] : value;
      if (isNumber(delta) && isNumber(merged[name])) {
        merged[name] = (merged[name] as number) + delta;
        continue;
      }
    }
    if (name in e.maxes) {
      const seen = op === "update" && `^${name}` in d && d[`^${name}`] === (merged[name] ?? null);
      const current = merged[name] ?? null;
      if (!seen && current !== null && (value === null || (value as number) < (current as number))) continue;
      merged[name] = value;
      for (const companion of e.maxes[name]) if (companion in d || op === "insert") merged[companion] = d[companion] ?? null;
      continue;
    }
    const leader = Object.entries(e.maxes).find(([, companions]) => companions.includes(name))?.[0];
    if (leader !== undefined && leader in d) continue;
    if (op === "insert" && name in merged) continue;
    merged[name] = value;
  }
  return merged;
}

function history(db: LocalDb, table: Table, keyText: string, key: Json[]): [string, string, Data | null][] {
  const out = db
    .rows(`SELECT hlc, op, data_json FROM ${LOG} WHERE entity = ? AND entity_key = ?`, [table.entity.table, keyText])
    .map(([h, op, data]) => [String(h), String(op), data === null ? null : (JSON.parse(String(data)) as Data)] as [string, string, Data | null]);
  for (const [i, parent] of table.parents) {
    const parentKey = String(db.value("SELECT json(?)", [dumps([key[i]])]));
    for (const [h] of db.rows(`SELECT hlc FROM ${LOG} WHERE entity = ? AND entity_key = ? AND op = 'delete'`, [parent, parentKey])) {
      out.push([String(h), "delete", null]);
    }
  }
  return out.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}

function newest(db: LocalDb, table: Table, keyText: string, key: Json[], hlc: string): boolean {
  if (db.value(`SELECT 1 FROM ${LOG} WHERE entity = ? AND entity_key = ? AND hlc > ? LIMIT 1`, [table.entity.table, keyText, hlc]) !== null) return false;
  for (const [i, parent] of table.parents) {
    const parentKey = String(db.value("SELECT json(?)", [dumps([key[i]])]));
    if (db.value(`SELECT 1 FROM ${LOG} WHERE entity = ? AND entity_key = ? AND op = 'delete' AND hlc > ? LIMIT 1`, [parent, parentKey, hlc]) !== null) {
      return false;
    }
  }
  return true;
}

function constraint(error: unknown, table: string): never {
  throw new ReplayError(`${table}: ${error instanceof Error ? error.message.slice(0, 200) : String(error)}`);
}

function settle(db: LocalDb, table: Table, item: Entry, keyText: string, resolver: Resolver, whole = false): "applied" | "skipped" {
  const e = table.entity;
  const located = rowWhere(e, item.key, resolver);
  const row = located ? db.rows(`${table.select} WHERE ${located[0]}`, located[1])[0] : undefined;
  let state: Data | null;
  if (!whole && newest(db, table, keyText, item.key, item.hlc)) {
    state = merge(e, row ? (JSON.parse(String(row[1])) as Data) : null, item.op, item.data);
  } else {
    state = null;
    for (const [, op, data] of history(db, table, keyText, item.key)) state = merge(e, state, op, data);
  }
  if (state === null) {
    if (!row) return "skipped";
    movedAway(db, e, Number(row[0]));
    db.run(`DELETE FROM ${e.table} WHERE rowid = ?`, [row[0]]);
    return "applied";
  }
  if (!located) return "skipped";
  let values: Record<string, unknown>;
  try {
    values = localValues(table, state, resolver);
  } catch (error) {
    if (!(error instanceof Skip)) throw error;
    if (row) db.run(`DELETE FROM ${e.table} WHERE rowid = ?`, [row[0]]);
    return "skipped";
  }
  if (!row) {
    e.key.forEach((column, i) => {
      if (!(column in values)) values[column] = located[1][i];
    });
    const hint = state["#id"];
    if (table.hasId && typeof hint === "number" && Number.isInteger(hint) && db.value(`SELECT 1 FROM ${e.table} WHERE id = ?`, [hint]) === null) {
      values.id = hint;
    }
    const names = Object.keys(values);
    try {
      db.run(`INSERT INTO ${e.table} (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`, names.map((n) => values[n]));
    } catch (error) {
      // a session of a history file imported on this device too, under the random name an older version gave it
      if (e.table === "activity_sessions" && values.tracking === "import" &&
        db.value("SELECT 1 FROM activity_sessions WHERE tracking = 'import' AND external_ref = ?", [values.external_ref ?? null]) !== null) return "skipped";
      constraint(error, e.table);
    }
    return "applied";
  }
  const current = localValues(table, JSON.parse(String(row[1])) as Data, resolver);
  const changed = Object.keys(values).filter((c) => current[c] !== values[c]);
  if (changed.length) {
    try {
      db.run(`UPDATE ${e.table} SET ${changed.map((c) => `${c} = ?`).join(", ")} WHERE rowid = ?`, [...changed.map((c) => values[c]), row[0]]);
    } catch (error) {
      constraint(error, e.table);
    }
  }
  return "applied";
}

function advanceClock(db: LocalDb, newestStamp: string): void {
  const [millis, counter] = newestStamp.split("-", 2).map(Number);
  db.run(
    `UPDATE ${CLOCK} SET counter = CASE WHEN ? > millis THEN ? WHEN ? = millis THEN MAX(counter, ?) ELSE counter END, ` +
      "millis = MAX(millis, ?) WHERE id = 1",
    [millis, counter, millis, counter, millis],
  );
}

/** Take entries from another device, in the order given, and merge them in (see changelog.receive in Python). */
export function receive(db: LocalDb, items: Entry[]): ReceiveResult {
  const resolver = new Resolver(db);
  const tables = new Map<string, Table>();
  const result: ReceiveResult = { applied: 0, duplicates: 0, skipped: 0, errors: [] };
  return db.tx(() => {
    const was = db.value(`SELECT capture FROM ${CLOCK} WHERE id = 1`);
    db.run(`UPDATE ${CLOCK} SET capture = 0 WHERE id = 1`);
    let newestStamp = "";
    try {
      for (const item of items) {
        const hlc = String(item.hlc);
        if (db.value(`SELECT 1 FROM ${LOG} WHERE hlc = ?`, [hlc]) !== null) {
          result.duplicates++;
          continue;
        }
        const keyText = String(db.value("SELECT json(?)", [dumps(item.key)]));
        db.run(`INSERT INTO ${LOG} (hlc, device_id, entity, entity_key, op, data_json) VALUES (?, ?, ?, ?, ?, ?)`, [
          hlc, item.device, item.entity, keyText, item.op, item.data === null || item.data === undefined ? null : dumps(item.data),
        ]);
        if (hlc > newestStamp) newestStamp = hlc;
        const entity = BY_TABLE.get(item.entity);
        if (!entity || !["insert", "update", "delete"].includes(item.op)) {
          result.errors.push({ hlc, error: `unknown entity or op ${item.entity} ${item.op}` });
          continue;
        }
        let table = tables.get(entity.table);
        if (!table) tables.set(entity.table, (table = new Table(db, entity)));
        db.exec("SAVEPOINT entry");
        try {
          result[settle(db, table, item, keyText, resolver)]++;
          db.exec("RELEASE entry");
        } catch (error) {
          db.exec("ROLLBACK TO entry");
          db.exec("RELEASE entry");
          result.errors.push({ hlc, error: (error instanceof Error ? error.message : String(error)).slice(0, 300) });
        }
      }
      if (newestStamp) advanceClock(db, newestStamp); // before the moves below, recorded after what was received
      if (result.errors.length) noteErrors(db, result.errors);
    } finally {
      db.run(`UPDATE ${CLOCK} SET capture = ? WHERE id = 1`, [was]);
    }
    if (Number(was)) result.moved = canonicalize(db); // the same show that arrived from another device: one row again
    return result;
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Comparing (tests, and the phone's own check)
// ---------------------------------------------------------------------------------------------------------------

export function snapshot(db: LocalDb): Record<string, Record<string, Data>> {
  const out: Record<string, Record<string, Data>> = {};
  for (const e of ENTITIES) {
    const cols = syncedColumns(e, tableColumns(db, e.table).map((c) => c.name));
    const rows = db.rows(`SELECT ${keySql(e, "r")}, ${imageSql(e, cols, "r")} FROM ${e.table} r WHERE ${onlySql(e, "r")}`);
    out[e.table] = Object.fromEntries(rows.map(([key, image]) => [String(key), JSON.parse(String(image)) as Data]));
  }
  return out;
}
