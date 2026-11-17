// A minimal synchronous SQLite interface, so the same probes can run against
// node:sqlite and better-sqlite3. It is a spike seam, not the product's store API.
import { DatabaseSync } from 'node:sqlite';

export type SqlValue = null | number | bigint | string | Uint8Array;
export type Row = Record<string, unknown>;

export interface RunResult {
  changes: number | bigint;
  lastInsertRowid: number | bigint;
}

export interface Statement {
  run(...params: SqlValue[]): RunResult;
  get(...params: SqlValue[]): Row | undefined;
  all(...params: SqlValue[]): Row[];
}

export interface OpenOptions {
  readOnly?: boolean;
}

export interface SqliteDb {
  exec(sql: string): void;
  prepare(sql: string): Statement;
  close(): void;
}

export interface SqliteDriver {
  readonly name: string;
  open(path: string, options?: OpenOptions): SqliteDb;
}

export const driver: SqliteDriver = {
  name: 'node:sqlite',
  open(path, options = {}) {
    const db = new DatabaseSync(path, { readOnly: options.readOnly ?? false });
    return {
      exec: (sql) => {
        db.exec(sql);
      },
      prepare: (sql) => {
        const stmt = db.prepare(sql);
        return {
          run: (...params) => stmt.run(...params),
          get: (...params) => stmt.get(...params),
          all: (...params) => stmt.all(...params),
        };
      },
      close: () => {
        db.close();
      },
    };
  },
};
