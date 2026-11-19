// The gate for rules sync: text outside the markers is never touched. Generated targets
// mix Unicode, LF, CRLF and mixed line endings, a byte order mark, fenced examples of the
// markers and files with no final newline.

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { findBlock } from './block.ts';
import { planTarget } from './classify.ts';
import { buildPull } from './pull.ts';
import { blockText, bodyHash, renderFor } from './render.ts';
import type { Render } from './render.ts';
import { parseSource } from './source.ts';
import {
  END,
  fenceCloses,
  fenceOpens,
  HASH_LINE,
  hashLine,
  lineEnding,
  START,
  toLf,
} from './text.ts';
import type { Fence } from './text.ts';

const RUNS = 300;
const render = (body: string): Render => ({ body, hash: bodyHash(body) });

// ---- generators ----------------------------------------------------------------------

/** Text that holds no line break, NUL, lone surrogate or marker word. */
const plain = fc
  .string({ unit: 'grapheme', maxLength: 24 })
  .filter((s) => !/[\r\n\0]/.test(s) && !s.includes('relaybook:'));

const eolOf = fc.constantFrom('\n', '\r\n');

/** A line of target text, before its ending. */
const line = fc.oneof(
  { weight: 6, arbitrary: plain },
  { weight: 1, arbitrary: fc.constant('') },
  { weight: 1, arbitrary: fc.constantFrom('```', '~~~', '````', '```js', '  ```') },
);

/** A fenced example of the markers: the lines are literal text, not a block. */
const fencedExample = fc
  .tuple(
    fc.constantFrom('```', '~~~~'),
    fc.subarray([START, hashLine('a'.repeat(64)), END], { minLength: 1 }),
  )
  .map(([fence, marks]) => [fence, ...marks, fence]);

/** Lines with their endings, ending in a line break (so a block can follow). */
function chunks(withExamples: boolean): fc.Arbitrary<string> {
  const group = fc.oneof(
    { weight: 5, arbitrary: line.map((l) => [l]) },
    ...(withExamples ? [{ weight: 1, arbitrary: fencedExample }] : []),
  );
  return fc
    .tuple(fc.array(group, { maxLength: 8 }), fc.array(eolOf, { minLength: 40, maxLength: 40 }))
    .map(([groups, eols]) => {
      let n = 0;
      return groups
        .flat()
        .map((l) => `${l}${eols[n++ % eols.length] ?? '\n'}`)
        .join('');
    });
}

/**
 * Whether text can sit beside a live block: its fences all close, and a marker line shows
 * up only inside a fence. Anything else is a file Relaybook refuses, which another test covers.
 */
function wellFormed(text: string): boolean {
  let open: Fence | null = null;
  for (const l of toLf(text).split('\n')) {
    if (open !== null) {
      if (fenceCloses(l, open)) open = null;
    } else {
      open = fenceOpens(l);
      if (open === null && (l === START || l === END || HASH_LINE.test(l))) return false;
    }
  }
  return open === null;
}

const body = fc
  .array(
    plain.filter((s) => !/^\s*(`|~)/.test(s)),
    { minLength: 1, maxLength: 6 },
  )
  .map((ls) => render(`${ls.join('\n')}\n`));

const countStarts = (t: string): number =>
  toLf(t)
    .split('\n')
    .filter((l) => l === START).length;

// ---- properties ----------------------------------------------------------------------

describe('preservation: text outside the markers never changes', () => {
  it('on replace, the bytes before the start marker and after the end marker are the original’s', () => {
    fc.assert(
      fc.property(
        fc.boolean(),
        chunks(true),
        chunks(true),
        fc.oneof(fc.constant(''), plain),
        eolOf,
        body,
        body,
        (bom, before, after, tailNoEol, eol, r1, r2) => {
          fc.pre(wellFormed(before) && wellFormed(after));
          const prefix = (bom ? '\uFEFF' : '') + before;
          const suffix = after + tailNoEol;
          const file = prefix + blockText(r1, eol) + suffix;
          const plan = planTarget(Buffer.from(file, 'utf8'), r2);
          const same = r1.hash === r2.hash;
          expect(plan.state).toBe(same ? 'in-sync' : 'stale');
          if (same) return;
          const out = plan.proposed?.toString('utf8') ?? '';
          expect(out.startsWith(prefix)).toBe(true);
          expect(out.endsWith(suffix)).toBe(true);
          // Bytes, not only characters.
          expect(
            plan.proposed?.subarray(0, Buffer.byteLength(prefix)).equals(Buffer.from(prefix)),
          ).toBe(true);
          // The block takes the file's own line ending, which is that of its first line.
          expect(out).toBe(prefix + blockText(r2, lineEnding(file)) + suffix);
        },
      ),
      { numRuns: RUNS },
    );
  });

  it('on append, the original is an exact prefix and exactly one block follows', () => {
    fc.assert(
      fc.property(
        fc.boolean(),
        chunks(false),
        fc.oneof(fc.constant(''), plain),
        body,
        (bom, text, tailNoEol, r) => {
          const original = (bom ? '\uFEFF' : '') + text + tailNoEol;
          const plan = planTarget(Buffer.from(original, 'utf8'), r);
          // An unclosed fence would swallow the block, so that file is refused instead.
          if (plan.state === 'malformed') {
            expect(plan.proposed).toBeNull();
            return;
          }
          expect(plan.state).toBe('append');
          const out = plan.proposed?.toString('utf8') ?? '';
          expect(out.startsWith(original)).toBe(true);
          expect(countStarts(out)).toBe(1);
          expect(findBlock(out).kind).toBe('block');
        },
      ),
      { numRuns: RUNS },
    );
  });
});

describe('idempotency', () => {
  it('a second sync changes nothing, also after the file becomes CRLF', () => {
    fc.assert(
      fc.property(fc.boolean(), chunks(false), body, (bom, text, r) => {
        const original = (bom ? '\uFEFF' : '') + text;
        const first = planTarget(Buffer.from(original, 'utf8'), r);
        if (first.proposed === null) return;
        const synced = first.proposed.toString('utf8');
        expect(planTarget(first.proposed, r).state).toBe('in-sync');
        const crlf = toLf(synced).replaceAll('\n', '\r\n');
        expect(planTarget(Buffer.from(crlf, 'utf8'), r).state).toBe('in-sync');
        const lf = toLf(synced);
        expect(planTarget(Buffer.from(lf, 'utf8'), r).state).toBe('in-sync');
      }),
      { numRuns: RUNS },
    );
  });
});

describe('no second block, whatever the file holds', () => {
  const eols14 = Array.from({ length: 14 }, () => '\n');
  const soup = fc.oneof(
    { weight: 5, arbitrary: plain },
    {
      weight: 4,
      arbitrary: fc.constantFrom(
        START,
        END,
        hashLine('b'.repeat(64)),
        `${START} `,
        ` ${END}`,
        '<!-- relaybook:end -->  ',
        '<!--relaybook:start-->',
        '<!-- RELAYBOOK:END -->',
        '```',
        '~~~',
        '````',
        '``` ',
        '<<<<<<< HEAD',
        '=======',
        '',
      ),
    },
  );

  it('either finds the one block, or refuses', () => {
    fc.assert(
      fc.property(
        fc.array(soup, { maxLength: 14 }),
        fc.array(eolOf, { minLength: 14, maxLength: 14 }),
        fc.boolean(),
        fc.boolean(),
        body,
        (ls, eols, bom, finalEol, r) => {
          const text =
            (bom ? '\uFEFF' : '') +
            ls
              .map((l, i) => l + (i === ls.length - 1 && !finalEol ? '' : (eols[i] ?? '\n')))
              .join('');
          const plan = planTarget(Buffer.from(text, 'utf8'), r);
          if (plan.proposed === null) return;
          const out = plan.proposed.toString('utf8');
          // Exactly one more start line than before when appending, the same when replacing.
          expect(countStarts(out)).toBe(countStarts(text) + (plan.state === 'append' ? 1 : 0));
          const read = findBlock(out);
          expect(read.kind).toBe('block');
          // The result reads back as in-sync.
          expect(planTarget(plan.proposed, r).state).toBe('in-sync');
          // Hash lines outside the one block are only those that were there before.
          const hashes = toLf(out)
            .split('\n')
            .filter((l) => HASH_LINE.test(l)).length;
          const before = toLf(text)
            .split('\n')
            .filter((l) => HASH_LINE.test(l)).length;
          expect(hashes).toBe(before + (plan.state === 'append' ? 1 : 0));
        },
      ),
      {
        numRuns: 2_000,
        // Counterexamples a review found, run every time: a start or a second hash line
        // inside a block that was taken for one block.
        examples: [
          [[START, hashLine('b'.repeat(64)), START, END], eols14, false, true, render('x\n')],
          [
            [START, hashLine('b'.repeat(64)), hashLine('b'.repeat(64)), END],
            eols14,
            false,
            true,
            render('x\n'),
          ],
        ],
      },
    );
  });

  it('never throws, and gives a plan, for arbitrary bytes', () => {
    fc.assert(
      fc.property(fc.uint8Array({ maxLength: 300 }), body, (b, r) => {
        const plan = planTarget(b, r);
        if (plan.proposed !== null)
          expect(findBlock(plan.proposed.toString('utf8')).kind).toBe('block');
      }),
      { numRuns: RUNS },
    );
  });
});

describe('a block that is found can be trusted', () => {
  const ONLY = /^<!-- relaybook:only [^ ]* -->$/;
  const marker = (l: string): boolean =>
    /^\s*<!--\s*relaybook:/i.test(l) && !ONLY.test(l) && l !== '<!-- relaybook:end-only -->';
  const hidden = (l: string): boolean => l === START || l === END || HASH_LINE.test(l) || marker(l);
  const H = hashLine('b'.repeat(64));

  const piece = fc.oneof(
    { weight: 4, arbitrary: plain },
    {
      weight: 6,
      arbitrary: fc.constantFrom(
        START,
        END,
        H,
        `${END} `,
        '<!-- RELAYBOOK:END -->',
        '<!--relaybook:start-->',
        '<!-- relaybook:note -->',
        '<!-- relaybook:only codex -->',
        '<!-- relaybook:end-only -->',
        '```',
        '~~~',
        '```md',
        '',
      ),
    },
  );
  // Mostly files that open with a well-formed start, so the interesting paths are reached.
  const file = fc
    .tuple(fc.boolean(), fc.array(piece, { maxLength: 12 }))
    .map(([opens, ls]) => (opens ? [START, H, ...ls] : ls).map((l) => `${l}\n`).join(''));

  /** What a reader may rely on once findBlock has returned a block. */
  function trusted(text: string): boolean {
    const found = findBlock(text);
    if (found.kind !== 'block') return true;
    const body = found.block.body.split('\n').slice(0, -1);
    if (body.some(marker)) return false;
    let f: Fence | null = null;
    for (const l of body) f = f === null ? fenceOpens(l) : fenceCloses(l, f) ? null : f;
    if (f !== null) return false;
    // After the block: a fence left open to the end of the file may not hold a marker line.
    const after = text.slice(found.block.endOffset).split(/\r?\n/);
    let open: Fence | null = null;
    let from = 0;
    for (const [i, l] of after.entries()) {
      if (open === null) {
        open = fenceOpens(l);
        if (open !== null) from = i + 1;
      } else if (fenceCloses(l, open)) open = null;
    }
    return open === null || !after.slice(from).some(hidden);
  }

  it('holds no marker line and no open fence, and no unclosed fence after it hides one', () => {
    fc.assert(
      fc.property(file, (text) => trusted(text)),
      {
        numRuns: 5_000,
        // The shapes a review found, run every time.
        examples: [
          [`${START}\n${H}\n${START}\n${END}\n`],
          [`${START}\n${H}\n${H}\n${END}\n`],
          [`${START}\n${H}\n${END} \nnotes\n\`\`\`md\n${END}\n\`\`\`\n`],
          [`${START}\n${H}\n${END}\n\`\`\`\n${START}\n`],
        ],
      },
    );
  });
});

describe('pull is the inverse of sync', () => {
  /** A normalised source: LF, one trailing newline, no tool sections. */
  const normalised = fc
    .tuple(
      fc.boolean(),
      fc.boolean(),
      fc.array(
        fc
          .array(
            fc.constantFrom(
              'A',
              'b',
              'C',
              '0',
              '9',
              ' ',
              '.',
              ',',
              ':',
              '(',
              '_',
              '#',
              '*',
              'é',
              '日',
              '本',
              '🙂',
              '-',
            ),
            { maxLength: 30 },
          )
          .map((cs) => cs.join(''))
          .filter((s) => s.trim() !== '' && !/^\s*-{3}\s*$/.test(s)),
        { minLength: 1, maxLength: 8 },
      ),
      fc.constantFrom('', '```\ncode\n```\n', '~~~~\n```\n~~~~\n'),
    )
    .map(([bom, front, lines, fenced]) => {
      const rules = `# Rules\n${lines.join('\n')}\n${fenced}`;
      return (bom ? '\uFEFF' : '') + (front ? '---\ntargets: [claude-code]\n---\n' : '') + rules;
    });

  it('pull(sync(S)) equals S', () => {
    fc.assert(
      fc.property(normalised, (s) => {
        const parsed = parseSource(Buffer.from(s, 'utf8'));
        if (!parsed.ok) return;
        const plan = planTarget(null, renderFor(parsed.source, 'claude-code'));
        const pulled = buildPull({
          source: Buffer.from(s, 'utf8'),
          target: plan.proposed ?? Buffer.alloc(0),
          id: 'claude-code',
          force: false,
        });
        expect(pulled.ok && pulled.content.toString('utf8')).toBe(s);
      }),
      { numRuns: RUNS },
    );
  });
});
