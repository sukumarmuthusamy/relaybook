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

const UUID7 = /^([0-9a-f]{8})-([0-9a-f]{4})-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** The day folders a rollout of this session can be in, from the time in a UUIDv7 id. */
function dayFolders(root: string, session: string): string[] {
  const m = UUID7.exec(session);
  if (m?.[1] === undefined || m[2] === undefined) return [];
  const ms = Number.parseInt(`${m[1]}${m[2]}`, 16);
  // The folder is the local date the session started; a day either side covers any zone.
  const out: string[] = [];
  for (const d of [-1, 0, 1]) {
    const t = new Date(ms + d * 86_400_000);
    const y = String(t.getUTCFullYear()).padStart(4, '0');
    const mo = String(t.getUTCMonth() + 1).padStart(2, '0');
    const da = String(t.getUTCDate()).padStart(2, '0');
    out.push(path.join(root, 'sessions', y, mo, da));
  }
  return out;
}

/**
 * The rollout of one session. Codex ids are UUIDv7, which carry the start time, so only
 * the folders of that day and the days either side are looked at; an id without a time,
 * or a rollout that isn't there, falls back to the full listing. Prefers the plain file.
 */
export function findRollout(root: string, session: string): SourceFile | null {
  for (const day of dayFolders(root, session)) {
    let best: SourceFile | null = null;
    for (const f of entries(day)) {
      const m = ROLLOUT.exec(f.name);
      if (!f.isFile() || m?.[1] !== session) continue;
      const zstd = m[2] !== undefined;
      if (best === null || (best.encoding === 'zstd' && !zstd))
        best = {
          path: path.join(day, f.name),
          session,
          parent: null,
          ...(zstd ? { encoding: 'zstd' as const } : {}),
        };
    }
    if (best !== null) return best;
  }
  return discoverRollouts(root).find((f) => f.session === session) ?? null;
}
