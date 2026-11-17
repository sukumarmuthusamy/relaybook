import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  cursorKey,
  HEAD_BYTES,
  loadCursors,
  mayHaveChanged,
  readNewLines,
  saveCursors,
  type Cursor,
  type Line,
} from './cursors.ts';

let dir: string;
let file: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'rb-cursor-'));
  file = path.join(dir, 'source.jsonl');
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('readNewLines', () => {
  it('reads complete lines with their byte offsets', () => {
    writeFileSync(file, 'one\ntwo\n');
    const r = readNewLines(file, undefined);
    expect(r.lines).toEqual([
      { offset: 0, text: 'one' },
      { offset: 4, text: 'two' },
    ]);
    expect(r.cursor.offset).toBe(8);
    expect(r.reset).toBe(false);
  });

  it('leaves a trailing partial line for later', () => {
    writeFileSync(file, 'one\ntw');
    const first = readNewLines(file, undefined);
    expect(first.lines.map((l) => l.text)).toEqual(['one']);
    expect(first.cursor.offset).toBe(4);
    appendFileSync(file, 'o\n');
    const second = readNewLines(file, first.cursor);
    expect(second.lines).toEqual([{ offset: 4, text: 'two' }]);
  });

  it('reads nothing from a file with no newline yet', () => {
    writeFileSync(file, '{"partial":');
    const r = readNewLines(file, undefined);
    expect(r.lines).toEqual([]);
    expect(r.cursor.offset).toBe(0);
  });

  it('strips CRLF line endings and keeps byte offsets', () => {
    writeFileSync(file, 'a\r\nbé\r\nc\n');
    expect(readNewLines(file, undefined).lines).toEqual([
      { offset: 0, text: 'a' },
      { offset: 3, text: 'bé' },
      { offset: 8, text: 'c' },
    ]);
  });

  it('keeps empty lines, which the parser skips and counts', () => {
    writeFileSync(file, 'a\n\nb\n');
    expect(readNewLines(file, undefined).lines.map((l) => l.text)).toEqual(['a', '', 'b']);
  });

  it('starts again after a truncation', () => {
    writeFileSync(file, 'one\ntwo\nthree\n');
    const first = readNewLines(file, undefined);
    writeFileSync(file, 'one\n');
    const second = readNewLines(file, first.cursor);
    expect(second.reset).toBe(true);
    expect(second.lines).toEqual([{ offset: 0, text: 'one' }]);
  });

  it('starts again when the file was replaced by one at least as long', () => {
    writeFileSync(file, 'one\ntwo\n');
    const first = readNewLines(file, undefined);
    writeFileSync(file, 'ONE\ntwo\nmore\n');
    const second = readNewLines(file, first.cursor);
    expect(second.reset).toBe(true);
    expect(second.lines.map((l) => l.text)).toEqual(['ONE', 'two', 'more']);
  });

  it('hashes at most the first 4 KB', () => {
    const line = `${'x'.repeat(999)}\n`;
    writeFileSync(file, line.repeat(10));
    const r = readNewLines(file, undefined);
    expect(r.cursor.headLen).toBe(HEAD_BYTES);
    appendFileSync(file, line);
    const next = readNewLines(file, r.cursor);
    expect(next.reset).toBe(false);
    expect(next.lines).toHaveLength(1);
  });

  it('notices a changed size or mtime', () => {
    writeFileSync(file, 'a\n');
    const { cursor } = readNewLines(file, undefined);
    expect(mayHaveChanged(undefined, 2, 0)).toBe(true);
    expect(mayHaveChanged(cursor, cursor.size, cursor.mtimeMs)).toBe(false);
    expect(mayHaveChanged(cursor, cursor.size + 1, cursor.mtimeMs)).toBe(true);
    expect(mayHaveChanged(cursor, cursor.size, cursor.mtimeMs + 1)).toBe(true);
  });
});

describe('incremental reads', () => {
  type Op =
    { kind: 'append'; text: string } | { kind: 'read' } | { kind: 'truncate'; keep: number };
  const text = fc.stringMatching(/^[a-zé\n\r]{0,40}$/);
  const op: fc.Arbitrary<Op> = fc.oneof(
    { weight: 5, arbitrary: text.map((t) => ({ kind: 'append' as const, text: t })) },
    { weight: 3, arbitrary: fc.constant({ kind: 'read' as const }) },
    { weight: 1, arbitrary: fc.nat(60).map((keep) => ({ kind: 'truncate' as const, keep })) },
  );

  /** What a fresh read of the whole file would return. */
  function wholeRead(): Line[] {
    return readNewLines(file, undefined).lines;
  }

  it('match a fresh read of the whole file after appends and truncations', () => {
    fc.assert(
      fc.property(fc.array(op, { maxLength: 30 }), (ops) => {
        writeFileSync(file, '');
        let cursor: Cursor | undefined;
        let seen = new Map<number, string>();
        const read = (): void => {
          const r = readNewLines(file, cursor);
          if (r.reset) seen = new Map();
          for (const l of r.lines) seen.set(l.offset, l.text);
          cursor = r.cursor;
        };
        for (const o of ops) {
          if (o.kind === 'append') appendFileSync(file, o.text);
          else if (o.kind === 'read') read();
          else {
            const buf = readFileSync(file);
            writeFileSync(file, buf.subarray(0, Math.min(o.keep, buf.length)));
            // A truncation that keeps everything read so far can't be detected and
            // doesn't need to be; anything shorter must be.
          }
        }
        read();
        const expected = wholeRead();
        expect([...seen.entries()].map(([offset, t]) => ({ offset, text: t }))).toEqual(expected);
      }),
      { numRuns: 200, seed: 20261116 },
    );
  });
});

describe('cursor file', () => {
  it('round-trips and drops entries that do not check out', () => {
    const store = path.join(dir, 'cursors.json');
    writeFileSync(file, 'a\n');
    const { cursor } = readNewLines(file, undefined);
    const key = cursorKey(file);
    saveCursors(store, { [key]: cursor });
    expect(loadCursors(store)).toEqual({ [key]: cursor });
    const other = cursorKey(path.join(dir, 'other.jsonl'));
    writeFileSync(store, JSON.stringify({ [other]: cursor, [key]: { offset: -1 } }));
    expect(Object.keys(loadCursors(store))).toEqual([other]);
  });

  it('stores hashed keys, never paths', () => {
    const store = path.join(dir, 'cursors.json');
    writeFileSync(file, 'a\n');
    const { cursor } = readNewLines(file, undefined);
    expect(cursorKey(file)).toMatch(/^[0-9a-f]{64}$/);
    // Another spelling of the same path gives the same key.
    expect(cursorKey(path.join(dir, 'sub', '..', path.basename(file)))).toBe(cursorKey(file));
    // A path used as a key is dropped rather than written.
    saveCursors(store, { [file]: cursor, [cursorKey(file)]: cursor });
    const text = readFileSync(store, 'utf8');
    expect(text).not.toContain(path.basename(dir));
    expect(Object.keys(loadCursors(store))).toEqual([cursorKey(file)]);
  });

  it('starts empty when the file is missing or broken', () => {
    expect(loadCursors(path.join(dir, 'none.json'))).toEqual({});
    const store = path.join(dir, 'cursors.json');
    writeFileSync(store, '{broken');
    expect(loadCursors(store)).toEqual({});
  });
});
