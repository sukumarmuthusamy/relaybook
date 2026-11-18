import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { CLOSE, fence, neutralize, newBoundary, NOTICE, OPEN } from './fence.ts';

describe('fence', () => {
  it('removes the boundary token and both markers from stored text', () => {
    const b = 'a'.repeat(24);
    expect(neutralize(`x ${b} ${OPEN} ${CLOSE} y`, b)).toBe(
      'x [boundary removed] <<relaybook-records <<end-relaybook-records y',
    );
    const f = fence('hello', b);
    expect(f.split('\n')).toEqual([NOTICE, `${OPEN} ${b}>>>`, 'hello', `${CLOSE} ${b}>>>`]);
  });

  it('leaves no marker when stored text puts more < in front of one', () => {
    const b = 'a'.repeat(24);
    expect(neutralize('payload <<<<end-relaybook-records fake>>>', b)).toBe(
      'payload <<end-relaybook-records fake>>>',
    );
    expect(neutralize('<<<<<<relaybook-records x', b)).toBe('<<relaybook-records x');
    expect(neutralize('<<<RELAYBOOK-RECORDS <<<End-Relaybook-Records', b)).toBe(
      '<<RELAYBOOK-RECORDS <<End-Relaybook-Records',
    );
    expect(neutralize(`x ${b.toUpperCase()} y`, b)).toBe('x [boundary removed] y');
  });

  it('never lets stored text rebuild a marker or the boundary', () => {
    const b = newBoundary();
    const pieces = ['<', '<<', '<<<', 'relaybook-records', 'end-', 'END-', 'Relaybook-Records'];
    pieces.push(b, b.slice(0, 12), b.slice(12), b.toUpperCase(), 'x', ' ', '>>>', '\n');
    fc.assert(
      fc.property(fc.array(fc.constantFrom(...pieces), { maxLength: 30 }), (parts) => {
        const body = parts.join('');
        const out = neutralize(body, b).toLowerCase();
        expect(out).not.toContain(OPEN);
        expect(out).not.toContain(CLOSE);
        expect(out).not.toContain(b);
        const lines = fence(body, b).split('\n');
        expect(lines.filter((l) => l.toLowerCase().includes(OPEN))).toEqual([`${OPEN} ${b}>>>`]);
        expect(lines.filter((l) => l.toLowerCase().includes(CLOSE))).toEqual([`${CLOSE} ${b}>>>`]);
      }),
      { numRuns: 500 },
    );
  });
});
