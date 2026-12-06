// SQLite's own WebAssembly build (@sqlite.org/sqlite-wasm) in the shape LocalDb expects (sql.js's), so the same code
// runs on either: sql.js for your own data (kept in memory, saved to IndexedDB), this one for the language store,
// which is too big for memory and lives on the device's disk (OPFS) in a worker (docs/PEERS.md, phase A).
import type { BindingSpec, Database, Sqlite3Static } from "@sqlite.org/sqlite-wasm";

import type { SqlDatabase, SqlStatement } from "./db.ts";

export function fromOo1(sqlite3: Sqlite3Static, db: Database): SqlDatabase {
  return {
    prepare(sql: string): SqlStatement {
      const statement = db.prepare(sql);
      return {
        bind: (values) => statement.bind(values as BindingSpec),
        step: () => statement.step(),
        getAsObject: () => statement.get({}) as ReturnType<SqlStatement["getAsObject"]>,
        get: () => statement.get([]) as ReturnType<SqlStatement["get"]>,
        reset: () => statement.reset(),
        free: () => statement.finalize(),
      };
    },
    run: (sql: string, params?: never) => db.exec({ sql, bind: params as BindingSpec | undefined }),
    getRowsModified: () => Number(db.changes()),
    exec: (sql: string) => db.exec(sql),
    export: () => sqlite3.capi.sqlite3_js_db_export(db),
    close: () => db.close(),
  };
}
