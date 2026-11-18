// The hook's side of the spool: one line appended, nothing else.
//
// The line is written with a single append, so two hooks that run at once can't mix their
// lines, and no lock is taken. The sync that later reads the file is in core (spool.ts).
// The folder is found the same way core finds it, so both sides name the same place.

import { appendFileSync, lstatSync, mkdirSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import type { HookInput } from './input.ts';
import type { Stop } from './reasons.ts';

/** Relaybook's data folder: RELAYBOOK_HOME (absolute) or ~/.relaybook. Null when unusable. */
export function dataRoot(env: NodeJS.ProcessEnv): string | null {
  const fromEnv = env['RELAYBOOK_HOME'];
  if (fromEnv !== undefined && fromEnv !== '') return path.isAbsolute(fromEnv) ? fromEnv : null;
  const user = env['HOME'] ?? env['USERPROFILE'] ?? homedir();
  return path.join(user, '.relaybook');
}

/** The line for one stop, in the form core's `parseSpoolLine` accepts. */
export function spoolText(input: HookInput, stop: Stop, at: number): string {
  return `${JSON.stringify({
    v: 1,
    tool: input.tool,
    session: input.session,
    at,
    kind: 'stop',
    reason: stop.reason,
    detail: stop.detail,
    source: stop.source,
  })}\n`;
}

/** What core's SPOOL_MAX_BYTES is (a test keeps them equal; the stop path imports no core). */
export const SPOOL_MAX_BYTES = 16 * 1_048_576;

/** Appends one line to the tool's spool file, making the folder if it isn't there. */
export function appendSpool(root: string, input: HookInput, stop: Stop, at: number): void {
  const dir = path.join(root, 'spool');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `${input.tool}.jsonl`);
  // Only a plain file of reasonable size: not a link someone left, and not one that no sync
  // has taken for so long that it has grown past what a sync will read.
  try {
    const st = lstatSync(file);
    if (!st.isFile() || st.size > SPOOL_MAX_BYTES) throw new Error('spool file');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  appendFileSync(file, spoolText(input, stop, at), { mode: 0o600 });
}

/** A sync was started less than this long ago: don't start another. */
export const SYNC_GAP_MS = 3_000;

/**
 * True when a background sync should be started now, and records that one is. A marker
 * file's modification time is the record; two hooks racing may both start one, which the
 * sync lock handles.
 */
export function claimSync(root: string, now: number): boolean {
  const marker = path.join(root, 'spool', '.sync');
  try {
    let age = Number.POSITIVE_INFINITY;
    try {
      age = now - statSync(marker).mtimeMs;
    } catch {
      mkdirSync(path.dirname(marker), { recursive: true, mode: 0o700 });
      writeFileSync(marker, '', { mode: 0o600 });
    }
    if (age >= 0 && age < SYNC_GAP_MS) return false;
    utimesSync(marker, now / 1000, now / 1000);
    return true;
  } catch {
    return false;
  }
}

/** The error log stops growing at this size; core's own log rotates, this one is only codes. */
export const ERROR_LOG_MAX = 262_144;

/**
 * Notes that a hook call failed, with a short code and the event: never text from the
 * input. Writes nothing when the data folder is unusable or the file is full.
 */
export function logCode(
  root: string | null,
  tool: string,
  event: string,
  code: string,
  at: number,
): void {
  if (root === null) return;
  try {
    const dir = path.join(root, 'logs');
    const file = path.join(dir, 'hook.jsonl');
    try {
      if (statSync(file).size > ERROR_LOG_MAX) return;
    } catch {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    const safe = (v: string): string => v.replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 40);
    const line = JSON.stringify({ at, tool: safe(tool), event: safe(event), code });
    appendFileSync(file, `${line}\n`, { mode: 0o600 });
  } catch {
    // A log that can't be written is not worth failing the hook for.
  }
}
