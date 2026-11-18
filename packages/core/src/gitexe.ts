// Finding the git program.
//
// Windows looks in the current folder before PATH when a program is started by name, so
// `git.exe` planted in a repository would run the moment Relaybook asks git about it.
// Relaybook starts git by absolute path, taken from a PATH entry that is itself absolute.

import { statSync } from 'node:fs';
import path from 'node:path';

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

/**
 * A program on PATH, as an absolute path: `name` with `.exe` added on Windows. Relative
 * and empty PATH entries are skipped. Null when it isn't found.
 */
export function resolveProgram(
  program: string,
  pathEnv: string | undefined = process.env['PATH'] ?? process.env['Path'],
  platform: NodeJS.Platform = process.platform,
  exists: (p: string) => boolean = isFile,
): string | null {
  if (pathEnv === undefined) return null;
  const win = platform === 'win32';
  const name = win ? `${program}.exe` : program;
  const p = win ? path.win32 : path.posix;
  for (const raw of pathEnv.split(win ? ';' : ':')) {
    const dir = raw.trim().replace(/^"(.*)"$/, '$1');
    if (dir === '' || !p.isAbsolute(dir)) continue;
    const full = p.join(dir, name);
    if (exists(full)) return full;
  }
  return null;
}

/** The git program on PATH, as an absolute path. Null when git isn't found. */
export function resolveGit(
  pathEnv?: string,
  platform?: NodeJS.Platform,
  exists?: (p: string) => boolean,
): string | null {
  return resolveProgram('git', pathEnv, platform, exists);
}

let cached: { key: string | undefined; exe: string | null } | undefined;

/** `resolveGit()` for the current PATH, looked up again only when PATH changes. */
export function gitExecutable(): string | null {
  const key = process.env['PATH'] ?? process.env['Path'];
  if (cached !== undefined && cached.key === key) return cached.exe;
  const exe = resolveGit(key);
  cached = { key, exe };
  return exe;
}
