import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createPrivateFile, tightenMode, tightenTree } from './fsutil.ts';

const POSIX = process.platform !== 'win32';
const mode = (p: string): number => statSync(p).mode & 0o777;

let root: string;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'rb-fsutil-'));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe.runIf(POSIX)('closing modes on POSIX', () => {
  it('takes group and other bits off a file or folder and keeps the owner bits', () => {
    const f = path.join(root, 'f');
    writeFileSync(f, 'x');
    chmodSync(f, 0o664);
    expect(tightenMode(f)).toBe(true);
    expect(mode(f)).toBe(0o600);
    expect(tightenMode(f)).toBe(false);
    chmodSync(f, 0o444);
    expect(tightenMode(f)).toBe(true);
    expect(mode(f)).toBe(0o400);
    const d = path.join(root, 'd');
    mkdirSync(d);
    chmodSync(d, 0o755);
    expect(tightenMode(d)).toBe(true);
    expect(mode(d)).toBe(0o700);
  });

  it('never follows a link, to a file or a folder, and leaves what is missing alone', () => {
    const target = path.join(root, 'target');
    writeFileSync(target, 'x');
    chmodSync(target, 0o644);
    const dir = path.join(root, 'outside');
    mkdirSync(dir);
    chmodSync(dir, 0o755);
    writeFileSync(path.join(dir, 'in.json'), '{}');
    chmodSync(path.join(dir, 'in.json'), 0o644);
    const tree = path.join(root, 'tree');
    mkdirSync(tree);
    symlinkSync(target, path.join(tree, 'file link'));
    symlinkSync(dir, path.join(tree, 'dir link'));
    expect(tightenMode(path.join(tree, 'file link'))).toBe(false);
    expect(tightenMode(path.join(root, 'missing'))).toBe(false);
    tightenTree(tree);
    expect(mode(target)).toBe(0o644);
    expect(mode(dir)).toBe(0o755);
    expect(mode(path.join(dir, 'in.json'))).toBe(0o644);
    // A link given as the folder itself is not walked either.
    expect(tightenTree(path.join(tree, 'dir link'))).toBe(0);
    expect(mode(dir)).toBe(0o755);
  });

  it('leaves a file with another hard link alone, and still closes its neighbours', () => {
    // The sentinel stands for a file of the user's outside the data folder.
    const outside = path.join(root, 'outside');
    mkdirSync(outside);
    const sentinel = path.join(outside, 'notes.txt');
    writeFileSync(sentinel, 'mine');
    chmodSync(sentinel, 0o644);
    const tree = path.join(root, 'tree');
    mkdirSync(tree);
    chmodSync(tree, 0o755);
    const hard = path.join(tree, 'record.json');
    linkSync(sentinel, hard);
    const own = path.join(tree, 'own.json');
    writeFileSync(own, '{}');
    chmodSync(own, 0o644);

    expect(statSync(hard).nlink).toBe(2);
    const closed = tightenTree(tree);
    expect(mode(sentinel)).toBe(0o644);
    expect(mode(hard)).toBe(0o644);
    expect(mode(own)).toBe(0o600);
    expect(mode(tree)).toBe(0o700);
    expect(closed).toBe(2);
    expect(tightenMode(hard)).toBe(false);

    // Once the other link is gone, the file is the data folder's alone and is closed.
    rmSync(sentinel);
    expect(tightenTree(tree)).toBe(1);
    expect(mode(hard)).toBe(0o600);
  });

  it('does not hang on, or change, a named pipe', () => {
    const fifo = path.join(root, 'fifo');
    if (spawnSync('mkfifo', ['-m', '644', fifo]).status !== 0) return;
    expect(tightenMode(fifo)).toBe(false);
    expect(tightenTree(root)).toBe(0);
    expect(mode(fifo)).toBe(0o644);
  });

  it('counts what it closed in a tree', () => {
    const t = path.join(root, 't');
    mkdirSync(path.join(t, 'a', 'b'), { recursive: true });
    writeFileSync(path.join(t, 'a', 'b', 'f'), '');
    writeFileSync(path.join(t, 'g'), '');
    for (const p of [t, path.join(t, 'a'), path.join(t, 'a', 'b')]) chmodSync(p, 0o755);
    for (const p of [path.join(t, 'a', 'b', 'f'), path.join(t, 'g')]) chmodSync(p, 0o644);
    chmodSync(root, 0o700);
    expect(tightenTree(t)).toBe(5);
    expect(tightenTree(t)).toBe(0);
  });

  it('creates a private file only where nothing is', () => {
    const was = process.umask(0);
    try {
      const f = path.join(root, 'new.db');
      createPrivateFile(f);
      expect(mode(f)).toBe(0o600);
      expect(readFileSync(f, 'utf8')).toBe('');
      writeFileSync(f, 'data');
      chmodSync(f, 0o644);
      createPrivateFile(f);
      expect(readFileSync(f, 'utf8')).toBe('data');
      expect(mode(f)).toBe(0o644);
      const dangling = path.join(root, 'dangling');
      symlinkSync(path.join(root, 'nowhere'), dangling);
      createPrivateFile(dangling);
      expect(lstatSync(dangling).isSymbolicLink()).toBe(true);
      expect(existsSync(path.join(root, 'nowhere'))).toBe(false);
      createPrivateFile(path.join(root, 'no folder', 'x.db'));
      expect(existsSync(path.join(root, 'no folder'))).toBe(false);
    } finally {
      process.umask(was);
    }
  });
});

describe.runIf(!POSIX)('closing modes on Windows', () => {
  it('does nothing: access there comes from the folder ACL', () => {
    const f = path.join(root, 'f');
    writeFileSync(f, 'x');
    expect(tightenMode(f)).toBe(false);
    expect(tightenTree(root)).toBe(0);
    createPrivateFile(path.join(root, 'new.db'));
    expect(existsSync(path.join(root, 'new.db'))).toBe(false);
  });
});
