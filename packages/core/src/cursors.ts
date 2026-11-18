// How far each source file has been read.
//
// A cursor holds the byte offset after the last complete line, the file's size and
// mtime at that point, and a hash of its first bytes (up to 4 KB). A file that got
// smaller, or whose first bytes changed, was truncated or replaced, and is read again
// from the start. Reading never goes past the last newline, because tools append to
// their transcripts while a session runs.

import { createHash } from 'node:crypto';
import { closeSync, fstatSync, openSync, readFileSync, readSync } from 'node:fs';
import { zstdDecompressSync } from 'node:zlib';
import { retryBusy, writeFileAtomic } from './fsutil.ts';
import { canonicalPath, pathKey } from './paths.ts';

export const HEAD_BYTES = 4096;

export interface Cursor {
  /** Byte offset just after the last complete line read. */
  offset: number;
  size: number;
  mtimeMs: number;
  /** sha256 of the first `headLen` bytes. */
  headHash: string;
  headLen: number;
}

export type CursorMap = Record<string, Cursor>;

export interface Line {
  /** Byte offset of the line's first byte. */
  offset: number;
  /** The line without its `\n` or `\r\n`. */
  text: string;
}

export interface ReadResult {
  lines: Line[];
  cursor: Cursor;
  /** True when the file was truncated or replaced and was read from the start. */
  reset: boolean;
}

const hash = (buf: Uint8Array): string => createHash('sha256').update(buf).digest('hex');

function readRange(fd: number, start: number, length: number): Buffer {
  const buf = Buffer.alloc(length);
  let got = 0;
  while (got < length) {
    const n = readSync(fd, buf, got, length - got, start + got);
    if (n === 0) break;
    got += n;
  }
  return got === length ? buf : buf.subarray(0, got);
}

/**
 * Reads the complete lines added since `prev`. Opens the file read-only, so a tool
 * writing to it isn't disturbed. A trailing line without a newline is left for later.
 */
export function readNewLines(file: string, prev: Cursor | undefined): ReadResult {
  const fd = retryBusy(() => openSync(file, 'r'));
  try {
    const stat = fstatSync(fd);
    const size = stat.size;
    let start = 0;
    let reset = false;
    if (prev !== undefined) {
      const head = readRange(fd, 0, Math.min(prev.headLen, size));
      if (size < prev.offset || head.length < prev.headLen || hash(head) !== prev.headHash) {
        reset = true;
      } else {
        start = prev.offset;
      }
    }

    const { lines, offset } = completeLines(readRange(fd, start, size - start), start);
    const headLen = Math.min(
      HEAD_BYTES,
      Math.max(offset, prev !== undefined && !reset ? prev.headLen : 0),
    );
    const cursor: Cursor = {
      offset,
      size,
      mtimeMs: stat.mtimeMs,
      headHash: hash(readRange(fd, 0, headLen)),
      headLen,
    };
    return { lines, cursor, reset };
  } finally {
    closeSync(fd);
  }
}

export interface RecentLines {
  lines: Line[];
  /** True when more than `maxBytes` were new, so only the newest of them were read. */
  partial: boolean;
}

/**
 * The complete lines added since `prev`, for a look at a file without moving its cursor.
 * When more than `maxBytes` are new, only the newest are read: the read starts at the
 * first line that begins inside the last `maxBytes`. A file that was truncated or replaced
 * is read from the start, under the same cap.
 */
export function readRecentLines(
  file: string,
  prev: Cursor | undefined,
  maxBytes: number,
): RecentLines {
  const fd = retryBusy(() => openSync(file, 'r'));
  try {
    const size = fstatSync(fd).size;
    let start = 0;
    if (prev !== undefined) {
      const head = readRange(fd, 0, Math.min(prev.headLen, size));
      if (size >= prev.offset && head.length === prev.headLen && hash(head) === prev.headHash)
        start = prev.offset;
    }
    if (size - start <= maxBytes) {
      return {
        lines: completeLines(readRange(fd, start, size - start), start).lines,
        partial: false,
      };
    }
    // Start one byte early, so a line that begins exactly at the cut is kept whole.
    const from = size - maxBytes - 1;
    const chunk = readRange(fd, from, size - from);
    const first = chunk.indexOf(0x0a);
    if (first === -1) return { lines: [], partial: true };
    return {
      lines: completeLines(chunk.subarray(first + 1), from + first + 1).lines,
      partial: true,
    };
  } finally {
    closeSync(fd);
  }
}

/** The complete lines of `chunk`, which starts at byte `start` of its file. */
function completeLines(chunk: Buffer, start: number): { lines: Line[]; offset: number } {
  const lastNewline = chunk.lastIndexOf(0x0a);
  const complete = lastNewline < 0 ? chunk.subarray(0, 0) : chunk.subarray(0, lastNewline + 1);
  const lines: Line[] = [];
  let pos = 0;
  while (pos < complete.length) {
    const nl = complete.indexOf(0x0a, pos);
    let end = nl;
    if (end > pos && complete[end - 1] === 0x0d) end--;
    lines.push({ offset: start + pos, text: complete.toString('utf8', pos, end) });
    pos = nl + 1;
  }
  return { lines, offset: start + complete.length };
}

/** The largest decompressed size read from one zstd file: a cap against decompression bombs. */
export const MAX_ZSTD_BYTES = 64 * 1024 * 1024;

/**
 * readNewLines for a zstd-compressed file. The whole file is decompressed (with a cap,
 * so a small file can't expand without bound), and offsets, the head hash and the
 * cursor's offset are positions in the decompressed bytes, as if the file were plain.
 * The cursor's size and mtime are the compressed file's, so mayHaveChanged() works on
 * it as on a plain file. Throws when the file isn't zstd or decompresses past the cap.
 */
export function readNewLinesZstd(
  file: string,
  prev: Cursor | undefined,
  maxBytes: number = MAX_ZSTD_BYTES,
): ReadResult {
  const fd = retryBusy(() => openSync(file, 'r'));
  let raw: Buffer;
  let stat;
  try {
    stat = fstatSync(fd);
    raw = readRange(fd, 0, stat.size);
  } finally {
    closeSync(fd);
  }
  const data = zstdDecompressSync(raw, { maxOutputLength: maxBytes });
  let start = 0;
  let reset = false;
  if (prev !== undefined) {
    const head = data.subarray(0, Math.min(prev.headLen, data.length));
    if (data.length < prev.offset || head.length < prev.headLen || hash(head) !== prev.headHash) {
      reset = true;
    } else {
      start = prev.offset;
    }
  }
  const { lines, offset } = completeLines(data.subarray(start), start);
  const headLen = Math.min(
    HEAD_BYTES,
    Math.max(offset, prev !== undefined && !reset ? prev.headLen : 0),
  );
  const cursor: Cursor = {
    offset,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    headHash: hash(data.subarray(0, headLen)),
    headLen,
  };
  return { lines, cursor, reset };
}

/** True when the file may have new bytes: its size or mtime moved, or it shrank. */
export function mayHaveChanged(cursor: Cursor | undefined, size: number, mtimeMs: number): boolean {
  return size !== cursor?.size || mtimeMs !== cursor.mtimeMs;
}

const isCursor = (v: unknown): v is Cursor => {
  if (typeof v !== 'object' || v === null) return false;
  const c = v as Record<string, unknown>;
  const n = (x: unknown): boolean => typeof x === 'number' && Number.isFinite(x) && x >= 0;
  return (
    n(c['offset']) &&
    n(c['size']) &&
    n(c['mtimeMs']) &&
    n(c['headLen']) &&
    typeof c['headHash'] === 'string' &&
    /^[0-9a-f]{64}$/.test(c['headHash'])
  );
};

/**
 * Loads cursors.json. A missing file means nothing was read yet. A broken file, or an
 * entry that doesn't check out, is dropped, so those files are read again from the start; event ids are
 * stable, so that only costs time.
 */
export function loadCursors(file: string): CursorMap {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    // Missing or unreadable: everything is read again from the start.
    return {};
  }
  const out: CursorMap = {};
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return out;
  for (const [key, c] of Object.entries(value)) if (KEY.test(key) && isCursor(c)) out[key] = c;
  return out;
}

/**
 * The key a source file's cursor is stored under: a hash of its path key, so
 * cursors.json holds no paths. Folder names can hold names, and sometimes worse.
 */
export function cursorKey(file: string): string {
  return createHash('sha256')
    .update(pathKey(canonicalPath(file)))
    .digest('hex');
}

const KEY = /^[0-9a-f]{64}$/;

/** Saves the cursors. Only cursorKey() keys are written; any other key is dropped. */
export function saveCursors(file: string, cursors: CursorMap): void {
  const out: CursorMap = {};
  for (const [key, c] of Object.entries(cursors)) if (KEY.test(key)) out[key] = c;
  writeFileAtomic(file, `${JSON.stringify(out)}\n`);
}
