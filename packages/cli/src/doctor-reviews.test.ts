// What `relaybook doctor` says about the review logs: they are plain files within the size
// Relaybook reads, every line readable, and the lock is not a link.

import { homeAt } from '@relaybook/core';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkReviews } from './doctor.ts';

let root: string;
let home: ReturnType<typeof homeAt>;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'rb-doctor-reviews-'));
  home = homeAt(path.join(root, 'home'));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('doctor, reviews', () => {
  it('is fine with no reviews folder at all', () => {
    const c = checkReviews(home);
    expect(c.level).toBe('ok');
    expect(c.detail).toContain('No reviews yet');
  });

  it('is fine with a log whose lines can all be read', () => {
    mkdirSync(home.reviews, { recursive: true });
    writeFileSync(path.join(home.reviews, 'aaaa.jsonl'), '');
    const c = checkReviews(home);
    expect(c.level).toBe('ok');
    expect(c.detail).toContain('1 review log');
  });

  it('warns about a line that cannot be read, and says the rest is still read', () => {
    mkdirSync(home.reviews, { recursive: true });
    writeFileSync(path.join(home.reviews, 'aaaa.jsonl'), 'not json at all\n');
    const c = checkReviews(home);
    expect(c.level).toBe('warn');
    expect(c.detail).toContain('aaaa.jsonl has 1 line(s)');
    expect(c.detail).toContain('Damaged lines are skipped');
    expect(c.fix).toBeDefined();
  });

  it('fails for a log larger than Relaybook reads', () => {
    mkdirSync(home.reviews, { recursive: true });
    const big = path.join(home.reviews, 'big.jsonl');
    writeFileSync(big, '');
    truncateSync(big, 8 * 1_048_576 + 1);
    const c = checkReviews(home);
    expect(c.level).toBe('fail');
    expect(c.detail).toContain('big.jsonl is over 8 MiB');
  });

  it('fails for a link in the place of a log, or of the lock', () => {
    mkdirSync(home.reviews, { recursive: true });
    const target = path.join(root, 'elsewhere.txt');
    writeFileSync(target, 'x');
    try {
      symlinkSync(target, path.join(home.reviews, 'link.jsonl'), 'file');
      symlinkSync(target, home.reviewLock, 'file');
    } catch {
      // Links need a privilege some accounts don't have.
      return;
    }
    const c = checkReviews(home);
    expect(c.level).toBe('fail');
    expect(c.detail).toContain('link.jsonl is a link or not a plain file');
    expect(c.detail).toContain('the review lock is a link or not a plain file');
  });

  it('fails when the reviews folder is a plain file', () => {
    mkdirSync(path.dirname(home.reviews), { recursive: true });
    writeFileSync(home.reviews, 'x');
    const c = checkReviews(home);
    expect(c.level).toBe('fail');
    expect(c.detail).toContain('is a link or not a folder');
  });
});
