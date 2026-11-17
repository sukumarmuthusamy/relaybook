import type { Adapter } from '@relaybook/core';
import { claudeRoot, discoverTranscripts } from './discover.ts';
import { parseLines } from './parse.ts';

export { claudeRoot, discoverTranscripts, subagentSession } from './discover.ts';
export { HOLD_MS, MAX_TEXT, parseLines, SKIPPED_TYPES } from './parse.ts';
export { exitCodeOf, isTestCommand, summarize, TEST_COMMANDS } from './summary.ts';

/** The Claude Code version the parser was checked against (VERIFIED.md). */
export const CLAUDE_CODE_VERIFIED = '2.1.318';

export function claudeCodeAdapter(root: string = claudeRoot()): Adapter {
  return {
    tool: 'claude-code',
    discover: () => discoverTranscripts(root),
    parse: parseLines,
  };
}
