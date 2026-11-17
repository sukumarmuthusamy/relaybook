// The masking corpus: catch rate on generated positives, false positives on look-alikes.
// The rates are printed so CI logs show them.

import { describe, expect, it } from 'vitest';
import { BUILT_IN_SPECS, Masker } from './masker.ts';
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

  // A miss is a secret written to disk, so none is allowed, on any seed: a rate would
  // let a broken rule for a small family pass.
  it('catches every positive and changes no look-alike', () => {
    const missed = pos.filter((p) => !caught(p, masker.mask(p.text)));
    const changed = neg.filter((n) => masker.mask(n.text) !== n.text);
    // stdout, so the numbers show in CI logs whether or not the test passes.
    process.stdout.write(
      `masking corpus: caught ${String(pos.length - missed.length)}/${String(pos.length)}, ` +
        `false positives ${String(changed.length)}/${String(neg.length)}\n`,
    );
    expect(missed.map((p) => `${p.family}: ${p.text}`)).toEqual([]);
    expect(changed.map((n) => `${n.family}: ${n.text}`)).toEqual([]);
  });

  it('catches every positive for other seeds too, and changes at most 1% of look-alikes', () => {
    for (let seed = 1; seed <= 50; seed++) {
      const p = positives(seed);
      const n = lookAlikes(seed + 1000);
      const missed = p.filter((x) => !caught(x, masker.mask(x.text)));
      const changed = n.filter((x) => masker.mask(x.text) !== x.text);
      const label = `seed ${String(seed)}`;
      expect(
        missed.map((x) => `${x.family}: ${x.text}`),
        label,
      ).toEqual([]);
      expect(
        changed.length / n.length,
        `${label}: ${changed.map((x) => x.family).join(', ')}`,
      ).toBeLessThanOrEqual(0.01);
    }
  });

  it('has positives for every built-in rule', () => {
    const families = new Set(pos.map((p) => p.family));
    const ids = BUILT_IN_SPECS.map((s) => s.id);
    expect(ids.filter((id) => !families.has(id))).toEqual([]);
  });

  it('is the same on every run', () => {
    expect(positives()).toEqual(pos);
    expect(lookAlikes()).toEqual(neg);
  });
});
