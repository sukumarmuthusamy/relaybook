// Builds secret-shaped test strings at run time, so the repository holds no literal
// secret: not in the rule file, the corpus, or the tests.
//
// A template is plain text with placeholders:
//   {A36}     36 characters from class A
//   {A20-40}  20 to 40 characters from class A
//   {PRIVATE} the word PRIVATE (so a key header isn't a literal in the source)
//
// Classes: U upper case and digits, L lower case and digits, A letters and digits,
// H lower-case hex, D digits, B base64url, S base64, X upper-case letters, Y letters,
// W lower-case letters.

export type Rng = () => number;

/** mulberry32: small, fast, and the same sequence for the same seed on every platform. */
export function seededRng(seed: number): Rng {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const UPPER = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const LOWER = 'abcdefghijklmnopqrstuvwxyz';
const DIGITS = '0123456789';

export const CLASSES: Readonly<Record<string, string>> = {
  U: UPPER + DIGITS,
  L: LOWER + DIGITS,
  A: UPPER + LOWER + DIGITS,
  H: '0123456789abcdef',
  D: DIGITS,
  B: `${UPPER}${LOWER}${DIGITS}_-`,
  S: `${UPPER}${LOWER}${DIGITS}+/`,
  X: UPPER,
  Y: UPPER + LOWER,
  W: LOWER,
};

export function pick(rng: Rng, chars: string, n: number): string {
  let out = '';
  for (let i = 0; i < n; i++) out += chars.charAt(Math.floor(rng() * chars.length));
  return out;
}

export function int(rng: Rng, min: number, max: number): number {
  return min + Math.floor(rng() * (max - min + 1));
}

export function choose<T>(rng: Rng, items: readonly T[]): T {
  const item = items[Math.floor(rng() * items.length)];
  if (item === undefined) throw new Error('choose: empty list');
  return item;
}

const PLACEHOLDER = /\{([ULAHDBSXYW])(\d{1,4})(?:-(\d{1,4}))?\}|\{PRIVATE\}/g;

export function expand(template: string, rng: Rng): string {
  return template.replace(
    PLACEHOLDER,
    (whole, cls: string | undefined, min: string | undefined, max: string | undefined) => {
      if (whole === '{PRIVATE}') return 'PRIVATE';
      const chars = CLASSES[cls ?? ''];
      if (chars === undefined || min === undefined)
        throw new Error(`expand: bad placeholder ${whole}`);
      const n = max === undefined ? Number(min) : int(rng, Number(min), Number(max));
      return pick(rng, chars, n);
    },
  );
}
