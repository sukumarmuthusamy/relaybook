import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { zstdCompressSync } from 'node:zlib';
import path from 'node:path';
import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  cursorKey,
  HEAD_BYTES,
  loadCursors,
  mayHaveChanged,
  readNewLines,
  readNewLinesZstd,
  readRecentLines,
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

describe('readNewLinesZstd', () => {
  const text = 'one\r\ntwo\nthree\npart';
  const zst = (): string => path.join(dir, 'source.jsonl.zst');

  it('reads the decompressed lines with the offsets the plain file has', () => {
    writeFileSync(file, text);
    writeFileSync(zst(), zstdCompressSync(Buffer.from(text)));
    const plain = readNewLines(file, undefined);
    const packed = readNewLinesZstd(zst(), undefined);
    expect(packed.lines).toEqual(plain.lines);
    expect(packed.cursor.offset).toBe(plain.cursor.offset);
    expect(packed.cursor.headHash).toBe(plain.cursor.headHash);
  });

  it("goes on from a plain file's cursor when the bytes start the same", () => {
    writeFileSync(file, 'one\ntwo\n');
    const plain = readNewLines(file, undefined);
    writeFileSync(zst(), zstdCompressSync(Buffer.from('one\ntwo\nthree\n')));
    const r = readNewLinesZstd(zst(), plain.cursor);
    expect(r.reset).toBe(false);
    expect(r.lines.map((l) => l.text)).toEqual(['three']);
    writeFileSync(zst(), zstdCompressSync(Buffer.from('ONE\ntwo\nthree\n')));
    expect(readNewLinesZstd(zst(), plain.cursor).reset).toBe(true);
  });

  it('refuses to decompress past the cap, and a file that is not zstd', () => {
    writeFileSync(zst(), zstdCompressSync(Buffer.alloc(100_000, 0x61)));
    expect(() => readNewLinesZstd(zst(), undefined, 1_000)).toThrow();
    expect(readNewLinesZstd(zst(), undefined, 200_000).lines).toEqual([]);
    writeFileSync(zst(), 'not zstd\n');
    expect(() => readNewLinesZstd(zst(), undefined)).toThrow();
  });

  it('reads a cut file like one still being written: complete lines only', () => {
    // Node returns what a cut frame decompresses to instead of throwing.
    const whole = zstdCompressSync(Buffer.from(text));
    writeFileSync(zst(), whole);
    const all = readNewLinesZstd(zst(), undefined).lines.map((l) => l.text);
    for (let cut = 1; cut < whole.length; cut++) {
      writeFileSync(zst(), whole.subarray(0, cut));
      let got: string[];
      try {
        got = readNewLinesZstd(zst(), undefined).lines.map((l) => l.text);
      } catch {
        continue; // too short to be a frame at all
      }
      expect(all.slice(0, got.length)).toEqual(got);
    }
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

describe('readRecentLines', () => {
  const texts = (lines: Line[]): string[] => lines.map((l) => l.text);

  it('reads what is new since the cursor, without moving it', () => {
    writeFileSync(file, 'a\nb\n');
    const first = readNewLines(file, undefined);
    appendFileSync(file, 'c\nd\npartial');
    const r = readRecentLines(file, first.cursor, 1_000);
    expect(r.partial).toBe(false);
    expect(texts(r.lines)).toEqual(['c', 'd']);
    expect(r.lines[0]?.offset).toBe(4);
    // Nothing was saved: the same cursor gives the same lines again.
    expect(texts(readRecentLines(file, first.cursor, 1_000).lines)).toEqual(['c', 'd']);
  });

  it('reads the whole file when there is no cursor, or the file was replaced', () => {
    writeFileSync(file, 'one\ntwo\n');
    const first = readNewLines(file, undefined);
    expect(texts(readRecentLines(file, undefined, 1_000).lines)).toEqual(['one', 'two']);
    writeFileSync(file, 'xxx\nyyy\nzzz\n');
    expect(texts(readRecentLines(file, first.cursor, 1_000).lines)).toEqual(['xxx', 'yyy', 'zzz']);
  });

  it('takes only the newest lines over the cap, from a line start, and says so', () => {
    const lines = Array.from({ length: 50 }, (_, i) => `line-${String(i).padStart(3, '0')}`);
    writeFileSync(file, `${lines.join('\n')}\n`);
    const r = readRecentLines(file, undefined, 40);
    expect(r.partial).toBe(true);
    expect(texts(r.lines).every((t) => /^line-\d{3}$/.test(t))).toBe(true);
    expect(texts(r.lines).at(-1)).toBe('line-049');
    expect(r.lines.length).toBeGreaterThan(0);
    expect(r.lines.length).toBeLessThanOrEqual(5);
    const offsets = r.lines.map((l) => l.offset);
    expect(readFileSync(file).subarray(offsets[0]).toString().startsWith('line-')).toBe(true);
    // A cap smaller than one line gives nothing, and still says partial.
    expect(readRecentLines(file, undefined, 3)).toEqual({ lines: [], partial: true });
  });
});
