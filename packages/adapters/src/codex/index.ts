import type { Adapter } from '@relaybook/core';
import { codexRoot, discoverRollouts, findRollout } from './discover.ts';
import { parseRollout } from './parse.ts';

export { codexRoot, discoverRollouts, findRollout } from './discover.ts';
export {
  MAX_TEXT as CODEX_MAX_TEXT,
  parseRollout,
  SKIPPED_EVENTS,
  SKIPPED_ITEMS,
  SKIPPED_RESPONSE_ITEMS,
  SKIPPED_TYPES as CODEX_SKIPPED_TYPES,
  USER_TEXT,
} from './parse.ts';

/** The Codex version the parser was checked against (VERIFIED.md). */
export const CODEX_VERIFIED = '0.169.0-alpha.11.1';

export function codexAdapter(root: string = codexRoot()): Adapter {
  return {
    tool: 'codex',
    discover: () => discoverRollouts(root),
    sessionFile: (session) => findRollout(root, session),
    parse: parseRollout,
  };
}
