// Masking: every text field goes through here before anything is written to
// Relaybook storage or leaves it.
//
// Three passes, all on the original text:
//   1. known shapes (rules.json): provider keys, tokens, key blocks, credentials in
//      URLs and commands, secret assignments
//   2. entropy: a 20+ character value next to a secret-looking key name, with letters
//      and Shannon entropy of at least 3.5 bits per character (4.2 and mixed case
//      when it has no digit)
//   3. user rules from config
// The spans found are merged and each is replaced by `[masked:<rule-id>]`. The token
// doesn't depend on the secret, so it leaks neither its value nor its length.
//
// Masking is idempotent because a span that lies wholly inside an existing token for
// one of this masker's own rule ids is skipped. Nothing else about a `[masked:` string
// is trusted: text that merely contains one is masked like any other text.

import type { MaskedEvent, RelayEvent } from '../events.ts';
import { mapText } from '../events.ts';
import { patternRisk } from './pattern.ts';
import rulesFile from './rules.json' with { type: 'json' };

/** Raised when the rules get stronger, so older journal entries can be re-masked. */
export const MASK_VERSION = 1;

export const maskToken = (ruleId: string): string => `[masked:${ruleId}]`;

export interface RuleSpec {
  id: string;
  pattern: string;
  flags: string;
  mustMatch: string[];
  mustNotMatch: string[];
}

export interface Rule {
  id: string;
  /** Global, without match indices: indices make matching about four times slower. */
  re: RegExp;
  /** The same pattern, sticky and with indices, for matches the fast path can't place. */
  sticky: RegExp;
}

export interface Span {
  start: number;
  end: number;
  rule: string;
}

const RULE_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

function asSpecs(value: unknown): RuleSpec[] {
  if (typeof value !== 'object' || value === null) throw new Error('rules.json: not an object');
  const rules = (value as { rules?: unknown }).rules;
  if (!Array.isArray(rules)) throw new Error('rules.json: "rules" is not an array');
  const seen = new Set<string>();
  return rules.map((r: unknown) => {
    if (typeof r !== 'object' || r === null) throw new Error('rules.json: a rule is not an object');
    const { id, pattern, flags, mustMatch, mustNotMatch } = r as Record<string, unknown>;
    if (typeof id !== 'string' || !RULE_ID.test(id) || seen.has(id))
      throw new Error(`rules.json: bad id ${String(id)}`);
    seen.add(id);
    if (typeof pattern !== 'string' || typeof flags !== 'string' || !/^i?$/.test(flags)) {
      throw new Error(`rules.json: bad pattern or flags in ${id}`);
    }
    const strings = (v: unknown): v is string[] =>
      Array.isArray(v) && v.every((s) => typeof s === 'string');
    if (
      !strings(mustMatch) ||
      !strings(mustNotMatch) ||
      mustMatch.length === 0 ||
      mustNotMatch.length === 0
    ) {
      throw new Error(`rules.json: ${id} needs test strings that must and must not match`);
    }
    return { id, pattern, flags, mustMatch, mustNotMatch };
  });
}

/** The built-in rule specs, checked. */
export const BUILT_IN_SPECS: readonly RuleSpec[] = asSpecs(rulesFile);

export function compileRule(id: string, pattern: string, flags = ''): Rule {
  return {
    id,
    re: new RegExp(pattern, `g${flags}`),
    sticky: new RegExp(pattern, `dy${flags}`),
  };
}

export const BUILT_IN_RULES: readonly Rule[] = BUILT_IN_SPECS.map((s) =>
  compileRule(s.id, s.pattern, s.flags),
);

/**
 * Where the part to mask is: the `secret...` group when there is one, else the whole
 * match. When the secret's text occurs only once in the match, that occurrence is the
 * group, so its place follows from the match text. Otherwise a sticky re-match with
 * indices places it.
 */
export function secretRange(
  text: string,
  m: RegExpMatchArray,
  rule: Rule,
): [number, number] | null {
  const at = m.index;
  if (at === undefined) return null;
  const whole = m[0];
  let secret: string | undefined;
  if (m.groups !== undefined) {
    // Groups that didn't take part in the match are undefined at run time, whatever the
    // library types say.
    for (const [name, value] of Object.entries(m.groups) as [string, string | undefined][]) {
      if (name.startsWith('secret') && value !== undefined) {
        secret = value;
        break;
      }
    }
  }
  if (secret === undefined) return [at, at + whole.length];
  const last = whole.lastIndexOf(secret);
  if (last !== -1 && whole.indexOf(secret) === last) return [at + last, at + last + secret.length];
  return indexedRange(text, at, rule);
}

/** The secret group's range from a sticky re-match with indices. */
export function indexedRange(text: string, at: number, rule: Rule): [number, number] | null {
  rule.sticky.lastIndex = at;
  const d = rule.sticky.exec(text);
  const indices = d?.indices;
  if (indices === undefined) return null;
  const groups = (indices.groups ?? {}) as Record<string, [number, number] | undefined>;
  for (const [name, r] of Object.entries(groups)) {
    if (name.startsWith('secret') && r !== undefined) return r;
  }
  return indices[0] ?? null;
}

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Where the `[masked:<id>]` tokens for the given rule ids are in the text, in order. */
export function tokenRanges(text: string, ruleIds: readonly string[]): [number, number][] {
  if (ruleIds.length === 0 || !text.includes('[masked:')) return [];
  const re = new RegExp(`\\[masked:(?:${ruleIds.map(escapeRegExp).join('|')})\\]`, 'g');
  return Array.from(text.matchAll(re), (m) => [m.index, m.index + m[0].length]);
}

/** True when [start, end) lies wholly inside one of the sorted, disjoint token ranges. */
function insideToken(start: number, end: number, tokens: readonly [number, number][]): boolean {
  // The last token that starts at or before `start`.
  let lo = 0;
  let hi = tokens.length - 1;
  let found: [number, number] | undefined;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const t = tokens[mid];
    if (t === undefined) break;
    if (t[0] <= start) {
      found = t;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return found !== undefined && end <= found[1];
}

/**
 * Finds what one rule would mask. Groups named `secret...` narrow the span. A span that
 * lies wholly inside one of `tokens`, the masker's own earlier output, is skipped.
 */
export function ruleSpans(
  text: string,
  rule: Rule,
  allow: ReadonlySet<string>,
  tokens: readonly [number, number][] = [],
): Span[] {
  const spans: Span[] = [];
  for (const m of text.matchAll(rule.re)) {
    const range = secretRange(text, m, rule);
    if (range === null) continue;
    const [start, end] = range;
    if (end <= start || insideToken(start, end, tokens)) continue;
    if (allow.has(text.slice(start, end)) || allow.has(m[0])) continue;
    spans.push({ start, end, rule: rule.id });
  }
  return spans;
}

/** Shannon entropy in bits per character. */
export function shannonEntropy(s: string): number {
  if (s.length === 0) return 0;
  const counts = new Map<string, number>();
  let n = 0;
  for (const ch of s) {
    counts.set(ch, (counts.get(ch) ?? 0) + 1);
    n++;
  }
  let h = 0;
  for (const c of counts.values()) {
    const p = c / n;
    h -= p * Math.log2(p);
  }
  return h;
}

export const ENTROPY_RULE: Rule = compileRule(
  'entropy',
  String.raw`(?:key|secret|token|passw(?:or)?d|pass|cred(?:ential)?s?|sig(?:nature)?|session|cookie|auth|bearer|salt|private)[a-z0-9_.-]{0,30}["']?\s{0,5}(?::=|=>|[:=])\s{0,5}["']?(?<secret>[A-Za-z0-9+/=_.~-]{20,4000})`,
  'i',
);
/** Bits per character for a value with digits and letters. */
export const ENTROPY_THRESHOLD = 3.5;
/** A value with no digit must mix cases and clear a higher bar, so camelCase names pass. */
export const ENTROPY_THRESHOLD_NO_DIGIT = 4.2;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function looksRandom(value: string): boolean {
  if (UUID.test(value) || !/[A-Za-z]/.test(value)) return false;
  const h = shannonEntropy(value);
  if (/[0-9]/.test(value)) return h >= ENTROPY_THRESHOLD;
  return /[A-Z]/.test(value) && /[a-z]/.test(value) && h >= ENTROPY_THRESHOLD_NO_DIGIT;
}

function entropySpans(
  text: string,
  allow: ReadonlySet<string>,
  tokens: readonly [number, number][],
): Span[] {
  return ruleSpans(text, ENTROPY_RULE, allow, tokens).filter((s) =>
    looksRandom(text.slice(s.start, s.end)),
  );
}

/** Sorts spans and joins overlapping or touching ones. The first span's rule names the result. */
export function mergeSpans(spans: Span[]): Span[] {
  const sorted = [...spans].sort((a, b) => a.start - b.start || b.end - a.end);
  const out: Span[] = [];
  for (const s of sorted) {
    const last = out.at(-1);
    if (last !== undefined && s.start <= last.end) {
      if (s.end > last.end) last.end = s.end;
    } else {
      out.push({ ...s });
    }
  }
  return out;
}

export function applySpans(text: string, spans: readonly Span[]): string {
  let out = '';
  let pos = 0;
  for (const s of spans) {
    out += text.slice(pos, s.start) + maskToken(s.rule);
    pos = s.end;
  }
  return out + text.slice(pos);
}

export interface MaskerOptions {
  /** Extra rules, applied after the built-in ones. Ids are prefixed with `user-`. */
  userRules?: readonly { id: string; pattern: string }[];
  /** Exact values that are never masked. */
  allow?: readonly string[];
  /** Replaced in tests to check one rule on its own. */
  rules?: readonly Rule[];
  entropy?: boolean;
}

export class Masker {
  readonly version = MASK_VERSION;
  private readonly rules: readonly Rule[];
  private readonly allow: ReadonlySet<string>;
  private readonly entropy: boolean;
  /** The rule ids this masker writes, so that its own tokens are recognized. */
  private readonly ids: readonly string[];

  constructor(options: MaskerOptions = {}) {
    const user = (options.userRules ?? []).map((r) => {
      // Config refuses these already; this keeps any other caller to the same bar.
      const risk = patternRisk(r.pattern);
      if (risk !== null) throw new Error(`user rule ${r.id} could be slow: ${risk}`);
      return compileRule(`user-${r.id}`, r.pattern);
    });
    this.rules = [...(options.rules ?? BUILT_IN_RULES), ...user];
    this.allow = new Set(options.allow ?? []);
    this.entropy = options.entropy ?? true;
    this.ids = [...this.rules.map((r) => r.id), ENTROPY_RULE.id];
  }

  /** The spans that would be masked, merged. */
  spans(text: string): Span[] {
    const tokens = tokenRanges(text, this.ids);
    const spans: Span[] = [];
    for (const rule of this.rules) spans.push(...ruleSpans(text, rule, this.allow, tokens));
    if (this.entropy) spans.push(...entropySpans(text, this.allow, tokens));
    return mergeSpans(spans);
  }

  mask(text: string): string {
    if (text.length === 0) return text;
    const spans = this.spans(text);
    return spans.length === 0 ? text : applySpans(text, spans);
  }

  /**
   * Masks every text field of an event and records the masking version. Session ids
   * aren't text: they're kept as they are, so they must be opaque. One the masker
   * would change is refused, and the sync drops that session rather than store it.
   */
  maskEvent(event: RelayEvent): MaskedEvent {
    const parent = event.kind === 'session.start' ? event.parent : null;
    for (const id of [event.session, parent]) {
      if (id !== null && this.mask(id) !== id) {
        throw new Error('maskEvent: a session id looks like it holds a secret');
      }
    }
    const masked = mapText(event, (s) => this.mask(s));
    return { ...masked, maskVersion: this.version } as MaskedEvent;
  }
}
