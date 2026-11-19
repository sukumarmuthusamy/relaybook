// Session start: the text a new session is given about where an earlier one left off.
//
// It reads the index and the newest unsynced lines, runs git, masks and fences the
// result, and returns it. It never syncs and never writes. Any failure gives an empty
// string, so a broken index or a missing git never costs the user their session.

import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import type { HookInput } from './input.ts';
import { loadRuntime } from './runtime.ts';
import { dataRoot } from './spool.ts';

/** Estimated tokens for what a session start injects, fence and lead line included. */
export const START_BUDGET = 400;

export interface StartOptions {
  env: NodeJS.ProcessEnv;
  now: () => number;
}

/** Whether the data folder has a review log; a folder listing, with no core module loaded. */
function hasReviewLog(root: string): boolean {
  try {
    return readdirSync(path.join(root, 'reviews')).some((n) => n.endsWith('.jsonl'));
  } catch {
    return false;
  }
}

/** The text to print for this session start, or '' when there is nothing to hand off. */
export async function sessionStart(input: HookInput, o: StartOptions): Promise<string> {
  // A session that resumes or compacts keeps its own context; only a fresh start is handed one.
  if (input.source !== 'startup') return '';
  // Without an index and without a review log there is nothing to say, and nothing is
  // loaded or started.
  const root = dataRoot(o.env);
  if (root === null) return '';
  if (!existsSync(path.join(root, 'index.db')) && !hasReviewLog(root)) return '';
  // Git runs in its own processes: start it now, before the (slower) loading of the rest of
  // core, so the two overlap. The same hardened calls as without this; only earlier.
  // (Starting the module loads first was measured and is slower: +310 ms against +254.)
  const { GitPrefetch } = await import('@relaybook/core/prefetch');
  const prefetch = new GitPrefetch(input.cwd);
  const [core, adapters] = await Promise.all([
    import('@relaybook/core/start'),
    import('@relaybook/adapters'),
  ]);
  const rt = loadRuntime(o.env, core, adapters);
  try {
    const out = await core.produceHandoff({
      home: rt.home,
      adapters: rt.adapters,
      masker: rt.masker,
      cwd: input.cwd,
      exclude: { tool: input.tool, session: input.session },
      projects: rt.projects,
      prefetch,
      now: o.now,
      target: 'hook',
      budgetTokens: START_BUDGET,
      pick: 'mcp',
      ambiguityWindowMs: rt.config.handoff.ambiguityMinutes * 60_000,
      // With open findings to show, a missing index is fine: they are shown on their own.
      tolerateNoIndex: true,
    });
    if (out.status === 'none' && out.reviews === null) return '';
    // Size and ids only: what was injected is in the tool's own record, not in Relaybook's log.
    // The id of the session the packet came from is logged when one was chosen.
    rt.log.info('hook.start', {
      tool: input.tool,
      status: out.status,
      ...(out.status === 'chosen' && out.result.status === 'chosen'
        ? { session: out.result.packet.from.session }
        : {}),
      ...(out.reviews === null ? {} : { open: out.reviews.total }),
      chars: out.text.length,
      tokens: core.estimateTokens(out.text),
    });
    return `${out.text}\n`;
  } catch (err) {
    rt.log.error('hook.start', err, { tool: input.tool });
    return '';
  }
}
