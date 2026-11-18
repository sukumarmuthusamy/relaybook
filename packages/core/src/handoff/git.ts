// Git, for a handoff packet: the files not yet committed, and the commits made while a
// session ran. The repository may not be one the user trusts, so git runs read-only and
// with everything that could start another program turned off: no file system monitor,
// no pager, no signature checks, no external diff, no prompt, no optional locks. Each
// call has a short timeout and an output cap. Anything that fails gives null, which the
// packet shows as "not available".

import { execFile } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gitExecutable } from '../gitexe.ts';

/** Runs git with these arguments in `cwd`. Resolves to its stdout, or null on any failure. */
export type AsyncGit = (cwd: string, args: readonly string[]) => Promise<string | null>;

export const GIT_TIMEOUT_MS = 1_000;
/** The most output read from one git call. More than this counts as a failure. */
export const GIT_MAX_BYTES = 256 * 1024;

/** Settings given on every call, ahead of the repository's own. */
export const GIT_SAFE_CONFIG: readonly string[] = [
  'core.fsmonitor=false',
  'core.untrackedCache=false',
  'core.pager=cat',
  'diff.external=',
  'log.showSignature=false',
  'color.ui=false',
];

export function hardenedArgs(args: readonly string[]): string[] {
  return ['--no-pager', ...GIT_SAFE_CONFIG.flatMap((c) => ['-c', c]), ...args];
}

/** The environment for git: the caller's, minus what could start a program or prompt. */
export function gitEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) {
    if (/^GIT_/i.test(k)) continue;
    env[k] = v;
  }
  return {
    ...env,
    GIT_OPTIONAL_LOCKS: '0',
    GIT_TERMINAL_PROMPT: '0',
    GIT_PAGER: 'cat',
    PAGER: 'cat',
  };
}

const MAX_CONFIG_BYTES = 256 * 1024;
const MAX_WALK = 64;

/**
 * Keys that name a program git would run. `core.fsmonitor` and `diff.external` are turned
 * off on the command line, but a clean or smudge filter, a text conversion or a program
 * for ssh, a proxy, an editor, a pager or a credential or ask-pass helper can't all be.
 */
const RISKY_KEY =
  /(?:^|[\s\]])(?:fsmonitor|sshcommand|gitproxy|textconv|clean|smudge|process|command|external|askpass|pager|editor|hookspath|program|helper|driver|cmd)\s*(?:=|$)/im;
/** An include can bring in a file that isn't scanned, so a config with one isn't trusted. */
const INCLUDE = /^\s*\[\s*include(?:if)?\b/im;

/** Where a repository's config files are, by reading `.git` upward from `cwd`. */
function configFiles(cwd: string): string[] | null {
  let dir = path.resolve(cwd);
  for (let i = 0; i < MAX_WALK; i++) {
    const dot = path.join(dir, '.git');
    let st;
    try {
      st = statSync(dot);
    } catch {
      st = null;
    }
    if (st?.isDirectory() === true)
      return [path.join(dot, 'config'), path.join(dot, 'config.worktree')];
    if (st?.isFile() === true) {
      // A linked worktree or a submodule: `gitdir: <path>`, with the shared config one up.
      const m = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dot, 'utf8').slice(0, 4096));
      if (m?.[1] === undefined) return null;
      const gitDir = path.resolve(dir, m[1]);
      let common = gitDir;
      try {
        const c = readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim();
        if (c !== '') common = path.resolve(gitDir, c);
      } catch {
        // No commondir: the git folder holds the config itself.
      }
      return [path.join(common, 'config'), path.join(gitDir, 'config.worktree')];
    }
    const up = path.dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
  return null;
}

/**
 * Why a repository's own config can't be trusted to run `git status` and `git log`, or
 * null when it can. A repository someone else made can define a clean filter that runs
 * whenever a modified file is compared. Its config is read as text; nothing is run.
 * A repository that can't be found or read, or a config that is too large, is "unsafe":
 * the packet then says git isn't available.
 */
export function repoConfigRisk(cwd: string): string | null {
  try {
    const files = configFiles(cwd);
    if (files === null) return 'no repository found';
    for (const f of files) {
      let text: string;
      try {
        if (statSync(f).size > MAX_CONFIG_BYTES) return 'config too large';
        text = readFileSync(f, 'utf8');
      } catch {
        continue; // A missing config.worktree is normal.
      }
      if (INCLUDE.test(text)) return 'config includes another file';
      if (RISKY_KEY.test(text)) return 'config names a program to run';
    }
    return null;
  } catch {
    return 'config unreadable';
  }
}

export const runGitHardened: AsyncGit = (cwd, args) =>
  new Promise((resolve) => {
    try {
      const exe = gitExecutable();
      if (exe === null || repoConfigRisk(cwd) !== null) {
        resolve(null);
        return;
      }
      execFile(
        exe,
        ['-C', cwd, ...hardenedArgs(args)],
        {
          // Not the repository: nothing in it can be picked up as a program to start.
          cwd: tmpdir(),
          encoding: 'utf8',
          timeout: GIT_TIMEOUT_MS,
          maxBuffer: GIT_MAX_BYTES,
          windowsHide: true,
          env: gitEnv(),
        },
        (err, stdout) => {
          resolve(err === null ? stdout : null);
        },
      );
    } catch {
      resolve(null);
    }
  });

export interface Uncommitted {
  /** Repository-relative, with forward slashes, as git prints it. */
  path: string;
  /** The two status letters, such as ` M`, `A ` or `??`. */
  status: string;
}

/** Parses `git status --porcelain=v1 -z`. A rename keeps its new path. */
export function parseStatus(out: string): Uncommitted[] {
  const parts = out.split('\0');
  const files: Uncommitted[] = [];
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i] ?? '';
    if (entry.length < 4 || entry[2] !== ' ') continue;
    const status = entry.slice(0, 2);
    files.push({ path: entry.slice(3), status });
    // A rename or copy is followed by the old path.
    if (status.includes('R') || status.includes('C')) i++;
  }
  return files;
}

export interface CommitLine {
  sha: string;
  subject: string;
  /** Commit time, ms UTC. */
  at: number;
}

const FIELD = '\u001f';

/** Parses `git log -z --format=%H%x1f%ct%x1f%s`. */
export function parseLog(out: string): CommitLine[] {
  const commits: CommitLine[] = [];
  for (const record of out.split('\0')) {
    const [sha, ct, subject] = record.trim().split(FIELD);
    if (sha === undefined || !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(sha)) continue;
    const at = Number(ct) * 1000;
    if (!Number.isFinite(at)) continue;
    commits.push({ sha, subject: subject ?? '', at });
  }
  return commits;
}

/** Commits shown in a packet at most. */
export const MAX_COMMITS = 5;

export interface GitState {
  uncommitted: Uncommitted[] | null;
  commits: CommitLine[] | null;
}

/**
 * The uncommitted files in `cwd`, and up to five commits made between `from` and `to`
 * (ms UTC), newest first. The two calls run at the same time.
 */
export async function gitState(
  git: AsyncGit,
  cwd: string,
  from: number,
  to: number,
): Promise<GitState> {
  const [status, log] = await Promise.all([
    git(cwd, [
      'status',
      '--porcelain=v1',
      '-z',
      '--untracked-files=normal',
      '--ignore-submodules=all',
    ]),
    git(cwd, [
      'log',
      '-z',
      '--no-decorate',
      '--format=%H%x1f%ct%x1f%s',
      `--since=${new Date(from).toISOString()}`,
      `--until=${new Date(to).toISOString()}`,
      '-n',
      String(MAX_COMMITS * 4),
      'HEAD',
    ]),
  ]);
  return {
    uncommitted: status === null ? null : parseStatus(status),
    commits:
      log === null
        ? null
        : parseLog(log)
            .filter((c) => c.at >= from - 1000 && c.at <= to + 1000)
            .sort((a, b) => b.at - a.at)
            .slice(0, MAX_COMMITS),
  };
}
