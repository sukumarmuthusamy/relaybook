// Finding the managed block in a tool's rules file, and putting a block in or taking the
// old one out. It fails closed: a file Relaybook can't read with certainty is refused,
// never guessed at, so a second block can't appear and nothing outside the markers moves.

import { blockText } from './render.ts';
import type { Render } from './render.ts';
import {
  decodeUtf8,
  END,
  END_ONLY,
  fenceCloses,
  fenceOpens,
  HASH_LINE,
  isConflictLine,
  lineEnding,
  MARKER_LIKE,
  ONLY_LINE,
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

/** A line the managed block or a tool section could be mistaken for. */
function looksLikeMarker(t: string): boolean {
  return t === START || t === END || HASH_LINE.test(t) || MARKER_LIKE.test(t);
}

/**
 * Checks the lines between the hash line and the end marker. A body Relaybook wrote holds
 * no marker line (the source can't have one) and leaves no code fence open, so anything
 * else means the end marker is not the one that closed this block: it was deleted or
 * edited, and the next end marker found belongs to something else.
 */
function refuseInside(start: number, end: number, at: (i: number) => string): Found | null {
  let open: Fence | null = null;
  for (let k = start + 2; k < end; k++) {
    const t = at(k);
    if (t === START) return refuse('The managed block holds another start marker.', k + 1);
    if (HASH_LINE.test(t)) return refuse('The managed block holds a second hash line.', k + 1);
    if (MARKER_LIKE.test(t) && !ONLY_LINE.test(t) && t !== END_ONLY)
      return refuse('The managed block holds a line that looks like a Relaybook marker.', k + 1);
    open = open === null ? fenceOpens(t) : fenceCloses(t, open) ? null : open;
  }
  return open === null
    ? null
    : refuse(
        'The managed block leaves a code block open, so its end marker can not be trusted.',
        start + 1,
      );
}

/** Finds the one managed block in text. See the rules for what is refused. */
export function findBlock(text: string): Found {
  const bom = text.startsWith('\uFEFF') ? 1 : 0;
  const lines = splitLines(text);
  const at = (i: number): string => {
    const l = lines[i];
    return l === undefined ? '' : i === 0 ? l.text.slice(bom) : l.text;
  };
  let fence: Fence | null = null;
  // Where the fence that is open now began; used when a fence is still open at the end.
  let fenceFrom = 0;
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
      const inside = refuseInside(i, end, at);
      if (inside !== null) return inside;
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
      fenceFrom = i + 1;
      continue;
    }
    if (MARKER_LIKE.test(t))
      return refuse('This line looks like a Relaybook marker but is not spelt exactly.', i + 1);
  }
  if (block !== null) {
    // A fence left open to the end hides whatever follows it from the scan above. A marker
    // line in there would be read as an example now and as the real thing by a reader that
    // closes the fence, so the file is refused rather than guessed at.
    if (fence !== null)
      for (let k = fenceFrom; k < lines.length; k++)
        if (looksLikeMarker(at(k)))
          return refuse(
            'A code block that never closes holds a Relaybook marker line, so the managed block can not be located safely.',
            k + 1,
          );
    return { kind: 'block', block };
  }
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
