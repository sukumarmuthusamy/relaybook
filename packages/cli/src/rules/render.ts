// What goes into a tool's rules file: the rendered text for that tool and its hash, and
// the managed block around them.

import type { TargetId } from './registry.ts';
import { linesFor } from './source.ts';
import type { ParsedSource } from './source.ts';
import { END, hashLine, sha256, START } from './text.ts';
import type { Eol } from './text.ts';

export interface Render {
  /** LF line endings, ending in exactly one newline (or empty). */
  body: string;
  /** sha256 of the body as UTF-8. */
  hash: string;
}

/** Ends the text in exactly one newline; text that is all newlines becomes empty. */
export function oneNewline(text: string): string {
  const trimmed = text.replace(/\n+$/, '');
  return trimmed === '' ? '' : `${trimmed}\n`;
}

export function bodyHash(body: string): string {
  return sha256(body);
}

/** The source body for one tool: its own sections kept, the others dropped, no directives. */
export function renderFor(source: ParsedSource, id: TargetId): Render {
  const body = oneNewline(
    linesFor(source, id)
      .map((l) => l.text)
      .join('\n'),
  );
  return { body, hash: bodyHash(body) };
}

/**
 * The managed block as text. `lastEol` is the ending after the end marker: the same as
 * `eol` for a block that is new or sits before more text, and empty for a block that
 * replaces one that ended the file without a newline.
 */
export function blockText(render: Render, eol: Eol, lastEol: '' | Eol = eol): string {
  const body = render.body === '' ? [] : render.body.slice(0, -1).split('\n');
  return [START, hashLine(render.hash), ...body, END].join(eol) + lastEol;
}
