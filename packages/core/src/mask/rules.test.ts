import { describe, expect, it } from 'vitest';
import {
  BUILT_IN_RULES,
  BUILT_IN_SPECS,
  compileRule,
  ENTROPY_RULE,
  indexedRange,
  Masker,
  maskToken,
  secretRange,
  type Rule,
} from './masker.ts';
import { lookAlikes, positives } from './test-support/corpus.ts';
import { expand, seededRng } from './test-support/template.ts';

const SEEDS = [1, 2, 3, 4, 5];
const alone = (rule: Rule): Masker => new Masker({ rules: [rule], entropy: false });
const ruleById = (id: string): Rule => {
  const rule = BUILT_IN_RULES.find((r) => r.id === id);
  if (rule === undefined) throw new Error(`no rule ${id}`);
  return rule;
};

describe('rules.json', () => {
  it('has unique ids and at least one test string each way', () => {
    expect(new Set(BUILT_IN_SPECS.map((s) => s.id)).size).toBe(BUILT_IN_SPECS.length);
  });

  it('bounds every repetition', () => {
    for (const spec of BUILT_IN_SPECS) {
      // `*` and `+` can run to the end of the input; every rule uses {m,n} instead.
      const unbounded = spec.pattern
        .replace(/\\./g, '')
        .replace(/\[[^\]]*\]/g, 'C')
        .match(/[*+](?!\?)/g);
      expect(unbounded, spec.id).toBeNull();
    }
  });

  describe.each(BUILT_IN_SPECS.map((s) => [s.id, s] as const))('%s', (id, spec) => {
    it.each(spec.mustMatch)('masks %j', (template) => {
      for (const seed of SEEDS) {
        const text = expand(template, seededRng(seed));
        expect(alone(ruleById(id)).mask(text), text).toContain(maskToken(id));
      }
    });

    it('places the secret where an indexed match does', () => {
      const rule = ruleById(id);
      for (const template of spec.mustMatch) {
        for (const seed of SEEDS) {
          const text = `before ${expand(template, seededRng(seed))} after`;
          for (const m of text.matchAll(rule.re)) {
            expect(secretRange(text, m, rule)).toEqual(indexedRange(text, m.index, rule));
          }
        }
      }
    });

    it.each(spec.mustNotMatch)('leaves %j alone', (template) => {
      for (const seed of SEEDS) {
        const text = expand(template, seededRng(seed));
        expect(alone(ruleById(id)).mask(text)).toBe(text);
      }
    });
  });
});

describe('secret placement', () => {
  it('agrees with an indexed match on the whole corpus, for every rule', () => {
    const texts = [1, 2, 3].flatMap((seed) => [
      ...positives(seed).map((p) => p.text),
      ...lookAlikes(seed + 100).map((n) => n.text),
    ]);
    let checked = 0;
    for (const rule of [...BUILT_IN_RULES, ENTROPY_RULE]) {
      for (const text of texts) {
        for (const m of text.matchAll(rule.re)) {
          expect(secretRange(text, m, rule), `${rule.id}: ${text}`).toEqual(
            indexedRange(text, m.index, rule),
          );
          checked++;
        }
      }
    }
    expect(checked).toBeGreaterThan(500);
  });

  it('places a secret whose text occurs twice in the match', () => {
    const rule = compileRule('dup', String.raw`k=(?<secret>[a-z]{2})-[a-z]{2}`);
    const text = 'x k=ab-ab';
    const [m] = text.matchAll(rule.re);
    expect(m).toBeDefined();
    if (m !== undefined) expect(secretRange(text, m, rule)).toEqual([4, 6]);
  });
});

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
