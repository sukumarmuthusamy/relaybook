import Database from 'better-sqlite3';
import type { Row, SqliteDriver } from '../sqlite/driver.ts';

const asRow = (value: unknown): Row | undefined =>
  value === undefined ? undefined : (value as Row);

export const driver: SqliteDriver = {
  name: 'better-sqlite3',
  open(path, options = {}) {
    const db = new Database(path, { readonly: options.readOnly ?? false });
    return {
      exec: (sql) => {
        db.exec(sql);
      },
      prepare: (sql) => {
        const stmt = db.prepare(sql);
        return {
          run: (...params) => stmt.run(...params),
          get: (...params) => asRow(stmt.get(...params)),
          all: (...params) => stmt.all(...params) as Row[],
        };
      },
      close: () => {
        db.close();
      },
    };
  },
};
