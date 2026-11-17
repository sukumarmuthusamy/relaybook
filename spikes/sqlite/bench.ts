// Scale benchmark for the search index. Not part of `npm test`. Usage:
//   node spikes/sqlite/bench.ts [--rows 100000] [--passages 1000000] [--queries 200] [--out file]
// Text is synthetic (seeded), so runs are repeatable and contain no real data.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import type { SqliteDriver } from './driver.ts';

export interface BenchOptions {
  rows: number;
  passages: number;
  queries: number;
  seed: number;
}

export interface BenchResult {
  driver: string;
  sqliteVersion: string;
  insert: { rows: number; seconds: number; rowsPerSecond: number };
  /** Insert of every passage, FTS5 'optimize' and a WAL checkpoint (TRUNCATE). */
  build: { passages: number; seconds: number; finalizeSeconds: number };
  query: { count: number; p50Ms: number; p95Ms: number; maxMs: number; meanHits: number };
  dbBytes: number;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeVocabulary(random: () => number, size: number): string[] {
  const letters = 'abcdefghijklmnopqrstuvwxyz';
  const words = new Set<string>();
  while (words.size < size) {
    const len = 3 + Math.floor(random() * 8);
    let w = '';
    for (let i = 0; i < len; i++) w += letters[Math.floor(random() * letters.length)] ?? 'a';
    words.add(w);
  }
  return [...words];
}

// Skewed pick so a few words are common and most are rare, like real text.
function pick(random: () => number, vocab: readonly string[]): string {
  const index = Math.floor(vocab.length * random() ** 3);
  return vocab[index] ?? 'x';
}

function passage(random: () => number, vocab: readonly string[]): string {
  const len = 20 + Math.floor(random() * 40);
  const words: string[] = [];
  for (let i = 0; i < len; i++) words.push(pick(random, vocab));
  return words.join(' ');
}

function percentile(sorted: readonly number[], p: number): number {
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[rank - 1] ?? Number.NaN;
}

const round = (n: number, digits = 2): number => Number(n.toFixed(digits));

export function runBench(driver: SqliteDriver, options: BenchOptions, dir: string): BenchResult {
  const random = mulberry32(options.seed);
  const vocab = makeVocabulary(random, 20_000);
  const path = join(dir, 'bench.db');
  const db = driver.open(path);
  db.prepare('PRAGMA journal_mode = wal').get();
  db.exec('PRAGMA synchronous = NORMAL');
  db.exec(`
    CREATE TABLE passages (id INTEGER PRIMARY KEY, session TEXT NOT NULL, body TEXT NOT NULL);
    CREATE VIRTUAL TABLE passages_fts USING fts5(
      body, content = 'passages', content_rowid = 'id',
      tokenize = 'unicode61 remove_diacritics 2'
    );
    CREATE TRIGGER passages_ai AFTER INSERT ON passages BEGIN
      INSERT INTO passages_fts (rowid, body) VALUES (new.id, new.body);
    END;
  `);
  const sqliteVersion = String(db.prepare('SELECT sqlite_version() AS v').get()?.['v']);
  const insert = db.prepare('INSERT INTO passages (session, body) VALUES (?, ?)');
  const insertBatch = (from: number, to: number): void => {
    for (let start = from; start < to; start += 1000) {
      db.exec('BEGIN');
      const end = Math.min(start + 1000, to);
      for (let i = start; i < end; i++) {
        insert.run(`s${String(i % 5000)}`, passage(random, vocab));
      }
      db.exec('COMMIT');
    }
  };

  const insertStart = performance.now();
  insertBatch(0, options.rows);
  const insertSeconds = (performance.now() - insertStart) / 1000;

  // A full build ends with the index merged and the WAL folded back into the
  // database file, so both steps count towards the build time.
  const buildStart = performance.now();
  insertBatch(options.rows, options.passages);
  const finalizeStart = performance.now();
  db.exec("INSERT INTO passages_fts (passages_fts) VALUES ('optimize')");
  db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
  const end = performance.now();
  const finalizeSeconds = (end - finalizeStart) / 1000;
  const buildSeconds = (end - buildStart) / 1000 + insertSeconds;

  const search = db.prepare(
    'SELECT rowid, snippet(passages_fts, 0, ?, ?, ?, 12) AS s FROM passages_fts ' +
      'WHERE passages_fts MATCH ? ORDER BY bm25(passages_fts) LIMIT 20',
  );
  const timings: number[] = [];
  let hits = 0;
  for (let q = 0; q < options.queries; q++) {
    // Mix single terms, two-term AND queries and prefix queries.
    const kind = q % 3;
    const a = pick(random, vocab);
    const b = pick(random, vocab);
    const match = kind === 0 ? a : kind === 1 ? `${a} ${b}` : `${a.slice(0, 3)}*`;
    const start = performance.now();
    hits += search.all('[', ']', '...', match).length;
    timings.push(performance.now() - start);
  }
  timings.sort((x, y) => x - y);
  db.close();

  let dbBytes = statSync(path).size;
  for (const suffix of ['-wal', '-shm']) {
    if (existsSync(path + suffix)) dbBytes += statSync(path + suffix).size;
  }

  return {
    driver: driver.name,
    sqliteVersion,
    insert: {
      rows: options.rows,
      seconds: round(insertSeconds),
      rowsPerSecond: Math.round(options.rows / insertSeconds),
    },
    build: {
      passages: options.passages,
      seconds: round(buildSeconds),
      finalizeSeconds: round(finalizeSeconds),
    },
    query: {
      count: options.queries,
      p50Ms: round(percentile(timings, 50), 3),
      p95Ms: round(percentile(timings, 95), 3),
      maxMs: round(timings[timings.length - 1] ?? Number.NaN, 3),
      meanHits: round(hits / options.queries, 1),
    },
    dbBytes,
  };
}

export function importTimeMs(specifier: string, runs: number): { p50Ms: number; p95Ms: number } {
  const code =
    `const t = performance.now(); await import(${JSON.stringify(specifier)}); ` +
    `process.stdout.write(String(performance.now() - t));`;
  const samples: number[] = [];
  // One warm-up run so the first sample doesn't include a cold disk cache.
  for (let i = 0; i <= runs; i++) {
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
      encoding: 'utf8',
      windowsHide: true,
    });
    if (r.status !== 0) throw new Error(`import of ${specifier} failed: ${r.stderr}`);
    if (i > 0) samples.push(Number(r.stdout));
  }
  samples.sort((x, y) => x - y);
  return { p50Ms: round(percentile(samples, 50)), p95Ms: round(percentile(samples, 95)) };
}

export function parseBenchArgs(): BenchOptions & { out: string | undefined } {
  const { values } = parseArgs({
    options: {
      rows: { type: 'string', default: '100000' },
      passages: { type: 'string', default: '1000000' },
      queries: { type: 'string', default: '200' },
      seed: { type: 'string', default: '1' },
      out: { type: 'string' },
    },
  });
  const int = (name: string, raw: string): number => {
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 1) throw new Error(`--${name} must be a positive integer`);
    return n;
  };
  const rows = int('rows', values.rows);
  const passages = int('passages', values.passages);
  if (passages < rows) throw new Error('--passages must be at least --rows');
  return {
    rows,
    passages,
    queries: int('queries', values.queries),
    seed: int('seed', values.seed),
    out: values.out,
  };
}

export function benchMain(driver: SqliteDriver, importSpecifier: string): void {
  const options = parseBenchArgs();
  const dir = mkdtempSync(join(tmpdir(), 'relaybook-bench-'));
  try {
    const report = {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      date: new Date().toISOString(),
      options: { rows: options.rows, passages: options.passages, queries: options.queries },
      importTime: importTimeMs(importSpecifier, 20),
      ...runBench(driver, options, dir),
    };
    const json = `${JSON.stringify(report, null, 2)}\n`;
    if (options.out !== undefined) writeFileSync(options.out, json);
    process.stdout.write(json);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

if (import.meta.main) {
  const { driver } = await import('./driver.ts');
  benchMain(driver, 'node:sqlite');
}
