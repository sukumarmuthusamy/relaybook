// Session start: the text a new session is given about where an earlier one left off.
//
// It reads the index and the newest unsynced lines, runs git, masks and fences the
// result, and returns it. It never syncs and never writes. Any failure gives an empty
// string, so a broken index or a missing git never costs the user their session.

import { existsSync } from 'node:fs';
import type { HookInput } from './input.ts';
import { loadRuntime } from './runtime.ts';

/** Estimated tokens for what a session start injects, fence and lead line included. */
export const START_BUDGET = 400;

export interface StartOptions {
  env: NodeJS.ProcessEnv;
  now: () => number;
}

/** The text to print for this session start, or '' when there is nothing to hand off. */
export async function sessionStart(input: HookInput, o: StartOptions): Promise<string> {
  // A session that resumes or compacts keeps its own context; only a fresh start is handed one.
  if (input.source !== 'startup') return '';
  const rt = await loadRuntime(o.env);
  try {
    if (!existsSync(rt.home.index)) return '';
    const core = await import('@relaybook/core');
    const out = await core.produceHandoff({
      home: rt.home,
      adapters: rt.adapters,
      masker: rt.masker,
      cwd: input.cwd,
      exclude: { tool: input.tool, session: input.session },
      projects: rt.projects,
      now: o.now,
      target: 'hook',
      budgetTokens: START_BUDGET,
      pick: 'mcp',
    });
    if (out.status === 'none') return '';
    // Size and ids only: what was injected is in the tool's own record, not in Relaybook's log.
    rt.log.info('hook.start', {
      tool: input.tool,
      status: out.status,
      chars: out.text.length,
      tokens: core.estimateTokens(out.text),
    });
    return `${out.text}\n`;
  } catch (err) {
    rt.log.error('hook.start', err, { tool: input.tool });
    return '';
  }
}
