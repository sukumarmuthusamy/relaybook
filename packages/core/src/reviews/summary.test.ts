import { describe, expect, it } from 'vitest';
import { countBySeverity, countsText, findingLine, placeOf, stateText } from './summary.ts';
import type { FindingState } from './types.ts';

const state = (over: Partial<FindingState> = {}): FindingState => ({
  fid: 'rABCDEFGH-0123456789',
  rid: 'rABCDEFGH',
  reviewer: 'codex',
  client: 'c',
  head: null,
  at: 1,
  severity: 'high',
  file: 'src/x.ts',
  line: 42,
  text: 'null deref',
  status: 'open',
  commit: null,
  reason: null,
  statedAt: null,
  ...over,
});

describe('counts', () => {
  it('count by severity and say only the ones present, high first', () => {
    const c = countBySeverity([
      { severity: 'low' },
      { severity: 'high' },
      { severity: 'high' },
      { severity: 'medium' },
    ]);
    expect(c).toEqual({ high: 2, medium: 1, low: 1 });
    expect(countsText(c)).toBe('2 high, 1 medium, 1 low');
    expect(countsText({ high: 0, medium: 3, low: 0 })).toBe('3 medium');
    expect(countsText({ high: 0, medium: 0, low: 0 })).toBe('');
  });
});

describe('places and states', () => {
  it('give file and line, the file alone, or no file', () => {
    expect(placeOf({ file: 'a.ts', line: 3 })).toBe('a.ts:3');
    expect(placeOf({ file: 'a.ts', line: null })).toBe('a.ts');
    expect(placeOf({ file: null, line: null })).toBe('no file');
  });

  it('name the commit of a resolved finding and the reason of a dismissed one', () => {
    expect(stateText(state())).toBe('open');
    expect(stateText(state({ status: 'resolved', commit: 'c'.repeat(40) }))).toBe(
      `resolved (${'c'.repeat(12)})`,
    );
    expect(stateText(state({ status: 'resolved' }))).toBe('resolved');
    expect(stateText(state({ status: 'dismissed', reason: 'by design' }))).toBe(
      'dismissed: by design',
    );
  });
});

describe('findingLine', () => {
  it('is one line, cut to the limit, with the id and state when asked', () => {
    expect(findingLine(state(), { textMax: 100 })).toBe('[high] src/x.ts:42 null deref');
    expect(findingLine(state(), { textMax: 100, id: true, state: true })).toBe(
      '[high] rABCDEFGH-0123456789 src/x.ts:42 (open) null deref',
    );
    const long = findingLine(state({ text: 'x'.repeat(500) }), { textMax: 20 });
    expect(long.endsWith('…')).toBe(true);
    expect(long).toHaveLength('[high] src/x.ts:42 '.length + 20);
  });

  it('cleans what a hand-edited log could hold: line breaks and control characters', () => {
    const esc = String.fromCharCode(0x1b);
    const line = findingLine(state({ text: `a\nb${esc}[31m c`, file: `x${esc}y.ts` }), {
      textMax: 100,
    });
    expect(line).not.toContain('\n');
    expect(line).not.toContain(esc);
  });
});
