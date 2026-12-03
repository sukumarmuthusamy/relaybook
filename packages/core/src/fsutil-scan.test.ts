// sync walks the spool and connect folders on every run, so the walk should only open what it
// may need to close: an entry lstat already shows as owner-only costs no open, fstat or close.
// openSync is wrapped (and still called through) so the test can count the opens.

import type * as Fs from 'node:fs';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { tightenTree } from './fsutil.ts';

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof Fs>();
  return { ...fs, openSync: vi.fn(fs.openSync) };
});

const POSIX = process.platform !== 'win32';
const mode = (p: string): number => statSync(p).mode & 0o777;
const opens = vi.mocked(openSync);

let root: string;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'rb-fsutil-scan-'));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** A closed tree like connect's: `projects` folders, each with a record and three backups. */
function closedTree(projects: number): string {
  const tree = path.join(root, 'connect');
  mkdirSync(tree, { mode: 0o700 });
  chmodSync(tree, 0o700);
  for (let i = 0; i < projects; i++) {
    const dir = path.join(tree, 'backups', String(i));
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    for (const name of ['a', 'b', 'c']) {
      writeFileSync(path.join(dir, name), 'x', { mode: 0o600 });
      chmodSync(path.join(dir, name), 0o600);
    }
    writeFileSync(path.join(tree, `${String(i)}.json`), '{}', { mode: 0o600 });
    chmodSync(path.join(tree, `${String(i)}.json`), 0o600);
  }
  chmodSync(path.join(tree, 'backups'), 0o700);
  return tree;
}

describe.runIf(POSIX)('walking a tree to close it', () => {
  it('opens nothing when everything in it is already owner-only', () => {
    const tree = closedTree(20);
    opens.mockClear();
    expect(tightenTree(tree)).toBe(0);
    expect(opens).not.toHaveBeenCalled();
  });

  it('still walks closed folders, and opens only what is open', () => {
    const tree = closedTree(20);
    const deep = path.join(tree, 'backups', '7', 'b');
    chmodSync(deep, 0o644);
    const folder = path.join(tree, 'backups', '12');
    chmodSync(folder, 0o750);
    opens.mockClear();
    expect(tightenTree(tree)).toBe(2);
    expect(opens.mock.calls.map((c) => c[0]).sort()).toEqual([deep, folder].sort());
    expect(mode(deep)).toBe(0o600);
    expect(mode(folder)).toBe(0o700);
  });
});
