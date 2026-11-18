// One call that does what every surface needs: choose, build and render. The CLI, the
// MCP tool and the session-start hook all go through it, so they choose the same way and
// say the same things.

import type { HandoffOptions } from './build.ts';
import { buildHandoff, listHandoffCandidates } from './build.ts';
import type { HandoffCandidate, HandoffResult } from './packet.ts';
import type { RenderTarget } from './render.ts';
import { renderCandidates, renderHandoff } from './render.ts';

export interface ProduceOptions extends HandoffOptions {
  target: RenderTarget;
  /** Estimated tokens for the whole text. */
  budgetTokens: number;
  /** How the reader picks a session from a list: with a command, or by calling the tool again. */
  pick: 'cli' | 'mcp';
  /** Only list the candidates, without building a packet. */
  list?: boolean;
}

export type Produced =
  | { status: 'chosen' | 'ambiguous' | 'none'; text: string; result: HandoffResult }
  | { status: 'list'; text: string; candidates: HandoffCandidate[] };

/**
 * Builds the handoff and renders it for `target`. An ambiguous choice, or `list`, gives
 * the candidate list; no candidate says so. Throws what buildHandoff throws.
 */
export async function produceHandoff(o: ProduceOptions): Promise<Produced> {
  const at = (o.now ?? Date.now)();
  const opts: HandoffOptions = { ...o, now: () => at };
  const render = { target: o.target, budgetTokens: o.budgetTokens, masker: o.masker, now: at };
  if (o.list === true) {
    const candidates = listHandoffCandidates(opts);
    return {
      status: 'list',
      text: renderCandidates(candidates, { ...render, why: 'list', pick: o.pick }),
      candidates,
    };
  }
  const result = await buildHandoff(opts);
  if (result.status === 'chosen')
    return { status: 'chosen', text: renderHandoff(result.packet, render), result };
  return {
    status: result.status,
    text: renderCandidates(result.candidates, {
      ...render,
      why: result.status === 'none' ? 'none' : 'ambiguous',
      pick: o.pick,
    }),
    result,
  };
}
