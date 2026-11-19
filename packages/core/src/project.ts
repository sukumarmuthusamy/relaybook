// Project identity.
//
// A project is identified by the first commit of its git repository, so two clones of
// one repo are one project. With several root commits (merged histories), the oldest
// wins, with the hash as a tie-break. Without git, without commits, or when the folder
// no longer exists, the project is its canonical path.

import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gitExecutable } from './gitexe.ts';
import { gitEnv, gitRunner, hardenedArgs, repoConfigRisk } from './handoff/git.ts';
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
 * Git read-only in `cwd`, with the time limit given. The file system monitor is turned off,
 * and optional locks aren't taken, so reading a repository never changes it. A repository
 * whose own config names a program, includes another file or moves the working tree is not
 * asked at all (the same check every other git call here makes), so what it says about
 * where the project's top folder is can't be taken as true.
 */
export const syncGitRunner =
  (timeoutMs: number): GitRunner =>
  (cwd, args) => {
    try {
      // By absolute path and from a folder that isn't the repository: a program planted in
      // the repository can't be found first (see gitexe.ts).
      const exe = gitExecutable();
      if (exe === null || repoConfigRisk(cwd) !== null) return null;
      return execFileSync(exe, ['-C', cwd, ...hardenedArgs(args)], {
        cwd: tmpdir(),
        encoding: 'utf8',
        timeout: timeoutMs,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
        env: gitEnv(),
      });
    } catch {
      return null;
    }
  };

/** The time limit of a project lookup. */
export const PROJECT_GIT_TIMEOUT_MS = 5_000;

export const runGit: GitRunner = syncGitRunner(PROJECT_GIT_TIMEOUT_MS);

export type AsyncGitRunner = (cwd: string, args: readonly string[]) => Promise<string | null>;

/** `runGit`, without blocking: the same program, folder, environment, checks and limits. */
export const runGitAsync: AsyncGitRunner = gitRunner(PROJECT_GIT_TIMEOUT_MS);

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

const ROOTS = ['log', '--max-parents=0', '--format=%H %ct', 'HEAD'] as const;

function fromGit(dir: string, topOut: string | null, rootsOut: string | null): ProjectInfo {
  const top = topOut?.trim();
  if (top === undefined || top === '') return { id: dir, root: null, source: 'path' };
  const root = canonicalPath(top);
  const first = rootsOut === null ? null : oldestRoot(rootsOut);
  if (first === null) return { id: root, root, source: 'path' };
  return { id: first, root, source: 'git' };
}

/**
 * Whether `cwd` is inside a git checkout, going by a `.git` entry in it or above it, without
 * running anything. Used to tell "not a repository" from "a repository git did not answer for".
 */
export function insideGitCheckout(cwd: string): boolean {
  let dir = canonicalPath(cwd);
  for (;;) {
    if (existsSync(path.join(dir, '.git'))) return true;
    const up = path.dirname(dir);
    if (up === dir) return false;
    dir = up;
  }
}

export function projectOf(cwd: string, git: GitRunner = runGit): ProjectInfo {
  const dir = canonicalPath(cwd);
  const top = git(dir, ['rev-parse', '--show-toplevel']);
  if (top === null || top.trim() === '') return fromGit(dir, null, null);
  return fromGit(dir, top, git(canonicalPath(top.trim()), ROOTS));
}

/**
 * `projectOf` with the two git calls started together. The root commits are read from the
 * folder itself, which is in the same repository as its top folder, so the answer is the same.
 */
export async function projectOfAsync(
  cwd: string,
  git: AsyncGitRunner = runGitAsync,
): Promise<ProjectInfo> {
  const dir = canonicalPath(cwd);
  const [top, roots] = await Promise.all([
    git(dir, ['rev-parse', '--show-toplevel']),
    git(dir, ROOTS),
  ]);
  return fromGit(dir, top, roots);
}

/** Resolves projects once per folder for the life of the resolver (one sync). */
export class ProjectResolver {
  private readonly cache = new Map<string, ProjectInfo>();
  private readonly git: GitRunner;
  private readonly gitAsync: AsyncGitRunner | null;

  /**
   * `gitAsync` is used only by `prime`. With a custom `git` and no `gitAsync` there is none,
   * so a resolver given a fake git never starts a real process.
   */
  constructor(git: GitRunner = runGit, gitAsync?: AsyncGitRunner | null) {
    this.git = git;
    this.gitAsync = gitAsync !== undefined ? gitAsync : git === runGit ? runGitAsync : null;
  }

  /** Records what was found for `cwd` elsewhere (a prefetch), unless it is known already. */
  seed(cwd: string, info: ProjectInfo): void {
    const key = pathKey(canonicalPath(cwd));
    if (!this.cache.has(key)) this.cache.set(key, info);
  }

  /** Resolves `cwd` ahead of time without blocking, so a later `resolve` finds it. */
  async prime(cwd: string): Promise<void> {
    if (this.gitAsync === null) return;
    const key = pathKey(canonicalPath(cwd));
    if (this.cache.has(key)) return;
    const info = await projectOfAsync(cwd, this.gitAsync);
    if (!this.cache.has(key)) this.cache.set(key, info);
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
