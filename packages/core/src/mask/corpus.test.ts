// The masking corpus: catch rate on generated positives, false positives on look-alikes.
// The rates are printed so CI logs show them.

import { describe, expect, it } from 'vitest';
import { Masker } from './masker.ts';
import { lookAlikes, positives, type Positive } from './test-support/corpus.ts';

const masker = new Masker();

/** No piece of the secret this long may survive. */
const FRAGMENT = 8;

/**
 * True when no `FRAGMENT`-character piece of the secret is left in the masked text. A
 * piece that also occurs in the text around the secret (`https://` in another URL)
 * doesn't count.
 */
function caught(p: Positive, masked: string): boolean {
  const around = p.text.split(p.secret).join('\n');
  const n = Math.min(FRAGMENT, p.secret.length);
  for (let i = 0; i + n <= p.secret.length; i++) {
    const piece = p.secret.slice(i, i + n);
    if (masked.includes(piece) && !around.includes(piece)) return false;
  }
  return true;
}

describe('masking corpus', () => {
  const pos = positives();
  const neg = lookAlikes();

  it('has at least 300 positives and 300 look-alikes', () => {
    expect(pos.length).toBeGreaterThanOrEqual(300);
    expect(neg.length).toBeGreaterThanOrEqual(300);
  });

  it('catches at least 98% of positives and changes at most 1% of look-alikes', () => {
    const missed = pos.filter((p) => !caught(p, masker.mask(p.text)));
    const changed = neg.filter((n) => masker.mask(n.text) !== n.text);
    const catchRate = (pos.length - missed.length) / pos.length;
    const fpRate = changed.length / neg.length;
    const pct = (x: number): string => `${(x * 100).toFixed(1)}%`;
    console.log(
      `masking corpus: caught ${String(pos.length - missed.length)}/${String(pos.length)} (${pct(catchRate)}), ` +
        `false positives ${String(changed.length)}/${String(neg.length)} (${pct(fpRate)})`,
    );
    for (const p of missed) console.log(`  missed ${p.family}`);
    for (const n of changed) console.log(`  changed ${n.family}`);
    expect(catchRate).toBeGreaterThanOrEqual(0.98);
    expect(fpRate).toBeLessThanOrEqual(0.01);
  });

  it('stays above the targets for other seeds too', () => {
    for (let seed = 1; seed <= 20; seed++) {
      const p = positives(seed);
      const n = lookAlikes(seed + 1000);
      const missed = p.filter((x) => !caught(x, masker.mask(x.text)));
      const changed = n.filter((x) => masker.mask(x.text) !== x.text);
      const label = `seed ${String(seed)}: missed ${missed.map((x) => x.family).join(', ')}; changed ${changed.map((x) => x.family).join(', ')}`;
      expect(missed.length / p.length, label).toBeLessThanOrEqual(0.02);
      expect(changed.length / n.length, label).toBeLessThanOrEqual(0.01);
    }
  });

  it('is the same on every run', () => {
    expect(positives()).toEqual(pos);
    expect(lookAlikes()).toEqual(neg);
  });
});
