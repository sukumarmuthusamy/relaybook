import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  chooseFid,
  findingDigest,
  isFid,
  isRid,
  newRid,
  normalizeId,
  resolvePrefix,
  ridOf,
} from './ids.ts';
import { FID, RID } from './types.ts';

describe('review ids', () => {
  it('are r and eight Crockford base32 characters, and differ between calls', () => {
    const ids = new Set(Array.from({ length: 200 }, () => newRid()));
    expect(ids.size).toBe(200);
    for (const id of ids) expect(id).toMatch(RID);
  });

  it('use only characters that are not mistaken for each other', () => {
    fc.assert(
      fc.property(fc.uint8Array({ minLength: 8, maxLength: 8 }), (bytes) => {
        const id = newRid(() => bytes);
        expect(id).toMatch(RID);
        expect(id.slice(1)).not.toMatch(/[ILOU]/);
      }),
    );
  });
});

describe('finding ids', () => {
  const digest = (text: string, line: number | null = 1): string =>
    findingDigest('rABCDEFGH', 'codex', 'high', 'src/a.ts', line, text);

  it('depend on the content, the reviewer, the severity and the place, not on a position', () => {
    const base = digest('a problem');
    expect(digest('a problem')).toBe(base);
    expect(digest('another problem')).not.toBe(base);
    expect(digest('a problem', 2)).not.toBe(base);
    expect(findingDigest('rABCDEFGH', 'claude-code', 'high', 'src/a.ts', 1, 'a problem')).not.toBe(
      base,
    );
    expect(findingDigest('rABCDEFGH', 'codex', 'low', 'src/a.ts', 1, 'a problem')).not.toBe(base);
    expect(findingDigest('rABCDEFGJ', 'codex', 'high', 'src/a.ts', 1, 'a problem')).not.toBe(base);
    expect(findingDigest('rABCDEFGH', 'codex', 'high', null, null, 'a problem')).not.toBe(base);
  });

  it('keep ten hex characters, and grow only when another finding holds the shorter id', () => {
    const d = digest('x');
    const first = chooseFid('rABCDEFGH', d, new Set());
    expect(first).toMatch(FID);
    expect(first).toBe(`rABCDEFGH-${d.slice(0, 10)}`);
    const second = chooseFid('rABCDEFGH', d, new Set([first]));
    expect(second).toBe(`rABCDEFGH-${d.slice(0, 12)}`);
    expect(second).toMatch(FID);
    expect(chooseFid('rABCDEFGH', d, new Set([first, second]))).toBe(`rABCDEFGH-${d.slice(0, 14)}`);
  });

  it('tell a review id from a finding id', () => {
    expect(isRid('rABCDEFGH')).toBe(true);
    expect(isRid('rABCDEFGH-0123456789')).toBe(false);
    expect(isFid('rABCDEFGH-0123456789')).toBe(true);
    expect(isFid('rABCDEFGH-012345678')).toBe(false);
    expect(isFid('rABCDEFGH-0123456789AB')).toBe(false);
    expect(ridOf('rABCDEFGH-0123456789')).toBe('rABCDEFGH');
  });
});

describe('prefixes', () => {
  const ids = [
    'r4K7Q2XM',
    'r4K9ZZZZ',
    'r7000000',
    'r4K7Q2XM-0123456789ab',
    'r4K7Q2XM-0123ffffffff',
  ];

  it('are matched without regard to case', () => {
    expect(normalizeId('r4k7q2xm')).toBe('r4K7Q2XM');
    expect(normalizeId('R4K7Q2XM-0123456789AB')).toBe('r4K7Q2XM-0123456789ab');
    expect(resolvePrefix('r70', ids)).toEqual({ kind: 'one', id: 'r7000000' });
    expect(resolvePrefix('R70', ids)).toEqual({ kind: 'one', id: 'r7000000' });
  });

  it('do not turn another first letter into an r', () => {
    expect(normalizeId('xabcd')).not.toMatch(/^r/);
    expect(normalizeId('1234')).not.toMatch(/^r/);
    expect(resolvePrefix('xabcd', ['rABCDEFGH'])).toEqual({ kind: 'none' });
    expect(resolvePrefix('1BCD', ['rABCDEFGH'])).toEqual({ kind: 'none' });
    expect(resolvePrefix('rabcd', ['rABCDEFGH'])).toEqual({ kind: 'one', id: 'rABCDEFGH' });
  });

  it('take a full id as itself even when it starts another one', () => {
    expect(resolvePrefix('r4K7Q2XM', ids)).toEqual({ kind: 'one', id: 'r4K7Q2XM' });
  });

  it('report several matches, and none', () => {
    expect(resolvePrefix('r4K', ids)).toMatchObject({ kind: 'many' });
    expect(resolvePrefix('r4K7Q2XM-0123', ids)).toMatchObject({ kind: 'many' });
    expect(resolvePrefix('r4K7Q2XM-01234', ids)).toEqual({
      kind: 'one',
      id: 'r4K7Q2XM-0123456789ab',
    });
    expect(resolvePrefix('rZZZ', ids)).toEqual({ kind: 'none' });
    expect(resolvePrefix('', ids)).toEqual({ kind: 'none' });
    expect(resolvePrefix('r', ids)).toEqual({ kind: 'none' });
    expect(resolvePrefix('*', ids)).toEqual({ kind: 'none' });
  });
});
