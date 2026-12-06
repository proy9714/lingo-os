// The phone's own copy of your data: SQLite (sql.js, compiled to WebAssembly) running the very same migration files as
// the computer (backend/app/db/migrations/main), so it has the same tables, the same change-log triggers and the same
// merge rules (docs/SYNC.md, phase 3). Nothing here touches the browser: phone.ts loads and saves it, and the tests
// run it under Node.
//
// The same class runs the phone's language store (dictionaries, docs/PEERS.md phase A): SQLite's own WebAssembly
// build, on the device's disk, in a worker (sqlite.ts adapts it to the shape below).
import type { SqlValue } from "sql.js";

export type Params = Record<string, unknown> | unknown[];
export type Row = Record<string, SqlValue>;

export interface Migration {
  version: string;
  sql: string;
}

export class DbError extends Error {}

/** What LocalDb needs from a SQLite build: sql.js's Database has exactly this shape. */
export interface SqlStatement {
  bind(values: Record<string, SqlValue> | SqlValue[]): unknown;
  step(): boolean;
  getAsObject(): Record<string, SqlValue>;
  get(): SqlValue[];
  reset(): unknown;
  free(): unknown;
}

export interface SqlDatabase {
  prepare(sql: string): SqlStatement;
  run(sql: string, params?: never): unknown;
  getRowsModified(): number;
  exec(sql: string): unknown;
  export(): Uint8Array;
  close(): void;
}

function bind(params?: Params): Record<string, SqlValue> | SqlValue[] | undefined {
  if (params === undefined) return undefined;
  const convert = (value: unknown): SqlValue => {
    if (value === undefined || value === null) return null;
    if (typeof value === "boolean") return value ? 1 : 0;
    if (typeof value === "number" || typeof value === "string" || value instanceof Uint8Array) return value;
    return JSON.stringify(value);
  };
  if (Array.isArray(params)) return params.map(convert);
  const out: Record<string, SqlValue> = {};
  for (const [name, value] of Object.entries(params)) out[name.startsWith(":") ? name : `:${name}`] = convert(value);
  return out;
}

export class LocalDb {
  readonly db: SqlDatabase;
  /** Called after every write, so the copy can be saved and synced soon after. */
  onWrite: (() => void) | null = null;
  private depth = 0;

  constructor(db: SqlDatabase) {
    this.db = db;
    this.db.exec("PRAGMA foreign_keys = ON");
  }

  all<T = Row>(sql: string, params?: Params): T[] {
    const statement = this.db.prepare(sql);
    try {
      const bound = bind(params);
      if (bound) statement.bind(bound);
      const rows: T[] = [];
      while (statement.step()) rows.push(statement.getAsObject() as T);
      return rows;
    } finally {
      statement.free();
    }
  }

  get<T = Row>(sql: string, params?: Params): T | undefined {
    return this.all<T>(sql, params)[0];
  }

  /** The first column of the first row (null when there's none). */
  value<T extends SqlValue = SqlValue>(sql: string, params?: Params): T | null {
    const statement = this.db.prepare(sql);
    try {
      const bound = bind(params);
      if (bound) statement.bind(bound);
      return statement.step() ? (statement.get()[0] as T) : null;
    } finally {
      statement.free();
    }
  }

  /** Rows of plain values, for queries whose columns have no useful names. */
  rows(sql: string, params?: Params): SqlValue[][] {
    const statement = this.db.prepare(sql);
    try {
      const bound = bind(params);
      if (bound) statement.bind(bound);
      const out: SqlValue[][] = [];
      while (statement.step()) out.push(statement.get());
      return out;
    } finally {
      statement.free();
    }
  }

  run(sql: string, params?: Params): { changes: number; lastId: number } {
    this.db.run(sql, bind(params) as never);
    const changes = this.db.getRowsModified();
    const lastId = Number(this.value("SELECT last_insert_rowid()"));
    if (this.depth === 0) this.onWrite?.();
    return { changes, lastId };
  }

  exec(sql: string): void {
    this.db.exec(sql);
  }

  /** The same statement for many rows, prepared once (a dictionary's import inserts hundreds of thousands). */
  insertMany(sql: string, rows: Params[]): void {
    const statement = this.db.prepare(sql);
    try {
      for (const row of rows) {
        statement.bind(bind(row)!);
        statement.step();
        statement.reset();
      }
    } finally {
      statement.free();
    }
    if (this.depth === 0) this.onWrite?.();
  }

  /** Run `fn` in one transaction (nested calls join it). Rolled back if it throws. */
  tx<T>(fn: () => T): T {
    if (this.depth > 0) {
      this.depth++;
      try {
        return fn();
      } finally {
        this.depth--;
      }
    }
    this.db.exec("BEGIN");
    this.depth = 1;
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    } finally {
      this.depth = 0;
      this.onWrite?.();
    }
  }

  export(): Uint8Array {
    return this.db.export();
  }

  close(): void {
    this.db.close();
  }
}

/**
 * A migration as the phone runs it. The one difference from the computer: the full-text search index (FTS5, used to
 * search inside content on the computer) isn't built into sql.js, so the phone gets a plain table of that name and
 * its triggers do nothing. Content bodies aren't synced (docs/SYNC.md); search on the phone is simpler.
 */
export function forPhone(sql: string): string {
  return sql
    .replace(/CREATE VIRTUAL TABLE content_fts USING fts5\([^;]*\);/g, "CREATE TABLE content_fts (content_fts TEXT, text TEXT);")
    .replace(/INSERT INTO content_fts\s*\([^;]*;/g, "SELECT 1;");
}

/** Apply the migrations this database hasn't had yet, each in one transaction. Returns the versions applied. */
export function migrate(db: LocalDb, migrations: Migration[]): string[] {
  db.exec(
    "CREATE TABLE IF NOT EXISTS schema_migrations (version TEXT PRIMARY KEY, " +
      "applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')))",
  );
  const done = new Set(db.all<{ version: string }>("SELECT version FROM schema_migrations").map((r) => r.version));
  const applied: string[] = [];
  for (const migration of [...migrations].sort((a, b) => a.version.localeCompare(b.version))) {
    if (done.has(migration.version)) continue;
    db.exec("PRAGMA foreign_keys = OFF"); // like the computer's migration runner: ALTERs may rebuild tables
    try {
      db.exec(`BEGIN;\n${forPhone(migration.sql)}\nINSERT INTO schema_migrations(version) VALUES ('${migration.version}');\nCOMMIT;`);
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // already rolled back
      }
      throw new DbError(`migration ${migration.version} failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      db.exec("PRAGMA foreign_keys = ON");
    }
    applied.push(migration.version);
  }
  return applied;
}
