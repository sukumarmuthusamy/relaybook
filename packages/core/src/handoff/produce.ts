// One call that does what every surface needs: choose, build and render. The CLI, the
// MCP tool and the session-start hook all go through it, so they choose the same way and
// say the same things.
//
// Open review findings for the project ride along: a short block inside the same fence,
// for a chosen packet, for a list of candidates, and for no earlier session at all.

import { ProjectResolver } from '../project.ts';
import type { OpenReviewSummary } from '../reviews/open.ts';
import { currentBranchOf, readOpenReviews, renderOpenBlock } from '../reviews/open.ts';
import { StoreError } from '../store/driver.ts';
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
  /** Leave the open review findings out. */
  noReviews?: boolean;
  /**
   * With open findings to show, a missing index is not an error: the handoff part is then
   * "no earlier session". A session start uses this.
   */
  tolerateNoIndex?: boolean;
}

export type Produced =
  | {
      status: 'chosen' | 'ambiguous' | 'none';
      text: string;
      result: HandoffResult;
      reviews: OpenReviewSummary | null;
    }
  | { status: 'list'; text: string; candidates: HandoffCandidate[]; reviews: null };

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
      reviews: null,
    };
  }
  // The project is found once, here, and handed on, so the log and the sessions agree on it.
  const projects = o.projects ?? new ProjectResolver();
  if (o.prefetch !== undefined) projects.seed(o.cwd, await o.prefetch.project);
  else await projects.prime(o.cwd);
  const reviews =
    o.noReviews === true
      ? null
      : readOpenReviews(o.home, o.masker.mask(projects.resolve(o.cwd).id), currentBranchOf(o.cwd));
  const withReviews = reviews === null ? render : { ...render, extra: renderOpenBlock(reviews) };
  let result: HandoffResult;
  try {
    result = await buildHandoff({ ...opts, projects });
  } catch (err) {
    if (err instanceof StoreError && o.tolerateNoIndex === true && reviews !== null)
      result = { status: 'none', candidates: [] };
    else throw err;
  }
  if (result.status === 'chosen')
    return { status: 'chosen', text: renderHandoff(result.packet, withReviews), result, reviews };
  return {
    status: result.status,
    text: renderCandidates(result.candidates, {
      ...withReviews,
      why: result.status === 'none' ? 'none' : 'ambiguous',
      pick: o.pick,
    }),
    result,
    reviews,
  };
}
