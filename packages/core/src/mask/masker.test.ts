import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { eventId, type RelayEvent } from '../events.ts';
import {
  BUILT_IN_RULES,
  looksRandom,
  MASK_VERSION,
  Masker,
  maskToken,
  mergeSpans,
  shannonEntropy,
} from './masker.ts';
import { lookAlikes, positives } from './test-support/corpus.ts';
import { expand, seededRng } from './test-support/template.ts';

const masker = new Masker();
const key = (seed: number): string => expand('AKIA{U16}', seededRng(seed));

describe('Masker', () => {
  it('replaces a known shape and keeps the text around it', () => {
    const k = key(1);
    expect(masker.mask(`use ${k} for staging`)).toBe(
      `use ${maskToken('aws-access-key-id')} for staging`,
    );
  });

  it('masks only the value of an assignment', () => {
    const v = expand('{A20}9', seededRng(2));
    // Two rules find this span; whichever names it, only the value goes.
    expect(masker.mask(`DB_PASSWORD=${v}`)).toMatch(/^DB_PASSWORD=\[masked:[a-z-]+\]$/);
  });

  it('leaves empty and secret-free text untouched', () => {
    expect(masker.mask('')).toBe('');
    expect(masker.mask('npm test passed')).toBe('npm test passed');
  });

  it('never masks an allowlisted value', () => {
    const k = key(3);
    expect(new Masker({ allow: [k] }).mask(`key ${k}`)).toBe(`key ${k}`);
  });

  it('applies user rules with a user- prefix', () => {
    const m = new Masker({ userRules: [{ id: 'acme', pattern: 'acme_[a-z0-9]{8}' }] });
    expect(m.mask('token acme_abcd1234 here')).toBe(`token ${maskToken('user-acme')} here`);
  });

  it('survives a user rule that can match the empty string', () => {
    const m = new Masker({ userRules: [{ id: 'empty', pattern: 'x{0,5}' }] });
    expect(m.mask('abc')).toBe('abc');
  });

  it('refuses a session or parent id that holds a secret, and keeps opaque ids', () => {
    const base = {
      v: 1 as const,
      id: eventId('claude-code', 's', 0, 0),
      tool: 'claude-code' as const,
      project: null,
      at: 1,
      maskVersion: 0,
    };
    const k = key(5);
    const prompt = (session: string): RelayEvent => ({
      ...base,
      session,
      kind: 'prompt',
      text: 'x',
    });
    const start = (parent: string): RelayEvent => ({
      ...base,
      session: 's',
      kind: 'session.start',
      cwd: null,
      model: null,
      branch: null,
      parent,
    });
    expect(() => masker.maskEvent(prompt(`proj-${k}`))).toThrow(/session id/);
    expect(() => masker.maskEvent(start(k))).toThrow(/session id/);
    const id = '5959ae9d-0375-4871-b06c-8bbf10932000.agent-ad0f6642fa790c23d';
    expect(masker.maskEvent(prompt(id)).session).toBe(id);
  });

  it('merges overlapping spans into one token', () => {
    expect(
      mergeSpans([
        { start: 5, end: 10, rule: 'b' },
        { start: 0, end: 6, rule: 'a' },
        { start: 20, end: 25, rule: 'c' },
      ]),
    ).toEqual([
      { start: 0, end: 10, rule: 'a' },
      { start: 20, end: 25, rule: 'c' },
    ]);
  });

  it('masks every text field of an event and records the version', () => {
    const k = key(4);
    const event: RelayEvent = {
      v: 1,
      id: eventId('claude-code', 's', 0, 0),
      session: 's',
      tool: 'claude-code',
      project: null,
      at: 1,
      maskVersion: 0,
      kind: 'command',
      cmd: `aws configure set aws_access_key_id ${k}`,
      exit: null,
      isTest: false,
    };
    const masked = masker.maskEvent(event);
    expect(masked.maskVersion).toBe(MASK_VERSION);
    expect(JSON.stringify(masked)).not.toContain(k);
    // The input event is left as it was.
    expect(JSON.stringify(event)).toContain(k);
  });
});

// Split so the source holds no literal key header.
const PRIVATE = ['PRI', 'VATE'].join('');

describe('text that already holds a [masked: token', () => {
  const rng = seededRng(11);
  const pw = expand('{A16}9!', rng);
  const tok = expand('{B32}', rng);
  const body = expand('{S64}', rng);

  it.each([
    ['a quoted password', `password="[masked:foo]${pw}"`, pw],
    [
      'a quoted password after one of its own tokens',
      `password="[masked:secret-assignment]${pw}"`,
      pw,
    ],
    ['a bearer token', `Authorization: Bearer [masked:x]_${tok}`, tok],
    ['a bare bearer token', `curl -H "Bearer [masked:x]${tok}"`, tok],
    ['a URL password', `https://user:[masked:foo]${pw}@example.com/`, pw],
    [
      'a private key block',
      `-----BEGIN RSA ${PRIVATE} KEY-----\nMIIE[masked:x]${body}\n${body}==\n-----END RSA ${PRIVATE} KEY-----`,
      body,
    ],
  ])('still masks %s', (_label, text, secret) => {
    const out = masker.mask(text);
    expect(out).not.toContain(secret);
    expect(masker.mask(out)).toBe(out);
  });

  it("skips only spans inside this masker's own tokens", () => {
    const once = masker.mask(`DB_PASSWORD=${pw} and ${key(12)}`);
    expect(masker.mask(once)).toBe(once);
    // A token for a rule this masker doesn't have is just text.
    expect(masker.mask('password="[masked:not-a-rule]"')).toBe(
      `password="${maskToken('secret-assignment')}"`,
    );
  });

  it("doesn't let a token-shaped string hide a secret inside it", () => {
    const k = expand('ghp_{A36}', rng);
    expect(masker.mask(`[masked:${k}]`)).not.toContain(k);
  });
});

describe('credential shapes from the security review', () => {
  const rng = seededRng(13);
  const w = (n: number): string => expand(`{W${String(n)}}`, rng);

  // [label, text before, secret, text after]
  const cases: [string, string, string, string][] = [
    [
      'a quoted docker password with spaces',
      'docker login -u admin -p "',
      `my ${w(6)} 123!`,
      '" r.io',
    ],
    ['a quoted curl password with spaces', "curl -u 'admin:", `my ${w(6)} 9`, "' https://x.io"],
    ['a dotted password', 'password=', `db.${w(6)}123!`, ''],
    ['a password with a dot in the middle', 'password=', `${w(11)}.p4ss`, ''],
    ['a short quoted password', 'password="', `p4${w(2)}!`, '"'],
    ['a short env password', 'DB_PASS=', `${w(2)}12!`, ''],
    ['a lower-case password', 'password=', w(9), ''],
    ['a long lower-case passphrase', 'password=', w(25), ''],
  ];

  it.each(cases)('masks %s', (_label, before, secret, after) => {
    const out = masker.mask(`${before}${secret}${after}`);
    expect(out).toMatch(/\[masked:[a-z-]+\]/);
    // No 4-character piece of the secret survives, and the text around it does.
    const around = `${before} ${after}`;
    for (let i = 0; i + 4 <= secret.length; i++) {
      const piece = secret.slice(i, i + 4);
      if (!around.includes(piece)) expect(out, piece).not.toContain(piece);
    }
    expect(out.startsWith(before) && out.endsWith(after)).toBe(true);
  });

  it('masks a PuTTY key, LF or CRLF', () => {
    for (const nl of ['\n', '\r\n']) {
      const priv = expand('{S64}', rng);
      const ppk = [
        'PuTTY-User-Key-File-2: ssh-rsa',
        'Encryption: none',
        'Comment: rsa-key',
        'Public-Lines: 1',
        expand('{S64}', rng),
        'Private-Lines: 1',
        priv,
        expand('Private-MAC: {H40}', rng),
      ].join(nl);
      const out = masker.mask(`saved:${nl}${ppk}${nl}done`);
      expect(out).toBe(`saved:${nl}${maskToken('putty-private-key')}${nl}done`);
    }
  });

  it('stops a cut-short key at the end of its JSON string', () => {
    const body = expand('{S64}', rng);
    const text = `{"k":"-----BEGIN ${PRIVATE} KEY-----\\n${body}","safe":"public"}`;
    expect(masker.mask(text)).toBe(`{"k":"${maskToken('private-key-block')}","safe":"public"}`);
  });
});

describe('entropy pass', () => {
  it('measures entropy in bits per character', () => {
    expect(shannonEntropy('')).toBe(0);
    expect(shannonEntropy('aaaa')).toBe(0);
    expect(shannonEntropy('abcd')).toBe(2);
  });

  it('needs a digit, a letter and enough entropy, and skips UUIDs', () => {
    expect(looksRandom(expand('{A30}7', seededRng(5)))).toBe(true);
    expect(looksRandom('aaaaaaaaaaaaaaaaaaaaaaaa1')).toBe(false);
    expect(looksRandom('abcdefghijklmnopqrstuvwxyz')).toBe(false);
    expect(looksRandom('5959ae9d-0375-4871-b06c-8bbf10932000')).toBe(false);
  });

  it('masks a random value next to a secret-looking key that no rule knows', () => {
    const v = expand('{A28}3', seededRng(6));
    expect(masker.mask(`"signing_key": "${v}"`)).toBe(`"signing_key": "${maskToken('entropy')}"`);
    expect(new Masker({ entropy: false }).mask(`"signing_key": "${v}"`)).toContain(v);
  });
});

describe('properties', () => {
  const pos = positives(7);
  const neg = lookAlikes(8);
  const sample = fc.oneof(
    fc.constantFrom(...pos.map((p) => p.text)),
    fc.constantFrom(...neg.map((n) => n.text)),
  );
  const noise = fc.string({ maxLength: 40 });
  const text = fc.tuple(noise, sample, noise, sample, noise).map((parts) => parts.join(' '));

  it('is idempotent', () => {
    fc.assert(
      fc.property(text, (t) => {
        const once = masker.mask(t);
        expect(masker.mask(once)).toBe(once);
      }),
      { numRuns: 300, seed: 1 },
    );
  });

  it("doesn't reveal a secret's length: secrets of different lengths mask the same", () => {
    fc.assert(
      fc.property(fc.integer({ min: 24, max: 99 }), fc.integer({ min: 24, max: 99 }), (a, b) => {
        const x = expand(`sk_live_{A${String(a)}}`, seededRng(a));
        const y = expand(`sk_live_{A${String(b)}}`, seededRng(b));
        expect(masker.mask(`key=${x} done`)).toBe(masker.mask(`key=${y} done`));
      }),
      { numRuns: 100, seed: 2 },
    );
  });

  it('removes every positive secret, wherever it sits in other text', () => {
    fc.assert(
      fc.property(noise, fc.constantFrom(...pos), noise, (before, p, after) => {
        const out = masker.mask(`${before}\n${p.text}\n${after}`);
        expect(out.includes(p.secret)).toBe(false);
      }),
      { numRuns: 500, seed: 3 },
    );
  });

  it('never throws on arbitrary text', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 500, unit: 'binary' }), (t) => {
        expect(() => masker.mask(t)).not.toThrow();
      }),
      { numRuns: 300, seed: 4 },
    );
  });

  it('has a rule for every corpus family except the entropy pass', () => {
    const ids = new Set(BUILT_IN_RULES.map((r) => r.id));
    const families = new Set(pos.map((p) => p.family));
    for (const f of families) if (f !== 'entropy') expect(ids.has(f), f).toBe(true);
  });
});
