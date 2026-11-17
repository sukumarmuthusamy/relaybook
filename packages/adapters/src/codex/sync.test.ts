// The Codex adapter through the real sync: fixtures in, journal and index out.

import type { Home } from '@relaybook/core';
import {
  homeAt,
  listJournal,
  Logger,
  Masker,
  ProjectResolver,
  readJournalFile,
  rebuild,
  Store,
  sync,
} from '@relaybook/core';
import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { claudeCodeAdapter } from '../claude-code/index.ts';
import { FAKE_KEY, mapJsonl, snapshot, walk } from '../test-support.ts';
import { codexAdapter } from './index.ts';

const FIXTURE = path.join(import.meta.dirname, '../../fixtures/codex/0.169.0-alpha.11.1');
const CLAUDE_FIXTURE = path.join(import.meta.dirname, '../../fixtures/claude-code/2.1.318');
const DAY = path.join('sessions', '2026', '11', '17');
const RESUMED = 'rollout-2026-11-17T14-37-32-01a1eba8-85b2-74f0-a092-e82da06635f5.jsonl';
const QUERIES = ['calc', 'node test', 'config.env', 'DONE', 'add'];

let root: string;
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function setup(): { source: string; home: Home; run: () => ReturnType<typeof sync> } {
  root = mkdtempSync(path.join(tmpdir(), 'rb-codex-sync-'));
  const source = path.join(root, 'codex');
  cpSync(FIXTURE, source, { recursive: true });
  const home = homeAt(path.join(root, 'home'));
  const masker = new Masker();
  const log = new Logger({
    dir: home.logs,
    maxBytes: 1_000_000,
    keep: 1,
    mask: (t) => masker.mask(t),
  });
  const projects = new ProjectResolver(() => null);
  return {
    source,
    home,
    run: () => sync({ home, adapters: [codexAdapter(source)], masker, log, projects }),
  };
}

const journaled = (home: Home): number =>
  listJournal(home.journal).flatMap((j) => readJournalFile(j.file).events).length;

describe('codex sync', () => {
  it('reads a rollout a few lines at a time, then compressed, the same as all at once', () => {
    const s = setup();
    const file = path.join(s.source, DAY, RESUMED);
    const text = readFileSync(file, 'utf8');
    const all = s.run();
    const once = { events: all.tools['codex']?.events, snap: snapshot(s.home, QUERIES) };
    expect(once.events).toBeGreaterThan(20);

    // Again from nothing: the file grows in chunks, a sync after each.
    rmSync(s.home.root, { recursive: true, force: true });
    const chunks = text.split(/(?<=\n)/);
    writeFileSync(file, '');
    for (let i = 0; i < chunks.length; i += 7) {
      appendFileSync(file, chunks.slice(i, i + 7).join(''));
      s.run();
    }
    // Then Codex compresses it.
    rmSync(file);
    writeFileSync(`${file}.zst`, zstdCompressSync(Buffer.from(text)));
    expect(s.run().tools['codex']).toMatchObject({ events: 0, errors: 0 });
    const incremental = snapshot(s.home, QUERIES);
    expect(incremental).toEqual(once.snap);
    expect(journaled(s.home)).toBe(once.events ?? 0);
    rebuild(s.home, new Logger({ dir: s.home.logs, maxBytes: 100_000, keep: 1, mask: (t) => t }));
    expect(snapshot(s.home, QUERIES)).toEqual(incremental);
  });

  it('reads CRLF rollouts the same as LF ones', () => {
    const s = setup();
    const file = path.join(s.source, DAY, RESUMED);
    const lf = s.run().tools['codex']?.events;
    rmSync(s.home.root, { recursive: true, force: true });
    writeFileSync(file, readFileSync(file, 'utf8').replace(/\n/g, '\r\n'));
    expect(s.run().tools['codex']).toMatchObject({ events: lf, bad: 0 });
  });

  it('keeps the planted secret out of every file it writes', () => {
    const s = setup();
    const file = path.join(s.source, DAY, RESUMED);
    writeFileSync(
      file,
      readFileSync(file, 'utf8').replaceAll('RB_FAKE_SECRET_PLACEHOLDER', FAKE_KEY),
    );
    expect(readFileSync(file, 'utf8')).toContain(FAKE_KEY);
    s.run();
    s.run();
    const pieces = Array.from({ length: FAKE_KEY.length - 7 }, (_, i) => FAKE_KEY.slice(i, i + 8));
    for (const f of walk(s.home.root)) {
      const data = readFileSync(f, 'latin1');
      for (const p of pieces) expect(data.includes(p), `${path.basename(f)} has ${p}`).toBe(false);
    }
  });
});

describe('one project across tools', () => {
  it('gives a Claude Code and a Codex session in one repository the same project', () => {
    root = mkdtempSync(path.join(tmpdir(), 'rb-cross-'));
    const repo = path.join(root, 'repo');
    mkdirSync(repo);
    const git = (...args: string[]): string =>
      execFileSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true });
    git('init', '-q');
    git(
      '-c',
      'user.email=t@example.invalid',
      '-c',
      'user.name=t',
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      'first',
    );
    const first = git('rev-parse', 'HEAD').trim();

    // The two tools write the folder differently: on Windows, Claude Code here gets a
    // lower-case drive letter and forward slashes, Codex the usual form.
    const win = process.platform === 'win32';
    const claudeCwd = win
      ? `${repo[0]?.toLowerCase() ?? ''}${repo.slice(1).replace(/\\/g, '/')}`
      : repo;
    const move = (to: string) => (v: string) =>
      v.replaceAll('C:\\work\\demo', to).replaceAll('C:/work/demo', to.replace(/\\/g, '/'));

    const claude = path.join(root, 'claude');
    cpSync(CLAUDE_FIXTURE, claude, { recursive: true });
    for (const f of walk(claude).filter((x) => x.endsWith('.jsonl')))
      writeFileSync(f, mapJsonl(readFileSync(f, 'utf8'), move(claudeCwd)));
    const codex = path.join(root, 'codex');
    cpSync(FIXTURE, codex, { recursive: true });
    for (const f of walk(codex))
      writeFileSync(
        f,
        mapJsonl(readFileSync(f, 'utf8'), (v) =>
          move(repo)(v).replaceAll('file:///C:/work/demo', `file:///${repo.replace(/\\/g, '/')}`),
        ),
      );

    const home = homeAt(path.join(root, 'home'));
    const masker = new Masker();
    const log = new Logger({
      dir: home.logs,
      maxBytes: 100_000,
      keep: 1,
      mask: (t) => masker.mask(t),
    });
    sync({ home, adapters: [claudeCodeAdapter(claude), codexAdapter(codex)], masker, log });
    const store = Store.open(home.index, { readOnly: true });
    try {
      const rows = store.db
        .prepare('SELECT tool, project FROM sessions WHERE parent IS NULL GROUP BY tool, project')
        .all();
      expect(rows.map((r) => r['tool']).sort()).toEqual(['claude-code', 'codex']);
      expect(new Set(rows.map((r) => r['project']))).toEqual(new Set([first]));
    } finally {
      store.close();
    }
  });
});
