// Wall-clock budgets. These run in the serial Vitest project (one file at a time), so a
// pause from other test files running in parallel can't be taken for a slow pattern.

import { describe, expect, it } from 'vitest';
import { BUILT_IN_RULES, BUILT_IN_SPECS, ENTROPY_RULE } from './masker.ts';
import { expand, seededRng } from './test-support/template.ts';

// Split so the source holds no literal key header.
const PRIVATE = ['PRI', 'VATE'].join('');

describe('regex cost on 1 MB of adversarial text', () => {
  const MB = 1 << 20;
  const fill = (unit: string): string => unit.repeat(Math.ceil(MB / unit.length)).slice(0, MB);
  const generic = [
    'a',
    'A',
    '0',
    ' ',
    '-',
    '=',
    '\n',
    '/',
    'a=',
    'a:',
    'aA0',
    'password=',
    'token: "',
    'x://a:',
    '-u a:',
    `-----BEGIN RSA ${PRIVATE} KEY-----\n`,
    `-----BEGIN ${PRIVATE} KEY-----`,
    'eyJa.',
    'Authorization: Bearer ',
    'docker login ',
    'docker login -p "',
    '-u "a:',
    'mysql ',
    'password=a',
    'DB_PASS=',
    'PuTTY-User-Key-File-2: x\n',
    'PuTTY-User-Key-File-2: x\nA: ',
    'Bearer [',
  ];

  /** Inputs built from the rule's own test strings: near-misses repeated. */
  function nearMisses(id: string): string[] {
    const spec = BUILT_IN_SPECS.find((s) => s.id === id);
    if (spec === undefined) return [];
    return spec.mustMatch.flatMap((t) => {
      const s = expand(t, seededRng(9));
      return [s.slice(0, -1), s.slice(0, Math.min(12, s.length)), `${s.slice(0, -1)} `];
    });
  }

  const rules = [...BUILT_IN_RULES, ENTROPY_RULE];
  it.each(rules.map((r) => [r.id, r] as const))('%s stays under 100 ms', (id, rule) => {
    const time = (text: string): number => {
      const t0 = performance.now();
      // Only the scan time matters, so the matches are dropped.
      const matches = text.matchAll(rule.re);
      while (matches.next().done !== true);
      return performance.now() - t0;
    };
    let worst = 0;
    let worstUnit = '';
    for (const unit of [...generic, ...nearMisses(id)]) {
      // An input over budget is timed up to twice more and its fastest run counts, so a
      // pause from other tests running in parallel isn't taken for a slow pattern. A
      // pattern that really is slow stays slow on every run.
      const text = fill(unit);
      let ms = time(text);
      for (let retry = 0; retry < 2 && ms >= 100; retry++) ms = Math.min(ms, time(text));
      if (ms > worst) {
        worst = ms;
        worstUnit = unit;
      }
    }
    expect(worst, `worst input ${JSON.stringify(worstUnit.slice(0, 30))}`).toBeLessThan(100);
  });
});
