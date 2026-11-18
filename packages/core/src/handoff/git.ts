// Git, for a handoff packet: the files not yet committed, and the commits made while a
// session ran. The repository may not be one the user trusts, so git runs read-only and
// with everything that could start another program turned off: no file system monitor,
// no pager, no signature checks, no external diff, no prompt, no optional locks. Each
// call has a short timeout and an output cap. Anything that fails gives null, which the
// packet shows as "not available".

import { execFile } from 'node:child_process';
import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gitExecutable } from '../gitexe.ts';
import { pathKey } from '../paths.ts';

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

interface RepoFiles {
  /** The folder that holds `.git`: git's working tree unless a config moves it. */
  top: string;
  /** The git folder the first file belongs to; a relative `core.worktree` is relative to it. */
  gitDir: string;
  /** The config files, and whether each one must exist. */
  files: { file: string; dir: string; required: boolean }[];
}

/** Where a repository's config files are, by reading `.git` upward from `cwd`. */
function configFiles(cwd: string): RepoFiles | null {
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
      return {
        top: dir,
        gitDir: dot,
        files: [
          { file: path.join(dot, 'config'), dir: dot, required: true },
          { file: path.join(dot, 'config.worktree'), dir: dot, required: false },
        ],
      };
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
      return {
        top: dir,
        gitDir,
        files: [
          { file: path.join(common, 'config'), dir: common, required: true },
          { file: path.join(gitDir, 'config.worktree'), dir: gitDir, required: false },
        ],
      };
    }
    const up = path.dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
  return null;
}

/** `core.worktree` (and any other `worktree` key) in a config's text, as written. */
function worktreeValues(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/(?:^|[\s\]])worktree[ \t]*=[ \t]*([^\r\n]*)/gim)) {
    let v = (m[1] ?? '').trim();
    if (v.startsWith('"')) {
      const end = v.indexOf('"', 1);
      v = end === -1 ? v.slice(1) : v.slice(1, end);
    } else {
      v = v.replace(/[ \t]+[#;].*$/, '');
    }
    out.push(v);
  }
  return out;
}

const real = (p: string): string => {
  try {
    return pathKey(realpathSync.native(p));
  } catch {
    return pathKey(path.resolve(p));
  }
};

/**
 * Why a repository's own config can't be trusted to run `git status` and `git log`, or
 * null when it can. A repository someone else made can define a clean filter that runs
 * whenever a modified file is compared, or move its working tree to another folder, whose
 * file names would then be listed. Its config is read as text; nothing is run. It fails
 * closed: a config that can't be found, isn't a plain file, can't be read or is too large
 * is "unsafe", and the packet then says git isn't available.
 */
export function repoConfigRisk(cwd: string): string | null {
  try {
    const repo = configFiles(cwd);
    if (repo === null) return 'no repository found';
    for (const { file, dir, required } of repo.files) {
      let st;
      try {
        st = lstatSync(file);
      } catch (err) {
        if (!required && (err as NodeJS.ErrnoException).code === 'ENOENT') continue; // Normal.
        return 'config unreadable';
      }
      // A link could lead anywhere, a folder or a pipe can't be read as a config.
      if (!st.isFile()) return 'config is not a plain file';
      if (st.size > MAX_CONFIG_BYTES) return 'config too large';
      const text = readFileSync(file, 'utf8');
      if (INCLUDE.test(text)) return 'config includes another file';
      if (RISKY_KEY.test(text)) return 'config names a program to run';
      for (const v of worktreeValues(text))
        if (real(path.resolve(dir, v)) !== real(repo.top)) return 'config moves the working tree';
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

/** What `git status` is asked, the same for a packet and for a prefetch. */
export const STATUS_ARGS: readonly string[] = [
  'status',
  '--porcelain=v1',
  '-z',
  '--untracked-files=normal',
  '--ignore-submodules=all',
];

/** How many of the newest commits a prefetch reads, without knowing yet which are wanted. */
export const RECENT_COMMITS = 200;

/** The log a prefetch runs: the newest commits, with no time window. */
export const RECENT_LOG_ARGS: readonly string[] = [
  'log',
  '-z',
  '--no-decorate',
  '--format=%H%x1f%ct%x1f%s',
  '-n',
  String(RECENT_COMMITS),
  'HEAD',
];

/** Git output asked for before it was known to be needed, so it can run beside other work. */
export interface GitAhead {
  status: Promise<string | null>;
  /** The output of `RECENT_LOG_ARGS`. */
  recent: Promise<string | null>;
}

function inWindow(commits: CommitLine[], from: number, to: number): CommitLine[] {
  return commits
    .filter((c) => c.at >= from - 1000 && c.at <= to + 1000)
    .sort((a, b) => b.at - a.at)
    .slice(0, MAX_COMMITS);
}

/**
 * The newest commits answer for the window when they hold the whole history, or reach back
 * past the window's start; otherwise the commits wanted may be older than any of them.
 */
function recentCovers(all: CommitLine[], from: number): boolean {
  return all.length < RECENT_COMMITS || all.some((c) => c.at < from - 1000);
}

/**
 * The uncommitted files in `cwd`, and up to five commits made between `from` and `to`
 * (ms UTC), newest first. The two calls run at the same time. With `ahead`, output that
 * was asked for earlier is used instead of asking again: the status as it is, and the
 * recent log when it covers the window (otherwise the windowed log is run as usual).
 */
export async function gitState(
  git: AsyncGit,
  cwd: string,
  from: number,
  to: number,
  ahead?: GitAhead,
): Promise<GitState> {
  const windowed = (): Promise<string | null> =>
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
    ]);
  const commitsOf = async (): Promise<CommitLine[] | null> => {
    if (ahead !== undefined) {
      const out = await ahead.recent;
      if (out !== null) {
        const all = parseLog(out);
        if (recentCovers(all, from)) return inWindow(all, from, to);
      }
    }
    const out = await windowed();
    return out === null ? null : inWindow(parseLog(out), from, to);
  };
  const [status, commits] = await Promise.all([
    ahead === undefined ? git(cwd, STATUS_ARGS) : ahead.status,
    commitsOf(),
  ]);
  return { uncommitted: status === null ? null : parseStatus(status), commits };
}
