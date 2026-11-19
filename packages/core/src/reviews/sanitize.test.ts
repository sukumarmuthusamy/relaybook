import { describe, expect, it } from 'vitest';
import { Masker } from '../mask/masker.ts';
import { cleanText, clip, sanitizeLine, sanitizeText } from './sanitize.ts';

const ESC = String.fromCharCode(0x1b);
const BEL = String.fromCharCode(0x07);
const SECRET = ['AKIA', 'IOSFODNN7', 'EXAMPLE'].join('');

describe('sanitizeText', () => {
  it('removes ANSI sequences: colours, cursor moves, titles and links', () => {
    expect(sanitizeText(`${ESC}[31mred${ESC}[0m`)).toBe('red');
    expect(sanitizeText(`a${ESC}[2K${ESC}[1Ab`)).toBe('ab');
    expect(sanitizeText(`${ESC}]0;fake title${BEL}text`)).toBe('text');
    expect(sanitizeText(`${ESC}]8;;http://x${ESC}\\link${ESC}]8;;${ESC}\\`)).toBe('link');
    expect(sanitizeText(`x${ESC}`)).toBe('x');
    expect(sanitizeText(`${ESC}cx`)).toBe('x');
  });

  it('removes C0 and C1 controls but keeps line feeds and tabs', () => {
    const c1 = String.fromCharCode(0x85, 0x9b, 0x9f);
    const c0 = String.fromCharCode(0, 1, 8, 11, 12, 14, 31, 127);
    expect(sanitizeText(`a${c0}b${c1}c\n\td`)).toBe('abc\n\td');
  });

  it('turns carriage returns and Unicode line separators into line feeds', () => {
    const ls = String.fromCharCode(0x2028, 0x2029);
    expect(sanitizeText(`a\r\nb\rc${ls}d`)).toBe('a\nb\nc\n\nd');
  });

  it('removes every bidirectional control', () => {
    const bidi = [
      0x61c, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069,
    ];
    const text = `before${String.fromCodePoint(...bidi)}after`;
    expect(sanitizeText(text)).toBe('beforeafter');
  });

  it('leaves ordinary text, including other scripts and emoji, alone', () => {
    const text = 'naïve 日本語 emoji 🙂 and "quotes" <tags> [brackets]';
    expect(sanitizeText(text)).toBe(text);
  });
});

describe('sanitizeText, invisible characters and broken surrogates', () => {
  const zw = String.fromCharCode(0x200b, 0x2060, 0xfeff);

  it('removes zero-width characters, so a secret split by one is masked', () => {
    expect(sanitizeText(`a${zw}b`)).toBe('ab');
    const split = `${SECRET.slice(0, 6)}${zw}${SECRET.slice(6)}`;
    const out = cleanText(new Masker(), `key ${split}`, { max: 200, line: true });
    expect(out).not.toContain(SECRET);
    expect(out).toContain('[masked:');
  });

  it('replaces a surrogate half that has no partner, and keeps a pair', () => {
    const lone = String.fromCharCode(0xd800);
    const low = String.fromCharCode(0xdc00);
    const replacement = String.fromCodePoint(0xfffd);
    expect(sanitizeText(`a${lone}b`)).toBe(`a${replacement}b`);
    expect(sanitizeText(`a${low}b`)).toBe(`a${replacement}b`);
    expect(sanitizeText(`a${lone}${lone}b`)).toBe(`a${replacement}${replacement}b`);
    expect(sanitizeText('ok 🙂 ok')).toBe('ok 🙂 ok');
    // What comes out can be written and read back unchanged.
    const out = sanitizeText(`x${lone}y${low}z`);
    expect(Buffer.from(out, 'utf8').toString('utf8')).toBe(out);
  });
});

describe('sanitizeLine', () => {
  it('makes one line of anything', () => {
    expect(sanitizeLine('a\n\n  b\t\tc\r\nd ')).toBe('a b c d');
  });
});

describe('clip', () => {
  it('cuts with an ellipsis and never inside a surrogate pair', () => {
    expect(clip('abcdef', 6)).toBe('abcdef');
    expect(clip('abcdef', 4)).toBe('abc…');
    const out = clip('ab🙂cd', 4);
    expect(out).toBe('ab…');
    expect(out.includes(String.fromCodePoint(0xfffd))).toBe(false);
  });
});

describe('clip and mask tokens', () => {
  it('never cuts a mask token in half', () => {
    const text = `${'a'.repeat(110)} [masked:aws-access-key] and more`;
    for (let max = 100; max <= 150; max++) {
      const out = clip(text, max);
      const cut = out.endsWith('…') ? out.slice(0, -1) : out;
      // Every token that starts in the output also ends in it.
      expect(cut.split('[masked:').length - 1, String(max)).toBe(cut.split(']').length - 1);
      expect(out.length, String(max)).toBeLessThanOrEqual(max);
    }
    expect(clip(text, 120)).toBe(`${'a'.repeat(110)} …`);
  });
});

describe('cleanText', () => {
  const masker = new Masker();

  it('masks a secret that a control character split in two', () => {
    const split = `${SECRET.slice(0, 8)}${ESC}[0m${String.fromCharCode(0x202e)}${SECRET.slice(8)}`;
    const out = cleanText(masker, `key ${split}`, { max: 200, line: true });
    expect(out).not.toContain(SECRET);
    expect(out).toContain('[masked:');
  });

  it('keeps line breaks in text, and not in a line', () => {
    expect(cleanText(masker, 'a\nb', { max: 50, line: false })).toBe('a\nb');
    expect(cleanText(masker, 'a\nb', { max: 50, line: true })).toBe('a b');
  });

  it('cuts to the limit after masking', () => {
    expect(cleanText(masker, 'x'.repeat(100), { max: 10, line: true })).toHaveLength(10);
  });
});
