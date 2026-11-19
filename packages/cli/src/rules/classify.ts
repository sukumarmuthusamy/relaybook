// What a sync would do to one tool's rules file, decided from the file and the render alone.
// The baseline travels with the file (the hash line), so a fresh clone, a pull or a branch
// switch classifies the same as the machine that last synced.

import { appendBlock, findBlock, locate, replaceBlock } from './block.ts';
import type { Block } from './block.ts';
import { bodyHash, blockText } from './render.ts';
import type { Render } from './render.ts';
import { toLf } from './text.ts';

export type State = 'in-sync' | 'create' | 'append' | 'stale' | 'hand-edited' | 'malformed';

export interface Plan {
  state: State;
  /**
   * The file as a sync would leave it: set for create, append, stale and hand-edited
   * (which is written only with --force), null otherwise.
   */
  proposed: Buffer | null;
  /** Why a file is malformed (or why a block could not be written back safely). */
  reason: string | null;
  reasonLine: number | null;
  /** Hand-edited only: the source has changed since the block was written, as well. */
  sourceChanged: boolean;
  block: Block | null;
}

const none = (state: State): Plan => ({
  state,
  proposed: null,
  reason: null,
  reasonLine: null,
  sourceChanged: false,
  block: null,
});

function malformed(reason: string, line: number | null): Plan {
  return { ...none('malformed'), reason, reasonLine: line };
}

/**
 * Classifies a file (null when it isn't there) against the render for it.
 * The proposed file is read back before it is offered: if it would not hold exactly one
 * block with the render in it, and the old text around it, the file is called malformed.
 */
export function planTarget(file: Uint8Array | null, render: Render): Plan {
  if (file === null)
    return {
      ...none('create'),
      proposed: Buffer.from(blockText(render, '\n'), 'utf8'),
    };
  const { text, found, eol } = locate(file);
  if (found.kind === 'refused' || text === null)
    return malformed(
      found.kind === 'refused' ? found.reason : 'The file can not be read.',
      found.kind === 'refused' ? found.line : null,
    );
  if (found.kind === 'none') {
    const next = appendBlock(text, eol, render);
    return verified(text, next, null, render, { ...none('append') });
  }
  const { block } = found;
  const body = toLf(block.body);
  const consistent = bodyHash(body) === block.hash;
  if (body === render.body && consistent && block.hash === render.hash)
    return { ...none('in-sync'), block };
  const next = replaceBlock(text, block, eol, render);
  if (body === render.body || consistent)
    // Either the text is right and the hash line is not, or the text is the last sync's
    // output and only the source has moved on: nobody edited the file.
    return verified(text, next, block, render, { ...none('stale'), block });
  return verified(text, next, block, render, {
    ...none('hand-edited'),
    block,
    sourceChanged: block.hash !== render.hash,
  });
}

function verified(
  before: string,
  after: string,
  block: Block | null,
  render: Render,
  plan: Plan,
): Plan {
  const read = findBlock(after);
  const ok =
    read.kind === 'block' &&
    read.block.body === render.body &&
    read.block.hash === render.hash &&
    (block === null
      ? after.startsWith(before) && read.block.startOffset >= before.length
      : read.block.startOffset === block.startOffset &&
        after.slice(read.block.endOffset) === before.slice(block.endOffset));
  if (!ok)
    return malformed(
      'Relaybook could not write a block here that it would read back as one block, so it left the file alone.',
      null,
    );
  return { ...plan, proposed: Buffer.from(after, 'utf8') };
}

/** Whether a file holds a block of ours, for a tool that is not enabled. */
export function holdsBlock(file: Uint8Array): 'block' | 'none' | 'malformed' {
  const { found } = locate(file);
  return found.kind === 'refused' ? 'malformed' : found.kind === 'block' ? 'block' : 'none';
}
