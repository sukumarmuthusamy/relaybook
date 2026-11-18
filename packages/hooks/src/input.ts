// What a tool passes to a hook on stdin, checked before anything uses it.
//
// Both tools send one JSON object. The fields read here are the ones a real run of each
// tool was seen to send (Claude Code 2.1.318, Codex 0.169.0-alpha.11.1); a field that is
// missing or has an odd shape gives null, and a session id or folder that is not usable
// gives no input at all. Nothing here loads Relaybook's core: the stop path must stay light.

import path from 'node:path';

export const HOOK_TOOLS = ['claude-code', 'codex'] as const;
export type HookTool = (typeof HOOK_TOOLS)[number];

export const HOOK_EVENTS = ['SessionStart', 'Stop', 'StopFailure', 'SessionEnd'] as const;
export type HookEvent = (typeof HOOK_EVENTS)[number];

/** More than this on stdin is not a hook call; it is left unread. */
export const MAX_STDIN = 1_048_576;
/** Same rule as the spool's session ids (core's SPOOL_SESSION; a test keeps them equal). */
export const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** A short code from a tool: letters, digits and a few separators, nothing else. */
const CODE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,59}$/;
const CONTROL = new RegExp(`[${String.fromCharCode(0)}-${String.fromCharCode(31)}]`);

export interface HookInput {
  tool: HookTool;
  event: HookEvent;
  session: string;
  /** The session's working folder, absolute. */
  cwd: string;
  transcriptPath: string | null;
  /** SessionStart: why it started (`startup`, `resume`, ...). */
  source: string | null;
  /** SessionEnd: why it ended. */
  reason: string | null;
  /** StopFailure: the error code. */
  error: string | null;
}

export const isHookTool = (v: unknown): v is HookTool =>
  typeof v === 'string' && (HOOK_TOOLS as readonly string[]).includes(v);
export const isHookEvent = (v: unknown): v is HookEvent =>
  typeof v === 'string' && (HOOK_EVENTS as readonly string[]).includes(v);

const code = (v: unknown): string | null => (typeof v === 'string' && CODE.test(v) ? v : null);

/** A folder the tool says it works in: absolute, no control characters, not huge. */
function folder(v: unknown): string | null {
  if (typeof v !== 'string' || v.length === 0 || v.length > 4_096) return null;
  if (CONTROL.test(v)) return null;
  // Either style: the folder is only a name for the project and a place for git to look.
  return path.posix.isAbsolute(v) || path.win32.isAbsolute(v) ? v : null;
}

/** The input for one hook call, or null when it can't be used. Never throws. */
export function parseInput(tool: HookTool, event: HookEvent, text: string): HookInput | null {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const named = o['hook_event_name'];
  if (named !== undefined && named !== event) return null;
  const session = o['session_id'];
  if (typeof session !== 'string' || !SESSION_ID.test(session)) return null;
  const cwd = folder(o['cwd']);
  if (cwd === null) return null;
  const tp = o['transcript_path'];
  return {
    tool,
    event,
    session,
    cwd,
    transcriptPath: typeof tp === 'string' && tp.length <= 4_096 ? tp : null,
    source: code(o['source']),
    reason: code(o['reason']),
    error: code(o['error']),
  };
}
