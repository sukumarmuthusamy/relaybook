// The budget benchmark: rebuild, search and incremental sync on a generated store.
//   npm run bench -- [--sessions 10000] [--events 200] [--dir <dir>] [--out file] [--gate]
// --gate exits 1 when a budget is missed. Without it the numbers are only reported.
// The store is kept in --dir (a temp folder by default) and reused while its manifest
// matches, so a second run skips generation.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { cpus, tmpdir, totalmem } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { claudeCodeAdapter } from '@relaybook/adapters';
import { homeAt, Logger, Masker, search, sqliteInfo, Store, sync, VERSION } from '@relaybook/core';
import { claudeTranscript, corpus, DEFAULT_SEED, queries, sessionId } from './corpus.ts';
import type { Generated } from './generate.ts';
import { generate, MANIFEST } from './generate.ts';

export const BUDGETS = {
  searchP95Ms: 60,
  syncOneSessionMs: 2_000,
  rebuildMs: 180_000,
  rebuildRssMiB: 1_024,
} as const;

/** Store settings compared for search; the first is what Store.open uses. */
const VARIANTS = [
  { name: 'cache 32 MiB, mmap 256 MiB', cacheKiB: 32_768, mmapBytes: 268_435_456 },
  { name: 'cache 32 MiB, no mmap', cacheKiB: 32_768, mmapBytes: 0 },
  { name: 'cache 2 MiB, mmap 256 MiB', cacheKiB: 2_000, mmapBytes: 268_435_456 },
  { name: 'cache 2 MiB, no mmap', cacheKiB: 2_000, mmapBytes: 0 },
] as const;

export interface Timing {
  count: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
}

export function timing(samples: number[]): Timing {
  const s = [...samples].sort((a, b) => a - b);
  const at = (q: number): number => s[Math.min(s.length - 1, Math.ceil(q * s.length) - 1)] ?? 0;
  const r = (n: number): number => Math.round(n * 100) / 100;
  return { count: s.length, p50Ms: r(at(0.5)), p95Ms: r(at(0.95)), maxMs: r(s.at(-1) ?? 0) };
}

function fileBytes(file: string): number {
  let n = 0;
  for (const f of [file, `${file}-wal`]) if (existsSync(f)) n += statSync(f).size;
  return n;
}

function storeFor(root: string, sessions: number, events: number, seed: number): Generated {
  const manifest = path.join(root, MANIFEST);
  if (existsSync(manifest)) {
    const m = JSON.parse(readFileSync(manifest, 'utf8')) as Generated;
    if (m.sessions === sessions && m.eventsPerSession === events && m.seed === seed) return m;
  }
  return generate(root, sessions, events, seed);
}

function main(): number {
  const { values } = parseArgs({
    options: {
      sessions: { type: 'string', default: '10000' },
      events: { type: 'string', default: '200' },
      seed: { type: 'string', default: String(DEFAULT_SEED) },
      dir: { type: 'string' },
      out: { type: 'string' },
      repeat: { type: 'string', default: '3' },
      gate: { type: 'boolean', default: false },
    },
  });
  const sessions = Number(values.sessions);
  const perSession = Number(values.events);
  const seed = Number(values.seed);
  const repeat = Number(values.repeat);
  const root = path.resolve(
    values.dir ?? path.join(tmpdir(), `relaybook-bench-${String(sessions)}x${String(perSession)}`),
  );
  const home = homeAt(path.join(root, 'home'));
  const say = (t: string): void => {
    process.stderr.write(`${t}\n`);
  };

  say(`store: ${String(sessions)} sessions x ${String(perSession)} events in ${root}`);
  const generated = storeFor(home.root, sessions, perSession, seed);

  say('rebuild...');
  const child = spawnSync(
    process.execPath,
    ['--conditions=source', path.join(import.meta.dirname, 'rebuild.ts'), home.root],
    { encoding: 'utf8', maxBuffer: 1 << 20 },
  );
  if (child.status !== 0) throw new Error(`rebuild failed: ${child.stderr}`);
  const rebuilt = JSON.parse(child.stdout.trim().split('\n').at(-1) ?? '{}') as {
    events: number;
    ms: number;
    maxRssKiB: number;
  };

  say('search...');
  const c = corpus(seed);
  const set = queries(c);
  const searches = VARIANTS.map((v) => {
    const store = Store.open(home.index, {
      readOnly: true,
      cacheKiB: v.cacheKiB,
      mmapBytes: v.mmapBytes,
    });
    try {
      const run = (): number[] =>
        set.map((q) => {
          const t0 = performance.now();
          search(store, q.text, { project: q.project, allProjects: q.project === null });
          return performance.now() - t0;
        });
      run(); // warm-up, not counted
      const samples: number[] = [];
      for (let i = 0; i < repeat; i++) samples.push(...run());
      return { variant: v.name, ...timing(samples) };
    } finally {
      store.close();
    }
  });

  say('sync of one new session...');
  const claude = path.join(root, 'claude');
  rmSync(claude, { recursive: true, force: true });
  rmSync(home.cursors, { force: true });
  const masker = new Masker();
  const log = new Logger({ dir: home.logs, maxBytes: 1_000_000, keep: 1, mask: (t) => t });
  const syncs = [0, 1].map((n) => {
    const session = sessionId(seed + 1, sessions + n);
    const dir = path.join(claude, 'projects', 'bench');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      path.join(dir, `${session}.jsonl`),
      claudeTranscript(c, session, '/work/bench', 35),
    );
    const t0 = performance.now();
    const r = sync({ home, adapters: [claudeCodeAdapter(claude)], masker, log });
    return { ms: Math.round(performance.now() - t0), events: r.tools['claude-code']?.events ?? 0 };
  });

  const result = {
    relaybook: VERSION,
    date: new Date().toISOString(),
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    sqlite: sqliteInfo().version,
    cpu: cpus()[0]?.model ?? 'unknown',
    cpus: cpus().length,
    memoryMiB: Math.round(totalmem() / 1_048_576),
    store: {
      ...generated,
      indexBytes: fileBytes(home.index),
    },
    rebuild: {
      events: rebuilt.events,
      ms: rebuilt.ms,
      peakRssMiB: Math.round(rebuilt.maxRssKiB / 1024),
    },
    search: searches,
    syncOneSession: syncs,
    budgets: BUDGETS,
  };
  const worstSync = Math.max(...syncs.map((s) => s.ms));
  const misses = [
    (searches[0]?.p95Ms ?? Infinity) >= BUDGETS.searchP95Ms ? 'search p95' : null,
    worstSync >= BUDGETS.syncOneSessionMs ? 'sync of one session' : null,
    rebuilt.ms >= BUDGETS.rebuildMs ? 'rebuild time' : null,
    result.rebuild.peakRssMiB >= BUDGETS.rebuildRssMiB ? 'rebuild memory' : null,
  ].filter((m) => m !== null);
  const text = `${JSON.stringify({ ...result, misses }, null, 2)}\n`;
  if (values.out !== undefined) writeFileSync(values.out, text);
  process.stdout.write(text);
  say(
    [
      `rebuild: ${String(rebuilt.events)} events in ${String(rebuilt.ms)} ms, peak RSS ${String(result.rebuild.peakRssMiB)} MiB`,
      ...searches.map(
        (s) => `search (${s.variant}): p50 ${String(s.p50Ms)} ms, p95 ${String(s.p95Ms)} ms`,
      ),
      `sync of one session: ${syncs.map((s) => `${String(s.events)} events in ${String(s.ms)} ms`).join(', ')}`,
      misses.length === 0 ? 'every budget met' : `missed: ${misses.join(', ')}`,
    ].join('\n'),
  );
  return values.gate && misses.length > 0 ? 1 : 0;
}

if (import.meta.main) process.exitCode = main();
