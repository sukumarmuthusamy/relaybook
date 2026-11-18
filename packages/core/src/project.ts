// Project identity.
//
// A project is identified by the first commit of its git repository, so two clones of
// one repo are one project. With several root commits (merged histories), the oldest
// wins, with the hash as a tie-break. Without git, without commits, or when the folder
// no longer exists, the project is its canonical path.

import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { gitExecutable } from './gitexe.ts';
import { canonicalPath, pathKey } from './paths.ts';

export interface ProjectInfo {
  /** A commit hash, or a canonical path. */
  id: string;
  /** The repository's top folder, when the cwd is in a git repository. */
  root: string | null;
  source: 'git' | 'path';
}

export type GitRunner = (cwd: string, args: readonly string[]) => string | null;

/**
 * Runs git read-only in `cwd`. The file system monitor is turned off, and
 * optional locks aren't taken, so reading a repository never changes it.
 */
export const runGit: GitRunner = (cwd, args) => {
  try {
    // By absolute path and from a folder that isn't the repository: a program planted in
    // the repository can't be found first (see gitexe.ts).
    const exe = gitExecutable();
    if (exe === null) return null;
    return execFileSync(exe, ['-C', cwd, '-c', 'core.fsmonitor=false', ...args], {
      cwd: tmpdir(),
      encoding: 'utf8',
      timeout: 5_000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' },
    });
  } catch {
    return null;
  }
};

const HASH = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

/** Picks the oldest root commit from `git log --max-parents=0 --format="%H %ct"` output. */
export function oldestRoot(output: string): string | null {
  let best: { hash: string; time: number } | null = null;
  for (const line of output.split('\n')) {
    const [hash, time] = line.trim().split(' ');
    if (hash === undefined || !HASH.test(hash)) continue;
    const t = Number(time);
    if (!Number.isFinite(t)) continue;
    if (best === null || t < best.time || (t === best.time && hash < best.hash))
      best = { hash, time: t };
  }
  return best?.hash ?? null;
}

export function projectOf(cwd: string, git: GitRunner = runGit): ProjectInfo {
  const dir = canonicalPath(cwd);
  const top = git(dir, ['rev-parse', '--show-toplevel'])?.trim();
  if (top === undefined || top === '') return { id: dir, root: null, source: 'path' };
  const root = canonicalPath(top);
  const roots = git(root, ['log', '--max-parents=0', '--format=%H %ct', 'HEAD']);
  const first = roots === null ? null : oldestRoot(roots);
  if (first === null) return { id: root, root, source: 'path' };
  return { id: first, root, source: 'git' };
}

/** Resolves projects once per folder for the life of the resolver (one sync). */
export class ProjectResolver {
  private readonly cache = new Map<string, ProjectInfo>();
  private readonly git: GitRunner;

  constructor(git: GitRunner = runGit) {
    this.git = git;
  }

  resolve(cwd: string): ProjectInfo {
    const key = pathKey(canonicalPath(cwd));
    let info = this.cache.get(key);
    if (info === undefined) {
      info = projectOf(cwd, this.git);
      this.cache.set(key, info);
    }
    return info;
  }
}
