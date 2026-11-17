// Feature probes shared by the node:sqlite and better-sqlite3 spikes. Each probe
// throws on failure. Results feed docs/decisions/0001-sqlite.md.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, renameSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SqliteDb, SqliteDriver } from './driver.ts';

export interface ProbeContext {
  driver: SqliteDriver;
  /** File URL or path of the module that exports `driver`, for child processes. */
  driverModule: string;
  /** A fresh empty directory for this probe. */
  dir: string;
}

export interface Probe {
  name: string;
  run(ctx: ProbeContext): void | Promise<void>;
}

const workerPath = fileURLToPath(new URL('./worker.ts', import.meta.url));

function memory(ctx: ProbeContext): SqliteDb {
  return ctx.driver.open(':memory:');
}

function count(db: SqliteDb, sql: string, ...params: string[]): number {
  const row = db.prepare(sql).get(...params);
  const n = row?.['n'];
  assert.ok(typeof n === 'number' || typeof n === 'bigint', `expected a count from: ${sql}`);
  return Number(n);
}

function ids(db: SqliteDb, sql: string, ...params: string[]): number[] {
  return db
    .prepare(sql)
    .all(...params)
    .map((row) => Number(row['rowid'] ?? row['id']));
}

interface Child {
  exited: Promise<number | null>;
  stdout: () => string;
  stderr: () => string;
  endStdin: () => void;
}

function startWorker(ctx: ProbeContext, mode: string, dbPath: string): Child {
  const child = spawn(process.execPath, [workerPath, ctx.driverModule, mode, dbPath], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let out = '';
  let err = '';
  child.stdout.setEncoding('utf8').on('data', (d: string) => (out += d));
  child.stderr.setEncoding('utf8').on('data', (d: string) => (err += d));
  const exited = new Promise<number | null>((resolve, reject) => {
    child.on('error', reject);
    child.on('exit', (code) => {
      resolve(code);
    });
  });
  return {
    exited,
    stdout: () => out,
    stderr: () => err,
    endStdin: () => child.stdin.end(),
  };
}

async function waitFor(check: () => boolean, timeoutMs: number, what: string): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

export const probes: Probe[] = [
  {
    name: 'fts5 unicode61 with remove_diacritics 2',
    run(ctx) {
      const db = memory(ctx);
      db.exec(
        "CREATE VIRTUAL TABLE f USING fts5(body, tokenize = 'unicode61 remove_diacritics 2')",
      );
      const insert = db.prepare('INSERT INTO f (rowid, body) VALUES (?, ?)');
      insert.run(1, 'Café crème near the façade');
      insert.run(2, 'plain text without accents');
      assert.deepEqual(ids(db, 'SELECT rowid FROM f WHERE f MATCH ?', 'cafe'), [1]);
      assert.deepEqual(ids(db, 'SELECT rowid FROM f WHERE f MATCH ?', 'FACADE'), [1]);
      db.close();
    },
  },
  {
    name: 'fts5 trigram substring search',
    run(ctx) {
      const db = memory(ctx);
      db.exec("CREATE VIRTUAL TABLE f USING fts5(body, tokenize = 'trigram')");
      const insert = db.prepare('INSERT INTO f (rowid, body) VALUES (?, ?)');
      insert.run(1, 'src/adapters/codexRollout.ts');
      insert.run(2, 'packages/core/journal.ts');
      assert.deepEqual(ids(db, 'SELECT rowid FROM f WHERE f MATCH ?', 'xRoll'), [1]);
      assert.deepEqual(ids(db, "SELECT rowid FROM f WHERE body LIKE '%journ%'"), [2]);
      db.close();
    },
  },
  {
    name: 'bm25 with column weights',
    run(ctx) {
      const db = memory(ctx);
      db.exec('CREATE VIRTUAL TABLE f USING fts5(title, body)');
      const insert = db.prepare('INSERT INTO f (rowid, title, body) VALUES (?, ?, ?)');
      insert.run(1, 'notes', 'the migration failed on windows');
      insert.run(2, 'migration', 'notes about the release');
      const weighted = ids(
        db,
        'SELECT rowid FROM f WHERE f MATCH ? ORDER BY bm25(f, 10.0, 1.0)',
        'migration',
      );
      assert.deepEqual(weighted, [2, 1]);
      const reversed = ids(
        db,
        'SELECT rowid FROM f WHERE f MATCH ? ORDER BY bm25(f, 1.0, 10.0)',
        'migration',
      );
      assert.deepEqual(reversed, [1, 2]);
      db.close();
    },
  },
  {
    name: 'external-content fts5 kept in sync by triggers',
    run(ctx) {
      const db = memory(ctx);
      db.exec(`
        CREATE TABLE passages (id INTEGER PRIMARY KEY, body TEXT NOT NULL);
        CREATE VIRTUAL TABLE passages_fts USING fts5(body, content = 'passages', content_rowid = 'id');
        CREATE TRIGGER passages_ai AFTER INSERT ON passages BEGIN
          INSERT INTO passages_fts (rowid, body) VALUES (new.id, new.body);
        END;
        CREATE TRIGGER passages_ad AFTER DELETE ON passages BEGIN
          INSERT INTO passages_fts (passages_fts, rowid, body) VALUES ('delete', old.id, old.body);
        END;
        CREATE TRIGGER passages_au AFTER UPDATE ON passages BEGIN
          INSERT INTO passages_fts (passages_fts, rowid, body) VALUES ('delete', old.id, old.body);
          INSERT INTO passages_fts (rowid, body) VALUES (new.id, new.body);
        END;
      `);
      const insert = db.prepare('INSERT INTO passages (id, body) VALUES (?, ?)');
      insert.run(1, 'handoff from claude');
      insert.run(2, 'review from codex');
      const match = 'SELECT rowid FROM passages_fts WHERE passages_fts MATCH ? ORDER BY rowid';
      assert.deepEqual(ids(db, match, 'codex'), [2]);
      db.prepare('UPDATE passages SET body = ? WHERE id = ?').run('review from cursor', 2);
      assert.deepEqual(ids(db, match, 'codex'), []);
      assert.deepEqual(ids(db, match, 'cursor'), [2]);
      db.prepare('DELETE FROM passages WHERE id = ?').run(1);
      assert.deepEqual(ids(db, match, 'handoff'), []);
      db.exec("INSERT INTO passages_fts (passages_fts) VALUES ('integrity-check')");
      db.exec("INSERT INTO passages_fts (passages_fts) VALUES ('rebuild')");
      assert.deepEqual(ids(db, match, 'cursor'), [2]);
      db.close();
    },
  },
  {
    name: 'snippet and highlight',
    run(ctx) {
      const db = memory(ctx);
      db.exec('CREATE VIRTUAL TABLE f USING fts5(body)');
      db.prepare('INSERT INTO f (rowid, body) VALUES (1, ?)').run(
        'one two three four five six seven eight nine ten lock eleven twelve',
      );
      const row = db
        .prepare(
          "SELECT highlight(f, 0, '[', ']') AS h, snippet(f, 0, '[', ']', '...', 4) AS s FROM f WHERE f MATCH 'lock'",
        )
        .get();
      assert.ok(row);
      assert.match(String(row['h']), /ten \[lock\] eleven/);
      assert.match(String(row['s']), /\[lock\]/);
      assert.match(String(row['s']), /\.\.\./);
      db.close();
    },
  },
  {
    name: 'transactions and rollback',
    run(ctx) {
      const db = memory(ctx);
      db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT UNIQUE)');
      db.prepare('INSERT INTO t (v) VALUES (?)').run('a');
      db.exec('BEGIN');
      db.prepare('INSERT INTO t (v) VALUES (?)').run('b');
      assert.throws(() => db.prepare('INSERT INTO t (v) VALUES (?)').run('a'));
      db.exec('ROLLBACK');
      assert.equal(count(db, 'SELECT count(*) AS n FROM t'), 1);
      db.exec('SAVEPOINT s1');
      db.prepare('INSERT INTO t (v) VALUES (?)').run('c');
      db.exec('ROLLBACK TO s1');
      db.exec('RELEASE s1');
      assert.equal(count(db, 'SELECT count(*) AS n FROM t'), 1);
      db.close();
    },
  },
  {
    name: 'user_version migrations',
    run(ctx) {
      const path = join(ctx.dir, 'migrate.db');
      const version = (db: SqliteDb): number =>
        count(db, 'SELECT user_version AS n FROM pragma_user_version');
      // Each migration is a list of statements. The version is bumped inside the
      // same transaction, so a failing statement must undo the bump as well.
      const migrate = (db: SqliteDb, migrations: readonly (readonly string[])[]): number => {
        let current = version(db);
        while (current < migrations.length) {
          const steps = migrations[current];
          assert.ok(steps !== undefined);
          db.exec('BEGIN');
          try {
            db.exec(`PRAGMA user_version = ${String(current + 1)}`);
            for (const sql of steps) db.exec(sql);
            db.exec('COMMIT');
          } catch (error) {
            db.exec('ROLLBACK');
            throw error;
          }
          current++;
        }
        return current;
      };
      const good = [
        ['CREATE TABLE events (id INTEGER PRIMARY KEY, kind TEXT)'],
        ['ALTER TABLE events ADD COLUMN at TEXT'],
      ];
      const first = ctx.driver.open(path);
      assert.equal(migrate(first, good), 2);
      first.close();
      const second = ctx.driver.open(path);
      assert.equal(migrate(second, good), 2);
      const cols = second
        .prepare('SELECT name FROM pragma_table_info(?)')
        .all('events')
        .map((r) => r['name']);
      assert.deepEqual(cols, ['id', 'kind', 'at']);

      // Migration 3 creates a table, then fails on its second statement.
      const broken = [
        ...good,
        ['CREATE TABLE notes (id INTEGER PRIMARY KEY)', 'INSERT INTO missing_table VALUES (1)'],
      ];
      assert.throws(() => migrate(second, broken), /missing_table/);
      assert.equal(version(second), 2, 'user_version must roll back with the failed migration');
      assert.equal(
        count(second, "SELECT count(*) AS n FROM sqlite_master WHERE name = 'notes'"),
        0,
      );
      second.close();

      // The rollback is durable: a fresh connection sees version 2, and a fixed
      // migration 3 then applies cleanly.
      const third = ctx.driver.open(path);
      assert.equal(version(third), 2);
      const fixed = [...good, ['CREATE TABLE notes (id INTEGER PRIMARY KEY)']];
      assert.equal(migrate(third, fixed), 3);
      third.close();
    },
  },
  {
    name: 'json functions',
    run(ctx) {
      const db = memory(ctx);
      const row = db
        .prepare(
          "SELECT json_extract(?, '$.tool') AS tool, (SELECT count(*) FROM json_each(?, '$.files')) AS n",
        )
        .get(
          '{"tool":"codex","files":["a.ts","b.ts"]}',
          '{"tool":"codex","files":["a.ts","b.ts"]}',
        );
      assert.ok(row);
      assert.equal(row['tool'], 'codex');
      assert.equal(Number(row['n']), 2);
      const valid = db.prepare("SELECT json_valid('{oops') AS n").get();
      assert.equal(Number(valid?.['n']), 0);
      db.close();
    },
  },
  {
    name: 'wal mode on a file database',
    run(ctx) {
      const path = join(ctx.dir, 'wal.db');
      const db = ctx.driver.open(path);
      const mode = db.prepare('PRAGMA journal_mode = wal').get();
      assert.equal(mode?.['journal_mode'], 'wal');
      db.exec('CREATE TABLE t (v TEXT)');
      db.prepare('INSERT INTO t VALUES (?)').run('x');
      assert.ok(existsSync(`${path}-wal`));
      db.close();
    },
  },
  {
    name: 'concurrent writer process and reader with busy_timeout',
    async run(ctx) {
      const path = join(ctx.dir, 'concurrent.db');
      const setup = ctx.driver.open(path);
      setup.prepare('PRAGMA journal_mode = wal').get();
      setup.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
      setup.close();

      const child = startWorker(ctx, 'write', path);
      const reader = ctx.driver.open(path);
      reader.prepare('PRAGMA busy_timeout = 5000').get();
      const state = { done: false };
      let reads = 0;
      void child.exited.then(() => {
        state.done = true;
      });
      while (!state.done) {
        count(reader, 'SELECT count(*) AS n FROM t');
        reads++;
        await new Promise((r) => setTimeout(r, 5));
      }
      const code = await child.exited;
      assert.equal(code, 0, `writer failed: ${child.stderr()}`);
      assert.equal(count(reader, 'SELECT count(*) AS n FROM t'), 200);
      assert.ok(reads > 0);
      reader.close();
    },
  },
  {
    name: 'read-only open of a live wal database, and snapshot copy',
    async run(ctx) {
      const path = join(ctx.dir, 'live.db');
      const child = startWorker(ctx, 'hold', path);
      try {
        await waitFor(() => child.stdout().includes('ready'), 10_000, 'worker to hold the db');
        assert.ok(existsSync(`${path}-wal`), 'expected a -wal file while the writer is open');

        const ro = ctx.driver.open(path, { readOnly: true });
        assert.equal(count(ro, 'SELECT count(*) AS n FROM t'), 50);
        assert.throws(() => ro.prepare('INSERT INTO t (v) VALUES (?)').run('nope'));
        ro.close();

        const copyDir = join(ctx.dir, 'snapshot');
        mkdirSync(copyDir);
        for (const suffix of ['', '-wal', '-shm']) {
          if (existsSync(path + suffix))
            copyFileSync(path + suffix, join(copyDir, `live.db${suffix}`));
        }
        const copy = ctx.driver.open(join(copyDir, 'live.db'));
        assert.equal(count(copy, 'SELECT count(*) AS n FROM t'), 50);
        copy.close();
      } finally {
        child.endStdin();
        await child.exited;
      }
    },
  },
  {
    name: 'rename and delete of an open database file',
    run(ctx) {
      const path = join(ctx.dir, 'open.db');
      const db = ctx.driver.open(path);
      db.exec('CREATE TABLE t (v TEXT)');
      const attempt = (fn: () => void): string => {
        try {
          fn();
          return 'ok';
        } catch (error) {
          return (error as NodeJS.ErrnoException).code ?? 'unknown';
        }
      };
      const renamed = attempt(() => {
        renameSync(path, `${path}.moved`);
      });
      const target = renamed === 'ok' ? `${path}.moved` : path;
      const deleted = attempt(() => {
        unlinkSync(target);
      });
      db.close();
      if (process.platform === 'win32') {
        assert.ok(['EBUSY', 'EPERM'].includes(renamed), `rename gave ${renamed}`);
        assert.ok(['EBUSY', 'EPERM'].includes(deleted), `delete gave ${deleted}`);
      } else {
        assert.equal(renamed, 'ok');
        assert.equal(deleted, 'ok');
      }
    },
  },
];
