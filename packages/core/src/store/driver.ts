// The SQLite driver: node:sqlite behind a small interface, so the store never touches
// the module directly and another driver could take its place.
//
// Node 26 renamed `DatabaseSync` to `Database` and kept the old name as a deprecated
// alias (DEP0210). The class is picked at run time so neither name warns.

import * as sqlite from 'node:sqlite';

export type SqlValue = null | number | bigint | string | Uint8Array;
export type Row = Record<string, SqlValue>;

export interface Statement {
  run(...params: SqlValue[]): { changes: number | bigint };
  get(...params: SqlValue[]): Row | undefined;
  all(...params: SqlValue[]): Row[];
}

export interface Db {
  readonly path: string;
  exec(sql: string): void;
  /** Prepared statements are cached by their SQL text for the life of the connection. */
  prepare(sql: string): Statement;
  /** Runs `fn` in one write transaction; an error rolls it back and is rethrown. */
  transaction<T>(fn: () => T): T;
  close(): void;
}

export interface OpenOptions {
  readOnly?: boolean;
  /** How long a write waits for another connection's lock, in milliseconds. */
  busyTimeoutMs?: number;
}

/** The oldest SQLite the store is tested with (Node 24.15.0 ships 3.51). */
export const MIN_SQLITE = '3.45.0';

export class StoreError extends Error {
  readonly fix: string;
  readonly code: string;
  constructor(code: string, message: string, fix: string) {
    super(message);
    this.name = 'StoreError';
    this.code = code;
    this.fix = fix;
  }
}

type DatabaseClass = typeof sqlite.DatabaseSync;

/** The node:sqlite class this Node has: `Database` on 26 and later, else `DatabaseSync`. */
export function databaseClass(mod: Readonly<Record<string, unknown>> = sqlite): {
  name: string;
  ctor: DatabaseClass;
} {
  for (const name of ['Database', 'DatabaseSync']) {
    const candidate = mod[name];
    if (typeof candidate === 'function') return { name, ctor: candidate as DatabaseClass };
  }
  throw new StoreError(
    'sqlite-missing',
    'This Node has no node:sqlite database class.',
    'Use Node 24.15.0 or later.',
  );
}

function isSqlValue(v: unknown): v is SqlValue {
  return (
    v === null ||
    typeof v === 'number' ||
    typeof v === 'bigint' ||
    typeof v === 'string' ||
    v instanceof Uint8Array
  );
}

/**
 * node:sqlite binds every JS number as a REAL. FTS5 ignores a rowid constraint whose
 * value isn't an INTEGER, and because it told SQLite it would apply the constraint,
 * nothing else does: `MATCH ? AND rowid = ?` returns every match (seen on SQLite
 * 3.51.2).
 * Whole numbers are bound as bigints, so they arrive as INTEGER everywhere.
 */
export function bindValue(v: SqlValue): SqlValue {
  return typeof v === 'number' && Number.isSafeInteger(v) ? BigInt(v) : v;
}

const bind = (params: SqlValue[]): SqlValue[] => params.map(bindValue);

function toRow(value: unknown): Row {
  const out: Row = {};
  if (typeof value !== 'object' || value === null) return out;
  for (const [k, v] of Object.entries(value)) out[k] = isSqlValue(v) ? v : null;
  return out;
}

/** Compares dotted versions numerically: negative when a < b. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

export interface SqliteInfo {
  className: string;
  version: string;
  fts5: boolean;
}

let cachedInfo: SqliteInfo | undefined;

/** Facts about the SQLite this Node ships, for `doctor` and the open-time checks. */
export function sqliteInfo(): SqliteInfo {
  if (cachedInfo !== undefined) return cachedInfo;
  const { name, ctor } = databaseClass();
  const db = new ctor(':memory:');
  try {
    const version = String(db.prepare('SELECT sqlite_version() AS v').get()?.['v']);
    let fts5 = true;
    try {
      db.exec('CREATE VIRTUAL TABLE t USING fts5(x)');
    } catch {
      fts5 = false;
    }
    cachedInfo = { className: name, version, fts5 };
    return cachedInfo;
  } finally {
    db.close();
  }
}

/** Opens a database file, or ':memory:', and checks the SQLite version and FTS5. */
export function openDb(file: string, options: OpenOptions = {}): Db {
  const info = sqliteInfo();
  if (compareVersions(info.version, MIN_SQLITE) < 0) {
    throw new StoreError(
      'sqlite-old',
      `SQLite ${info.version} is older than ${MIN_SQLITE}.`,
      'Use Node 24.15.0 or later.',
    );
  }
  if (!info.fts5) {
    throw new StoreError(
      'sqlite-no-fts5',
      'This SQLite was built without FTS5.',
      'Use an official Node 24.15.0 or later build.',
    );
  }
  const { ctor } = databaseClass();
  const raw = new ctor(file, {
    readOnly: options.readOnly ?? false,
    timeout: options.busyTimeoutMs ?? 5_000,
    enableForeignKeyConstraints: true,
  });
  const cache = new Map<string, Statement>();
  let depth = 0;
  const db: Db = {
    path: file,
    exec(sql) {
      raw.exec(sql);
    },
    prepare(sql) {
      let stmt = cache.get(sql);
      if (stmt === undefined) {
        const s = raw.prepare(sql);
        stmt = {
          run: (...params) => {
            const r = s.run(...bind(params));
            return { changes: r.changes };
          },
          get: (...params) => {
            const r: unknown = s.get(...bind(params));
            return r === undefined ? undefined : toRow(r);
          },
          all: (...params) => s.all(...bind(params)).map(toRow),
        };
        cache.set(sql, stmt);
      }
      return stmt;
    },
    transaction(fn) {
      if (depth > 0) return fn();
      raw.exec('BEGIN IMMEDIATE');
      depth++;
      try {
        const out = fn();
        raw.exec('COMMIT');
        return out;
      } catch (err) {
        if (raw.isTransaction) raw.exec('ROLLBACK');
        throw err;
      } finally {
        depth--;
      }
    },
    close() {
      cache.clear();
      if (raw.isOpen) raw.close();
    },
  };
  return db;
}
