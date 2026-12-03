// On POSIX, everything Relaybook keeps in its data folder is for its user alone: files 0600,
// folders 0700, whatever the umask, and files an earlier build left open are closed again.

import {
  appendFileSync,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Home } from './home.ts';
import { homeAt } from './home.ts';
import { Logger } from './log.ts';
import { Masker } from './mask/masker.ts';
import { ProjectResolver } from './project.ts';
import type { SpoolLine } from './spool.ts';
import { formatSpoolLine, spoolFile } from './spool.ts';
import { Store } from './store/store.ts';
import { rebuild, sync } from './sync.ts';

const POSIX = process.platform !== 'win32';
const NOW = Date.UTC(2026, 10, 17, 12);

let root: string;
let home: Home;
let log: Logger;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'rb-modes-'));
  home = homeAt(path.join(root, 'home'));
  const masker = new Masker();
  log = new Logger({ dir: home.logs, maxBytes: 100_000, keep: 1, mask: (t) => masker.mask(t) });
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const mode = (p: string): number => statSync(p).mode & 0o777;
const runSync = (): void => {
  sync({
    home,
    adapters: [],
    masker: new Masker(),
    log,
    projects: new ProjectResolver(() => null),
    now: () => NOW,
  });
};
/** A stop line for a session no transcript has named yet: a sync keeps it back. */
const keptLine = (): string => {
  const l: SpoolLine = {
    v: 1,
    tool: 'manual',
    session: 'not-yet-known',
    at: NOW - 1_000,
    kind: 'stop',
    reason: 'done',
    detail: null,
    source: 'hook:Stop',
  };
  return `${formatSpoolLine(l)}\n`;
};
/** Every item under `dir` with a group or other bit, as doctor's permissions check sees them. */
function open(dir: string): string[] {
  const out: string[] = [];
  const walk = (p: string): void => {
    const st = statSync(p);
    if ((st.mode & 0o077) !== 0)
      out.push(`${path.relative(dir, p) || '.'} ${(st.mode & 0o777).toString(8)}`);
    if (st.isDirectory()) for (const n of readdirSync(p)) walk(path.join(p, n));
  };
  walk(dir);
  return out.sort();
}

describe.runIf(POSIX)('the data folder on POSIX', () => {
  for (const mask of [0o022, 0o000]) {
    describe(`with umask ${mask.toString(8).padStart(3, '0')}`, () => {
      let was = 0;
      beforeEach(() => {
        was = process.umask(mask);
      });
      afterEach(() => {
        process.umask(was);
      });

      it('creates the index and its WAL and shared-memory files owner-only', () => {
        mkdirSync(home.root, { recursive: true });
        const store = Store.open(home.index);
        try {
          store.setMeta('probe', '1');
          for (const f of [home.index, `${home.index}-wal`, `${home.index}-shm`])
            expect(mode(f), f).toBe(0o600);
        } finally {
          store.close();
        }
      });

      it('writes the spool lines a sync keeps back owner-only', () => {
        mkdirSync(home.spool, { recursive: true, mode: 0o700 });
        appendFileSync(spoolFile(home, 'manual'), keptLine(), { mode: 0o600 });
        runSync();
        expect(existsSync(spoolFile(home, 'manual'))).toBe(true);
        expect(mode(spoolFile(home, 'manual'))).toBe(0o600);
        expect(open(home.root)).toEqual([]);
      });

      it('rebuilds the index owner-only', () => {
        runSync();
        rebuild(home, log);
        expect(mode(home.index)).toBe(0o600);
        expect(open(home.root)).toEqual([]);
      });
    });
  }

  it('closes what an earlier build left open, and follows no link while doing it', () => {
    runSync();
    // What earlier builds wrote 0644: the index files, a spool file, connect's records and
    // backups. Plus a link to a file outside, which must be left as it is.
    const outside = path.join(root, 'outside.json');
    writeFileSync(outside, '{}');
    chmodSync(outside, 0o644);
    const outsideDir = path.join(root, 'outside dir');
    mkdirSync(outsideDir);
    chmodSync(outsideDir, 0o755);
    writeFileSync(path.join(outsideDir, 'x.json'), '{}');
    chmodSync(path.join(outsideDir, 'x.json'), 0o644);
    const connect = path.join(home.root, 'connect');
    const backups = path.join(connect, 'backups', 'k1');
    mkdirSync(backups, { recursive: true });
    chmodSync(path.join(connect, 'backups'), 0o755);
    chmodSync(backups, 0o755);
    mkdirSync(home.spool, { recursive: true });
    chmodSync(home.spool, 0o755);
    const loose = [
      path.join(connect, 'k1.claude-code.json'),
      path.join(connect, 'k1.claude-code.failed.json'),
      path.join(backups, '.mcp.json.2026-11-17T00-00-00-000Z'),
      spoolFile(home, 'manual'),
      `${spoolFile(home, 'manual')}.bad-1`,
    ];
    for (const f of loose) {
      writeFileSync(f, f.endsWith('.jsonl') ? keptLine() : '{}');
      chmodSync(f, 0o644);
    }
    for (const f of [home.index, `${home.index}-wal`, `${home.index}-shm`])
      if (existsSync(f)) chmodSync(f, 0o644);
    symlinkSync(outside, path.join(connect, 'k2.codex.json'));
    symlinkSync(outsideDir, path.join(connect, 'backups', 'k2'));

    runSync();

    for (const f of loose) expect(mode(f), f).toBe(0o600);
    expect(mode(path.join(connect, 'backups'))).toBe(0o700);
    expect(mode(backups)).toBe(0o700);
    expect(mode(home.spool)).toBe(0o700);
    // Nothing reached through a link changed.
    expect(mode(outside)).toBe(0o644);
    expect(mode(outsideDir)).toBe(0o755);
    expect(mode(path.join(outsideDir, 'x.json'))).toBe(0o644);
    expect(lstatSync(path.join(connect, 'k2.codex.json')).isSymbolicLink()).toBe(true);
    // The links themselves are what doctor would still see through; take them away and the
    // folder is closed.
    rmSync(path.join(connect, 'k2.codex.json'));
    rmSync(path.join(connect, 'backups', 'k2'));
    expect(open(home.root)).toEqual([]);
  });
});

describe.runIf(!POSIX)('the data folder on Windows', () => {
  it('syncs, rebuilds and keeps spool lines as before', () => {
    mkdirSync(home.spool, { recursive: true });
    appendFileSync(spoolFile(home, 'manual'), keptLine());
    runSync();
    rebuild(home, log);
    expect(existsSync(home.index)).toBe(true);
    expect(existsSync(spoolFile(home, 'manual'))).toBe(true);
  });
});
