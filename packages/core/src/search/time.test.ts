import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { parseTime } from './time.ts';

const now = Date.UTC(2026, 10, 18, 12);
const DAY = 86_400_000;

describe('parseTime', () => {
  it('reads spans back from now', () => {
    expect(parseTime('30m', now)).toBe(now - 30 * 60_000);
    expect(parseTime('12h', now)).toBe(now - 12 * 3_600_000);
    expect(parseTime('7d', now)).toBe(now - 7 * DAY);
    expect(parseTime('2w', now)).toBe(now - 14 * DAY);
    expect(parseTime('0d', now)).toBe(now);
  });

  it('reads a date as the start of the day, or its last millisecond', () => {
    expect(parseTime('2026-10-01', now)).toBe(Date.UTC(2026, 9, 1));
    expect(parseTime('2026-10-01', now, true)).toBe(Date.UTC(2026, 9, 2) - 1);
    expect(parseTime('2028-02-29', now)).toBe(Date.UTC(2028, 1, 29));
  });

  it('reads an ISO date and time', () => {
    expect(parseTime('2026-10-01T10:00:00Z', now)).toBe(Date.UTC(2026, 9, 1, 10));
    expect(parseTime('2026-10-01T10:00:00+02:00', now)).toBe(Date.UTC(2026, 9, 1, 8));
  });

  it('refuses anything else', () => {
    for (const bad of [
      '',
      '7',
      '7 d',
      '7days',
      '10y',
      '-3d',
      '1234567d',
      '2026-02-30',
      '2027-02-29',
      '2026-13-01',
      '2026-1-01',
      '2026-10-01T99:00',
      'yesterday',
    ])
      expect(parseTime(bad, now), bad).toBeNull();
  });

  it('never throws, and returns a finite time or null', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 40 }), (s) => {
        const t = parseTime(s, now);
        return t === null || Number.isFinite(t);
      }),
      { numRuns: 500, seed: 20261117 },
    );
  });
});
