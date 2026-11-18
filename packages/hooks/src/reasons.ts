// Why a session stopped, from what the tool says and nothing else.
//
// A reason is recorded only when a field the tool sends names it, and only with the
// meaning its documentation gives. Anything else is `unknown`. A hook firing is not
// evidence of a limit, an error or a person leaving: it is evidence of the event itself.

import type { HookInput } from './input.ts';

/** Same list as core's STOP_REASONS; a test keeps them equal. */
export type Reason = 'limit' | 'error' | 'user' | 'done' | 'unknown';

export interface Stop {
  reason: Reason;
  /** A short code the tool sent, or null. Never free text. */
  detail: string | null;
  /** Where the reason came from, such as `hook:SessionEnd`. */
  source: string;
}

/**
 * The codes each field is known to carry. A code outside the list is acted on (an error
 * is still an error) but not kept: nothing the tool sends is stored except what is listed.
 */
const ERRORS = new Set([
  'rate_limit',
  'authentication_failed',
  'billing_error',
  'invalid_request',
  'server_error',
  'max_output_tokens',
  'unknown',
]);
const END_REASONS = new Set([
  'clear',
  'resume',
  'logout',
  'prompt_input_exit',
  'bypass_permissions_disabled',
  'other',
]);
const known = (v: string | null, list: Set<string>): string | null =>
  v !== null && list.has(v) ? v : null;

/**
 * Claude Code's documented values. `StopFailure.error` `rate_limit` is a rate limit; any
 * other error code is an error. `SessionEnd.reason` `prompt_input_exit` and `logout` are
 * the person ending the session; `clear`, `resume` and the rest say nothing about why
 * work stopped. Codex's fields are never mapped: no limit or user exit was ever seen in
 * a field there, so its stops are `done` (a turn ended) or `unknown` (a session ended).
 * Only codes from a fixed list are kept as `detail`, so what a tool sends can't carry
 * text into the spool.
 */
export function stopFor(input: HookInput): Stop | null {
  const source = `hook:${input.event}`;
  switch (input.event) {
    case 'Stop':
      // The assistant finished its turn. Not an end of the session, and not a reason.
      return { reason: 'done', detail: null, source };
    case 'StopFailure': {
      if (input.tool !== 'claude-code' || input.error === null)
        return { reason: 'unknown', detail: null, source };
      return {
        reason: input.error === 'rate_limit' ? 'limit' : 'error',
        detail: known(input.error, ERRORS),
        source,
      };
    }
    case 'SessionEnd': {
      const detail = known(input.reason, END_REASONS);
      if (input.tool === 'claude-code' && (detail === 'prompt_input_exit' || detail === 'logout'))
        return { reason: 'user', detail, source };
      return { reason: 'unknown', detail, source };
    }
    case 'SessionStart':
      return null;
  }
}
