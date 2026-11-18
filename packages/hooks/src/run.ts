// One hook call, start to finish, as a function: input text in, output text out.
//
// The entry (hook.ts) adds the stdin reading, the timer and the exit. Keeping this part
// free of the process makes every path testable. It never throws.

import type { HookEvent, HookTool } from './input.ts';
import { isHookEvent, isHookTool, parseInput } from './input.ts';
import { stopFor } from './reasons.ts';
import { appendSpool, claimSync, dataRoot } from './spool.ts';

/** How long each event may take before the entry gives up and prints nothing. */
export const HARD_LIMIT_MS: Record<HookEvent, number> = {
  SessionStart: 2_000,
  Stop: 1_000,
  StopFailure: 1_000,
  SessionEnd: 800,
};

/**
 * The `timeout` (seconds) written into each tool's hook config: above the hard limit, so
 * the hook gives up before the tool does.
 */
export const TOOL_TIMEOUT_S: Record<HookEvent, number> = {
  SessionStart: 5,
  Stop: 3,
  StopFailure: 3,
  SessionEnd: 2,
};

export interface RunOptions {
  env: NodeJS.ProcessEnv;
  now: () => number;
  /** Starts a sync in the background; set by the entry, which knows its own path. */
  startSync?: () => void | Promise<void>;
  /** Called with a short code when something went wrong. Never with text from the input. */
  onError?: (code: string) => void;
}

/**
 * Whether a background sync follows this event. Claude Code's SessionEnd child survives
 * (checked on Windows); Codex's does not, so its session end waits for the next sync.
 */
export function syncAfter(tool: HookTool, event: HookEvent): boolean {
  return (
    event === 'Stop' ||
    event === 'StopFailure' ||
    (event === 'SessionEnd' && tool === 'claude-code')
  );
}

/** The output of one call: the text to print, or '' for nothing. */
export async function runHook(
  tool: string,
  event: string,
  stdin: string,
  o: RunOptions,
): Promise<string> {
  try {
    if (!isHookTool(tool) || !isHookEvent(event)) return '';
    const input = parseInput(tool, event, stdin);
    if (input === null) {
      o.onError?.('input');
      return '';
    }
    if (event === 'SessionStart') {
      // Loaded here and only here, so the stop path never pays for core or SQLite.
      const { sessionStart } = await import('./start.ts');
      return await sessionStart(input, { env: o.env, now: o.now });
    }
    const stop = stopFor(input);
    const root = dataRoot(o.env);
    if (stop === null || root === null) {
      o.onError?.(root === null ? 'home' : 'event');
      return '';
    }
    appendSpool(root, input, stop, o.now());
    if (o.startSync !== undefined && syncAfter(tool, event) && claimSync(root, o.now()))
      await o.startSync();
    return '';
  } catch {
    o.onError?.('error');
    return '';
  }
}

/**
 * What to log when the background sync throws, or null for nothing. Another sync already
 * holding the lock is the normal result of two hooks starting one together, not a problem
 * for `doctor` to warn about.
 */
export function syncFailureCode(err: unknown): string | null {
  return err instanceof Error && err.name === 'LockBusyError' ? null : 'error';
}
