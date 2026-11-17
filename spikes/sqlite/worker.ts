// Child process used by the concurrency probes. Usage:
//   node worker.ts <driver-module-url> <write|hold> <db-path>
import { pathToFileURL } from 'node:url';
import type { SqliteDriver } from './driver.ts';

const [moduleArg, mode, dbPath] = process.argv.slice(2);
if (moduleArg === undefined || mode === undefined || dbPath === undefined) {
  process.stderr.write('usage: worker.ts <driver-module> <write|hold> <db-path>\n');
  process.exit(2);
}

const moduleUrl = moduleArg.startsWith('file:') ? moduleArg : pathToFileURL(moduleArg).href;
const loaded = (await import(moduleUrl)) as { driver: SqliteDriver };
const db = loaded.driver.open(dbPath);
db.prepare('PRAGMA journal_mode = wal').get();
db.prepare('PRAGMA busy_timeout = 5000').get();

if (mode === 'write') {
  db.exec('CREATE TABLE IF NOT EXISTS t (id INTEGER PRIMARY KEY, v TEXT)');
  const insert = db.prepare('INSERT INTO t (v) VALUES (?)');
  for (let batch = 0; batch < 20; batch++) {
    db.exec('BEGIN IMMEDIATE');
    for (let i = 0; i < 10; i++) insert.run(`row-${String(batch)}-${String(i)}`);
    db.exec('COMMIT');
  }
  db.close();
} else if (mode === 'hold') {
  // Keep every write in the WAL so readers must see it through the -wal file.
  db.prepare('PRAGMA wal_autocheckpoint = 0').get();
  db.exec('CREATE TABLE IF NOT EXISTS t (id INTEGER PRIMARY KEY, v TEXT)');
  const insert = db.prepare('INSERT INTO t (v) VALUES (?)');
  db.exec('BEGIN');
  for (let i = 0; i < 50; i++) insert.run(`held-${String(i)}`);
  db.exec('COMMIT');
  process.stdout.write('ready\n');
  process.stdin.resume();
  process.stdin.on('end', () => {
    db.close();
    process.exit(0);
  });
} else {
  process.stderr.write(`unknown mode: ${mode}\n`);
  process.exit(2);
}
