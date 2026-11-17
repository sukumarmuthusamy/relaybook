// The Claude Code adapter through the real sync: fixtures in, journal and index out.

import type { Home } from '@relaybook/core';
import {
  homeAt,
  listJournal,
  Logger,
  Masker,
  ProjectResolver,
  readJournalFile,
  readPassage,
  rebuild,
  search,
  Store,
  sync,
  Tombstones,
} from '@relaybook/core';
import fc from 'fast-check';
import {
  appendFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FAKE_KEY, snapshot, walk } from '../test-support.ts';
import { claudeCodeAdapter } from './index.ts';

const QUERIES = ['calc', 'add function', 'files directory', 'exit code', 'ok', 'calc.js'];

const FIXTURE = path.join(import.meta.dirname, '../../fixtures/claude-code/2.1.318');
const MAIN = '5959ae9d-0375-4871-b06c-8bbf10932000';
const OFF = '634901df-8406-4611-aacd-4d31a42d0c71';
const NOTEBOOK = '0f33c8fe-bca8-48cc-b147-cc71d02040a5';
const AGENT = `${MAIN}.agent-ad0f6642fa790c23d`;
const PROJECT_DIR = path.join('projects', 'C--work-demo');

function setup(): { root: string; source: string; home: Home; run: () => ReturnType<typeof sync> } {
  const root = mkdtempSync(path.join(tmpdir(), 'rb-cc-sync-'));
  const source = path.join(root, 'claude');
  cpSync(FIXTURE, source, { recursive: true });
  const main = path.join(source, PROJECT_DIR, `${MAIN}.jsonl`);
  writeFileSync(main, readFileSync(main, 'utf8').replace('RB_FAKE_SECRET_PLACEHOLDER', FAKE_KEY));
  const home = homeAt(path.join(root, 'home'));
  const masker = new Masker();
  const log = new Logger({
    dir: home.logs,
    maxBytes: 1_000_000,
    keep: 1,
    mask: (t) => masker.mask(t),
  });
  // No git: the project is the folder.
  const projects = new ProjectResolver(() => null);
  const run = () => sync({ home, adapters: [claudeCodeAdapter(source)], masker, log, projects });
  return { root, source, home, run };
}

describe('syncing the fixtures', () => {
  let s: ReturnType<typeof setup>;
  let first: ReturnType<typeof sync>;
  beforeAll(() => {
    s = setup();
    first = s.run();
  });
  afterAll(() => {
    rmSync(s.root, { recursive: true, force: true });
  });

  it('reads every file and drops the off-record session', () => {
    expect(first.tools['claude-code']).toMatchObject({
      files: 4,
      changed: 4,
      dropped: 1,
      bad: 0,
      unknown: 0,
      held: 0,
      errors: 0,
    });
    expect(new Tombstones(s.home.tombstones).has('claude-code', OFF)).toBe(true);
    const sessions = listJournal(s.home.journal).map((j) => path.basename(j.file, '.jsonl'));
    expect(sessions.sort()).toEqual([NOTEBOOK, MAIN, AGENT].sort());
  });

  it('masks the planted key everywhere', () => {
    const journal = readFileSync(path.join(s.home.journal, 'claude-code', `${MAIN}.jsonl`), 'utf8');
    if (
      readFileSync(path.join(FIXTURE, PROJECT_DIR, `${MAIN}.jsonl`), 'utf8').includes(
        'RB_FAKE_SECRET_PLACEHOLDER',
      )
    )
      expect(journal).toContain('[masked:');
    for (const f of walk(s.home.root)) {
      const text = readFileSync(f).toString('latin1');
      expect(text.includes(FAKE_KEY.slice(8, 24)), path.relative(s.home.root, f)).toBe(false);
    }
  });

  it('answers a search with what the session did', () => {
    const store = Store.open(s.home.index, { readOnly: true });
    try {
      const r = search(store, 'calc.js add function', { allProjects: true });
      const hit = r.hits[0];
      expect(hit).toMatchObject({ tool: 'claude-code', session: MAIN, project: 'C:\\work\\demo' });
      expect(hit?.did).toBe('edited calc.js; ran 3 commands; 1 failed');
      const p = readPassage(store, hit?.ref ?? '');
      expect(p?.events.some((e) => e.kind === 'command' && e.exit === 3)).toBe(true);
      const sub = search(store, 'list files directory', { allProjects: true });
      expect(sub.hits.map((h) => h.session)).toContain(AGENT);
      expect(store.children('claude-code', MAIN)).toEqual([AGENT]);
    } finally {
      store.close();
    }
  });

  it('adds nothing on a second sync, or after the cursors are lost', () => {
    const count = (): number =>
      listJournal(s.home.journal).reduce((n, j) => n + readJournalFile(j.file).events.length, 0);
    const before = count();
    expect(s.run().tools['claude-code']?.events).toBe(0);
    rmSync(s.home.cursors);
    expect(s.run().tools['claude-code']).toMatchObject({ events: 0, dropped: 1 });
    expect(count()).toBe(before);
  });
});

type Op =
  | { op: 'grow'; file: 0 | 1 | 2; lines: number }
  | { op: 'truncate'; file: 0 | 1 | 2; keep: number }
  | { op: 'delete'; file: 0 | 1 | 2 }
  | { op: 'rotate'; file: 0 | 1 | 2 };

describe('incremental sync equals a rebuild', () => {
  // CI raises the run count on manual runs. The seed stays fixed, so a failure repeats.
  const RUNS = Number(process.env['PROPERTY_RUNS'] ?? 25);

  it(
    'after random appends, truncations, deletions and rotations',
    () => {
      const files = [
        path.join(PROJECT_DIR, `${MAIN}.jsonl`),
        path.join(PROJECT_DIR, MAIN, 'subagents', 'agent-ad0f6642fa790c23d.jsonl'),
        path.join(PROJECT_DIR, `${OFF}.jsonl`),
      ];
      const lines = files.map((f) =>
        readFileSync(path.join(FIXTURE, f), 'utf8')
          .split('\n')
          .filter((l) => l !== ''),
      );
      const file = fc.constantFrom<0 | 1 | 2>(0, 1, 2);
      const op: fc.Arbitrary<Op> = fc.oneof(
        {
          weight: 4,
          arbitrary: fc.record({
            op: fc.constant('grow' as const),
            file,
            lines: fc.integer({ min: 1, max: 6 }),
          }),
        },
        {
          weight: 1,
          arbitrary: fc.record({ op: fc.constant('truncate' as const), file, keep: fc.nat(8) }),
        },
        { weight: 1, arbitrary: fc.record({ op: fc.constant('delete' as const), file }) },
        { weight: 1, arbitrary: fc.record({ op: fc.constant('rotate' as const), file }) },
      );
      fc.assert(
        fc.property(fc.array(op, { minLength: 1, maxLength: 8 }), (ops) => {
          const s = setup();
          try {
            // Start from empty transcripts that the ops fill line by line.
            const written = [0, 0, 0];
            const target = (i: number): string => path.join(s.source, files[i] ?? '');
            for (let i = 0; i < files.length; i++) writeFileSync(target(i), '');
            for (const o of ops) {
              const t = target(o.file);
              const src = lines[o.file] ?? [];
              if (o.op === 'grow') {
                const from = written[o.file] ?? 0;
                const next = src.slice(from, from + o.lines);
                mkdirSync(path.dirname(t), { recursive: true });
                appendFileSync(t, next.map((l) => `${l}\n`).join(''));
                written[o.file] = from + next.length;
              } else if (o.op === 'truncate') {
                const keep = Math.min(o.keep, written[o.file] ?? 0);
                writeFileSync(
                  t,
                  src
                    .slice(0, keep)
                    .map((l) => `${l}\n`)
                    .join(''),
                );
                written[o.file] = keep;
              } else if (o.op === 'delete') {
                rmSync(t, { force: true });
                written[o.file] = 0;
              } else {
                // A new file takes the old one's place.
                rmSync(`${t}.old`, { force: true });
                try {
                  renameSync(t, `${t}.old`);
                } catch {
                  // Nothing to rotate.
                }
                writeFileSync(
                  t,
                  src
                    .slice(0, 1)
                    .map((l) => `${l}\n`)
                    .join(''),
                );
                written[o.file] = Math.min(1, src.length);
              }
              s.run();
            }
            const incremental = snapshot(s.home, QUERIES);
            rebuild(
              s.home,
              new Logger({ dir: s.home.logs, maxBytes: 100_000, keep: 1, mask: (x) => x }),
            );
            expect(snapshot(s.home, QUERIES)).toEqual(incremental);
          } finally {
            rmSync(s.root, { recursive: true, force: true });
          }
        }),
        { numRuns: RUNS, seed: 20261117 },
      );
    },
    20_000 + RUNS * 2_000,
  );
});
