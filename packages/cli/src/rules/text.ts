// Text helpers shared by the rules modules: marker lines, line splitting and fences.
// Nothing here touches a file.

import { createHash } from 'node:crypto';

export const START = '<!-- relaybook:start (managed, edit .relaybook/rules.md instead) -->';
export const END = '<!-- relaybook:end -->';
export const END_ONLY = '<!-- relaybook:end-only -->';
export const HASH_LINE = /^<!-- relaybook:hash sha256:([0-9a-f]{64}) -->$/;
export const ONLY_LINE = /^<!-- relaybook:only ([^ ]*) -->$/;
/** A line that claims to be a Relaybook marker, however it is spelt. */
export const MARKER_LIKE = /^\s*<!--\s*relaybook:/i;

export const hashLine = (hash: string): string => `<!-- relaybook:hash sha256:${hash} -->`;

export const sha256 = (data: string | Uint8Array): string =>
  createHash('sha256').update(data).digest('hex');

export type Eol = '\n' | '\r\n';

export interface Line {
  /** Offset of the first character. */
  start: number;
  /** Offset just after the line ending. */
  end: number;
  /** The line without its ending (a trailing CR of CRLF is gone too). */
  text: string;
  eol: '' | Eol;
}

/** Splits on LF. A last line without an ending is kept; a final LF adds no empty line. */
export function splitLines(text: string): Line[] {
  const lines: Line[] = [];
  let at = 0;
  while (at < text.length) {
    const nl = text.indexOf('\n', at);
    if (nl === -1) {
      lines.push({ start: at, end: text.length, text: text.slice(at), eol: '' });
      break;
    }
    const crlf = nl > at && text[nl - 1] === '\r';
    lines.push({
      start: at,
      end: nl + 1,
      text: text.slice(at, crlf ? nl - 1 : nl),
      eol: crlf ? '\r\n' : '\n',
    });
    at = nl + 1;
  }
  return lines;
}

/** CRLF to LF. Two files are equal for Relaybook when they are equal after this. */
export const toLf = (text: string): string => text.replaceAll('\r\n', '\n');

/** The file's own line ending: that of its first line, LF when it has none. */
export function lineEnding(text: string): Eol {
  const nl = text.indexOf('\n');
  return nl > 0 && text[nl - 1] === '\r' ? '\r\n' : '\n';
}

/** Valid UTF-8 as text with a byte order mark kept, or null. */
export function decodeUtf8(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}

/** Where the first invalid UTF-8 byte is: a 1-based line and a 1-based byte column. */
export function firstInvalidUtf8(bytes: Uint8Array): { line: number; column: number } | null {
  let i = 0;
  let line = 1;
  let lineStart = 0;
  const cont = (at: number, lo = 0x80, hi = 0xbf): boolean => {
    const b = bytes[at];
    return b !== undefined && b >= lo && b <= hi;
  };
  while (i < bytes.length) {
    const b = bytes[i] ?? 0;
    let need: number;
    let lo = 0x80;
    let hi = 0xbf;
    if (b < 0x80) {
      if (b === 0x0a) {
        line++;
        lineStart = i + 1;
      }
      i++;
      continue;
    } else if (b >= 0xc2 && b <= 0xdf) need = 1;
    else if (b >= 0xe0 && b <= 0xef) {
      need = 2;
      if (b === 0xe0) lo = 0xa0;
      if (b === 0xed) hi = 0x9f;
    } else if (b >= 0xf0 && b <= 0xf4) {
      need = 3;
      if (b === 0xf0) lo = 0x90;
      if (b === 0xf4) hi = 0x8f;
    } else return { line, column: i - lineStart + 1 };
    for (let k = 1; k <= need; k++)
      if (!cont(i + k, k === 1 ? lo : 0x80, k === 1 ? hi : 0xbf))
        return { line, column: i + k - lineStart + 1 };
    i += need + 1;
  }
  return null;
}

// ---- code fences (CommonMark) ---------------------------------------------------------

export interface Fence {
  char: '`' | '~';
  len: number;
}

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;

/** The fence a line opens, or null. */
export function fenceOpens(text: string): Fence | null {
  const m = FENCE_OPEN.exec(text);
  const run = m?.[1];
  if (run === undefined) return null;
  const char = run.startsWith('`') ? '`' : '~';
  // An info string after a backtick fence can't hold a backtick (it would be inline code).
  if (char === '`' && (m?.[2] ?? '').includes('`')) return null;
  return { char, len: run.length };
}

/** Whether a line closes the fence: the same character, at least as long, nothing after. */
export function fenceCloses(text: string, fence: Fence): boolean {
  const run = FENCE_CLOSE.exec(text)?.[1];
  return run !== undefined && run.startsWith(fence.char) && run.length >= fence.len;
}

/** Git conflict lines, which would make a managed block unreadable. */
export const isConflictLine = (t: string): boolean =>
  t.startsWith('<<<<<<< ') || t === '=======' || t.startsWith('>>>>>>> ');
