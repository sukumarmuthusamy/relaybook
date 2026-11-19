// Finding the managed block in a tool's rules file, and putting a block in or taking the
// old one out. It fails closed: a file Relaybook can't read with certainty is refused,
// never guessed at, so a second block can't appear and nothing outside the markers moves.

import { blockText } from './render.ts';
import type { Render } from './render.ts';
import {
  decodeUtf8,
  END,
  fenceCloses,
  fenceOpens,
  HASH_LINE,
  isConflictLine,
  lineEnding,
  MARKER_LIKE,
  splitLines,
  START,
  toLf,
} from './text.ts';
import type { Eol, Fence } from './text.ts';

export const MAX_TARGET_BYTES = 1024 * 1024;

export interface Block {
  /** Offset of the start marker (after a byte order mark, if the file has one). */
  startOffset: number;
  /** Offset just after the end marker line and its line ending. */
  endOffset: number;
  startLine: number;
  /** The hash the file records, lower-case hex. */
  hash: string;
  /** The text between the hash line and the end marker, with LF line endings. */
  body: string;
  /** The line ending after the end marker: empty at the end of a file without a newline. */
  endEol: '' | Eol;
}

export type Found =
  | { kind: 'none' }
  | { kind: 'block'; block: Block }
  | { kind: 'refused'; reason: string; line: number | null };

const refuse = (reason: string, line: number | null): Found => ({ kind: 'refused', reason, line });

/** Finds the one managed block in text. See the rules for what is refused. */
export function findBlock(text: string): Found {
  const bom = text.startsWith('\uFEFF') ? 1 : 0;
  const lines = splitLines(text);
  const at = (i: number): string => {
    const l = lines[i];
    return l === undefined ? '' : i === 0 ? l.text.slice(bom) : l.text;
  };
  let fence: Fence | null = null;
  let block: Block | null = null;
  for (let i = 0; i < lines.length; i++) {
    const t = at(i);
    if (fence !== null) {
      if (fenceCloses(t, fence)) fence = null;
      continue;
    }
    if (t === START) {
      if (block !== null) return refuse('The file has two managed blocks.', i + 1);
      let end = -1;
      for (let k = i + 1; k < lines.length; k++)
        if (at(k) === END) {
          end = k;
          break;
        }
      if (end === -1) return refuse('A managed block starts here but never ends.', i + 1);
      const hash = end > i + 1 ? HASH_LINE.exec(at(i + 1))?.[1] : undefined;
      if (hash === undefined)
        return refuse('The line after the start marker is not a valid hash line.', i + 2);
      for (let k = i + 1; k < end; k++)
        if (isConflictLine(at(k)))
          return refuse('The managed block has a git conflict marker in it.', k + 1);
      const first = lines[i];
      const last = lines[end];
      if (first === undefined || last === undefined)
        return refuse('The block is unreadable.', i + 1);
      let body = '';
      for (let k = i + 2; k < end; k++) body += `${at(k)}\n`;
      block = {
        startOffset: first.start + (i === 0 ? bom : 0),
        endOffset: last.end,
        startLine: i + 1,
        hash,
        body,
        endEol: last.eol,
      };
      i = end;
      continue;
    }
    if (t === END) return refuse('This end marker has no start marker before it.', i + 1);
    const opened = fenceOpens(t);
    if (opened !== null) {
      fence = opened;
      continue;
    }
    if (MARKER_LIKE.test(t))
      return refuse('This line looks like a Relaybook marker but is not spelt exactly.', i + 1);
  }
  if (block !== null) return { kind: 'block', block };
  // No live block. A marker line anywhere now means a code fence that was never closed (or
  // an example of the markers): a block put in would be unreadable on the next run.
  for (let i = 0; i < lines.length; i++) {
    const t = at(i);
    if (t === START || t === END || HASH_LINE.test(t))
      return refuse(
        'Relaybook marker lines appear only inside a code block, so the managed block can not be located safely.',
        i + 1,
      );
  }
  return { kind: 'none' };
}

export interface Located {
  /** The file as text, or null when it was refused before it was read as text. */
  text: string | null;
  found: Found;
  eol: Eol;
}

/** Reads a rules file's bytes and finds its block. Up to 1 MiB, UTF-8, no NUL. */
export function locate(bytes: Uint8Array): Located {
  if (bytes.length > MAX_TARGET_BYTES)
    return {
      text: null,
      found: refuse('The file is larger than 1 MiB.', null),
      eol: '\n',
    };
  const text = decodeUtf8(bytes);
  if (text === null)
    return { text: null, found: refuse('The file is not valid UTF-8.', null), eol: '\n' };
  if (text.includes('\0'))
    return { text: null, found: refuse('The file has a NUL character.', null), eol: '\n' };
  return { text, found: findBlock(text), eol: lineEnding(text) };
}

/** The block's text with LF line endings, for comparing two blocks. */
export const bodyOf = (block: Block): string => toLf(block.body);

/** What to put between existing text and an appended block so one blank line separates them. */
function gap(text: string, eol: Eol): string {
  if (text === '') return '';
  if (/\n\r?\n$/.test(text)) return '';
  return text.endsWith('\n') ? eol : eol + eol;
}

/** The file with a block added at the end. The original is an exact prefix. */
export function appendBlock(text: string, eol: Eol, render: Render): string {
  return text + gap(text, eol) + blockText(render, eol);
}

/**
 * The file with the block replaced. Only the bytes from the start marker through the end
 * marker line change. A block that ended the file without a newline still does.
 */
export function replaceBlock(text: string, block: Block, eol: Eol, render: Render): string {
  const lastEol = block.endEol === '' ? '' : eol;
  return (
    text.slice(0, block.startOffset) + blockText(render, eol, lastEol) + text.slice(block.endOffset)
  );
}
