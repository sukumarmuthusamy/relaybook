// A lock is never taken through a link. On Windows, creating a file through a dangling link
// creates its target; on Linux and macOS the same link used to make the wait loop spin.

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { acquireLock, acquireLockAsync, LockUnsafeError } from './lock.ts';

let dir: string;
let lock: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'rb-lock-links-'));
  mkdirSync(path.join(dir, 'reviews'));
  lock = path.join(dir, 'reviews', '.lock');
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** False when this account may not make links of that kind. */
function link(target: string, at: string, type: 'file' | 'junction'): boolean {
  try {
    symlinkSync(target, at, type);
    return true;
  } catch {
    return false;
  }
}

describe('a link at the lock path', () => {
  it('is refused by the blocking acquire, and nothing is created at its target', () => {
    const outside = path.join(dir, 'outside-lock');
    if (!link(outside, lock, 'file')) return;
    expect(() => acquireLock(lock, { waitMs: 200 })).toThrow(LockUnsafeError);
    expect(existsSync(outside)).toBe(false);
  });

  it('is refused by the async acquire, and nothing is created at its target', async () => {
    const outside = path.join(dir, 'outside-lock');
    if (!link(outside, lock, 'file')) return;
    await expect(acquireLockAsync(lock, { waitMs: 200 })).rejects.toBeInstanceOf(LockUnsafeError);
    expect(existsSync(outside)).toBe(false);
  });

  it('is refused when it points at a file that exists, which is left as it was', async () => {
    const target = path.join(dir, 'precious');
    writeFileSync(target, 'keep me');
    if (!link(target, lock, 'file')) return;
    expect(() => acquireLock(lock)).toThrow(LockUnsafeError);
    await expect(acquireLockAsync(lock)).rejects.toBeInstanceOf(LockUnsafeError);
    expect(readFileSync(target, 'utf8')).toBe('keep me');
  });

  it('is refused when it is a junction or a folder', async () => {
    const elsewhere = path.join(dir, 'elsewhere');
    mkdirSync(elsewhere);
    if (link(elsewhere, lock, 'junction')) {
      expect(() => acquireLock(lock)).toThrow(LockUnsafeError);
      await expect(acquireLockAsync(lock)).rejects.toBeInstanceOf(LockUnsafeError);
      rmSync(lock, { force: true });
    }
    mkdirSync(lock);
    expect(() => acquireLock(lock)).toThrow(LockUnsafeError);
  });

  it('does not stop a lock at a plain path, before or after a link is removed', async () => {
    const outside = path.join(dir, 'outside-lock');
    if (link(outside, lock, 'file')) {
      expect(() => acquireLock(lock)).toThrow(LockUnsafeError);
      rmSync(lock);
    }
    const a = acquireLock(lock);
    expect(existsSync(lock)).toBe(true);
    a.release();
    expect(existsSync(lock)).toBe(false);
    const b = await acquireLockAsync(lock);
    b.release();
    expect(existsSync(outside)).toBe(false);
  });
});
