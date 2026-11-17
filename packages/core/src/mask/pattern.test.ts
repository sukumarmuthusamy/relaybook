import { describe, expect, it } from 'vitest';
import { patternRisk } from './pattern.ts';
import { BUILT_IN_SPECS, Masker } from './masker.ts';

describe('patternRisk', () => {
  it.each([
    'acme_[a-z0-9]{32}',
    '(?:foo|bar)_[a-z]{8}',
    'x(?:-[a-z]{1,5})?',
    String.raw`\bkey-[0-9a-f]{40}\b`,
    '[*+]{1,3}',
    String.raw`a\{2,\}`,
    '(?<name>[a-z]{2,8})@corp',
    '(?:ab){3}',
  ])('accepts %j', (pattern) => {
    expect(patternRisk(pattern)).toBeNull();
  });

  it.each([
    ['a*', 'unbounded'],
    ['[a-z]+', 'unbounded'],
    ['a{2,}', 'unbounded'],
    ['(a+)+', 'unbounded'],
    ['(a{1,10}){1,10}', 'repeats inside'],
    ['(?:x[a-z]{1,5}){2,4}', 'repeats inside'],
    ['(a|ab){1,30}c', 'alternatives'],
    [String.raw`(x)\1`, 'back-reference'],
    [String.raw`(?<n>x)\k<n>`, 'back-reference'],
    ['(abc', 'unbalanced'],
    ['abc)', 'unbalanced'],
  ])('refuses %j', (pattern, reason) => {
    expect(patternRisk(pattern)).toContain(reason);
  });

  it('is not applied to the built-in rules, which have their own timing test', () => {
    // Several built-in rules repeat a group on purpose, with atomic tokens.
    expect(BUILT_IN_SPECS.some((s) => patternRisk(s.pattern) !== null)).toBe(true);
  });

  it('is enforced by the masker for user rules', () => {
    expect(() => new Masker({ userRules: [{ id: 'slow', pattern: '(a+)+$' }] })).toThrow(
      /could be slow/,
    );
  });
});
