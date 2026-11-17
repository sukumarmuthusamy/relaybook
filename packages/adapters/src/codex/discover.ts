// Finding Codex rollouts: <root>/sessions/YYYY/MM/DD/rollout-<local time>-<session id>.jsonl,
// and older ones as .jsonl.zst. A session id comes from the file name; the parser checks
// it against the session's own record.

import type { SourceFile } from '@relaybook/core';
import { errorCode } from '@relaybook/core';
import type { Dirent } from 'node:fs';
import { readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

/** Where Codex keeps its data: CODEX_HOME, or ~/.codex. */
export function codexRoot(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  const dir = env['CODEX_HOME'];
  return dir !== undefined && dir !== '' ? dir : path.join(home, '.codex');
}

const YEAR = /^\d{4}$/;
const TWO = /^\d{2}$/;
/** rollout-2026-11-17T14-37-32-<uuid>.jsonl, or .jsonl.zst */
const ROLLOUT =
  /^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl(\.zst)?$/;

/** Entries of a folder, sorted by name; a missing or unreadable folder has none. */
function entries(dir: string): Dirent[] {
  try {
    return readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
  } catch (err) {
    const code = errorCode(err);
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EACCES' || code === 'EPERM') return [];
    throw err;
  }
}

const dirs = (dir: string, re: RegExp): string[] =>
  entries(dir)
    .filter((e) => e.isDirectory() && re.test(e.name))
    .map((e) => path.join(dir, e.name));

/**
 * Every rollout, one per session. When a session has both a plain and a compressed
 * file, the plain one is the live one and the compressed one is left out.
 */
export function discoverRollouts(root: string): SourceFile[] {
  const out: SourceFile[] = [];
  for (const year of dirs(path.join(root, 'sessions'), YEAR)) {
    for (const month of dirs(year, TWO)) {
      for (const day of dirs(month, TWO)) {
        const found = new Map<string, SourceFile>();
        for (const f of entries(day)) {
          const m = ROLLOUT.exec(f.name);
          if (!f.isFile() || m?.[1] === undefined) continue;
          const session = m[1];
          const zstd = m[2] !== undefined;
          const prev = found.get(session);
          if (prev !== undefined && prev.encoding !== 'zstd') continue;
          found.set(session, {
            path: path.join(day, f.name),
            session,
            parent: null,
            ...(zstd ? { encoding: 'zstd' as const } : {}),
          });
        }
        out.push(...[...found.values()].sort((a, b) => (a.path < b.path ? -1 : 1)));
      }
    }
  }
  return out;
}
