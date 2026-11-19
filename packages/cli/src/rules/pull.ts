// Taking a tool's hand edit back into `.relaybook/rules.md`. One tool at a time, and only
// when the source has not moved since that tool's block was written.

import { locate } from './block.ts';
import type { TargetId } from './registry.ts';
import { oneNewline, renderFor } from './render.ts';
import { parseSource } from './source.ts';
import { toLf } from './text.ts';

export type PullResult =
  | { ok: true; content: Buffer; body: string }
  | {
      ok: false;
      reason: string;
      /** --force can take the pull anyway. */
      overridable: boolean;
    };

const no = (reason: string, overridable = false): PullResult => ({
  ok: false,
  reason,
  overridable,
});

/**
 * The new `rules.md` that holds a target's block body: the original byte order mark and
 * front matter unchanged, then the body in the file's own line ending.
 */
export function buildPull(o: {
  source: Uint8Array;
  target: Uint8Array;
  id: TargetId;
  force: boolean;
}): PullResult {
  const parsed = parseSource(o.source);
  if (!parsed.ok)
    return no(`.relaybook/rules.md is not valid: ${parsed.issues[0]?.message ?? 'unreadable'}`);
  const { source } = parsed;
  if (source.sections.length > 0)
    return no(
      'rules.md has tool sections, and a pull can not tell which text belongs to which tool.',
    );
  const { found } = locate(o.target);
  if (found.kind === 'none') return no('The tool file has no managed block to pull from.');
  if (found.kind === 'refused') return no(`The tool file can not be read: ${found.reason}`);
  const { block } = found;
  if (renderFor(source, o.id).hash !== block.hash && !o.force)
    return no(
      'rules.md has changed since this file was last synced, so a pull would drop those changes.',
      true,
    );
  const body = oneNewline(toLf(block.body));
  const prefix = source.text.slice(0, source.bodyStart);
  const content = prefix + (source.eol === '\n' ? body : body.replaceAll('\n', source.eol));
  const check = parseSource(Buffer.from(content, 'utf8'));
  if (!check.ok)
    return no(
      `The text in the tool file would not be valid rules: ${check.issues[0]?.message ?? 'unreadable'}`,
    );
  return { ok: true, content: Buffer.from(content, 'utf8'), body };
}
