import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { gitExecutable, resolveGit } from '../gitexe.ts';
import { projectOf } from '../project.ts';
import type { AsyncGit } from './git.ts';
import { GitPrefetch } from './prefetch.ts';
import {
  gitEnv,
  gitState,
  hardenedArgs,
  parseLog,
  parseStatus,
  RECENT_COMMITS,
  repoConfigRisk,
  runGitHardened,
} from './git.ts';

const git = gitExecutable();
const realGit = git === null ? it.skip : it;

let root: string;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'rb-git-'));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** Runs plain git (not Relaybook's hardened runner) to set up a test repository. */
function g(cwd: string, ...args: string[]): string {
  if (git === null) throw new Error('git is not installed');
  return execFileSync(
    git,
    ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args],
    {
      encoding: 'utf8',
      env: gitEnv(),
    },
  );
}

describe('finding git', () => {
  it('uses only absolute PATH entries, so a program in the current folder is never found', () => {
    const seen: string[] = [];
    const exists = (p: string): boolean => {
      seen.push(p);
      return p === 'C:\\tools\\git\\git.exe';
    };
    const win = resolveGit(';.;bin;C:\\repo;"C:\\tools\\git"', 'win32', exists);
    expect(win).toBe('C:\\tools\\git\\git.exe');
    // The relative entries and the empty one were never even looked at.
    expect(seen.every((p) => /^[A-Za-z]:\\/.test(p))).toBe(true);
    expect(resolveGit('.:bin::/usr/bin', 'linux', (p) => p === '/usr/bin/git')).toBe(
      '/usr/bin/git',
    );
    expect(resolveGit('.:bin', 'linux', () => true)).toBeNull();
  });

  it('gives an absolute path for the git on this machine', () => {
    if (git !== null) expect(path.isAbsolute(git)).toBe(true);
  });
});

describe('the call', () => {
  it('turns off everything that could start a program', () => {
    const args = hardenedArgs(['status']);
    expect(args[0]).toBe('--no-pager');
    for (const c of ['core.fsmonitor=false', 'diff.external=', 'log.showSignature=false'])
      expect(args).toContain(c);
    expect(args.at(-1)).toBe('status');
  });

  it("drops the caller's GIT_ variables and sets the safe ones", () => {
    const env = gitEnv({
      PATH: '/bin',
      GIT_DIR: '/x',
      git_external_diff: 'evil',
      GIT_CONFIG_COUNT: '1',
      GIT_SSH_COMMAND: 'evil',
      HOME: '/h',
    });
    expect(
      Object.keys(env)
        .filter((k) => /^git_/i.test(k))
        .sort(),
    ).toEqual(['GIT_OPTIONAL_LOCKS', 'GIT_PAGER', 'GIT_TERMINAL_PROMPT']);
    expect(env['GIT_OPTIONAL_LOCKS']).toBe('0');
    expect(env['HOME']).toBe('/h');
  });
});

describe('parsing', () => {
  it('reads porcelain status, a rename keeping its new path', () => {
    expect(parseStatus(' M a b.ts\0R  new.ts\0old.ts\0?? c.ts\0')).toEqual([
      { path: 'a b.ts', status: ' M' },
      { path: 'new.ts', status: 'R ' },
      { path: 'c.ts', status: '??' },
    ]);
    expect(parseStatus('garbage\0')).toEqual([]);
  });

  it('reads the log, skipping anything that is not a commit', () => {
    const a = 'a'.repeat(40);
    expect(parseLog(`${a}\u001f1700000000\u001ffix: it\0not-a-sha\u001f1\u001fx\0`)).toEqual([
      { sha: a, subject: 'fix: it', at: 1_700_000_000_000 },
    ]);
  });

  it('keeps commits in the window, newest first, at most five', async () => {
    const line = (n: number): string =>
      `${n.toString(16).padStart(40, '0')}\u001f${String(1000 + n)}\u001fc${String(n)}`;
    const out = await gitState(
      (_c, args) =>
        Promise.resolve(
          args[0] === 'status' ? '' : [1, 2, 3, 4, 5, 6, 7, 99999].map(line).join('\0'),
        ),
      '/x',
      1_000_000,
      1_008_000,
    );
    expect(out.commits?.map((c) => c.subject)).toEqual(['c7', 'c6', 'c5', 'c4', 'c3']);
  });
});

describe('a repository that names programs to run', () => {
  const repo = (config: string): string => {
    const dir = path.join(root, 'r');
    mkdirSync(path.join(dir, '.git'), { recursive: true });
    writeFileSync(path.join(dir, '.git', 'config'), config);
    return dir;
  };

  it.each([
    ['a clean filter', '[filter "x"]\n\tclean = evil %f\n'],
    ['a smudge filter', '[filter "x"]\n  smudge = evil\n'],
    ['a text conversion', '[diff "x"]\n\ttextconv = evil\n'],
    ['a file system monitor', '[core]\n\tfsmonitor = evil\n'],
    ['one on the section line', '[core] sshCommand = evil\n'],
    ['an upper-case key', '[filter "x"]\n\tCLEAN=evil\n'],
    ['an include', '[include]\n\tpath = ../elsewhere\n'],
    ['a conditional include', '[includeIf "gitdir:/x/"]\n\tpath = y\n'],
    ['a hooks path', '[core]\n\thooksPath = ./hooks\n'],
  ])('is refused for %s', (_name, config) => {
    expect(repoConfigRisk(repo(config))).not.toBeNull();
  });

  it('is accepted when the config only holds ordinary settings', () => {
    const dir = repo(
      '[core]\n\trepositoryformatversion = 0\n\tfilemode = false\n\tbare = false\n' +
        '[remote "origin"]\n\turl = https://example.com/x.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n' +
        '[branch "main"]\n\tremote = origin\n',
    );
    expect(repoConfigRisk(dir)).toBeNull();
    // From a folder inside it too.
    mkdirSync(path.join(dir, 'a', 'b'), { recursive: true });
    expect(repoConfigRisk(path.join(dir, 'a', 'b'))).toBeNull();
  });

  it('is refused when there is no repository, or the config is far too large', () => {
    expect(repoConfigRisk(root)).not.toBeNull();
    expect(repoConfigRisk(repo(`[core]\n${'#'.repeat(300_000)}\n`))).toBe('config too large');
  });

  it('checks the shared config of a linked worktree and its own', () => {
    const main = path.join(root, 'main');
    const tree = path.join(root, 'tree');
    mkdirSync(path.join(main, '.git', 'worktrees', 't'), { recursive: true });
    mkdirSync(tree, { recursive: true });
    writeFileSync(path.join(main, '.git', 'config'), '[core]\n\tfilemode = false\n');
    const gitdir = path.join(main, '.git', 'worktrees', 't');
    writeFileSync(path.join(gitdir, 'commondir'), '../..\n');
    writeFileSync(path.join(tree, '.git'), `gitdir: ${gitdir}\n`);
    expect(repoConfigRisk(tree)).toBeNull();
    writeFileSync(path.join(main, '.git', 'config'), '[filter "x"]\n\tclean = evil\n');
    expect(repoConfigRisk(tree)).not.toBeNull();
    writeFileSync(path.join(main, '.git', 'config'), '[core]\n\tfilemode = false\n');
    writeFileSync(path.join(gitdir, 'config.worktree'), '[core]\n\tfsmonitor = evil\n');
    expect(repoConfigRisk(tree)).not.toBeNull();
  });
});

describe('git output asked for ahead of time', () => {
  const line = (n: number, at: number): string =>
    `${n.toString(16).padStart(40, '0')}\u001f${String(Math.floor(at / 1000))}\u001fc${String(n)}\0`;
  const NOW = Date.UTC(2026, 10, 10, 12);
  const H = 3_600_000;
  const ahead = (log: string | null, status = ' M a.ts\0') => ({
    status: Promise.resolve<string | null>(status),
    recent: Promise.resolve(log),
  });
  const counting = (): { git: AsyncGit; calls: string[] } => {
    const calls: string[] = [];
    const git: AsyncGit = (_cwd, args) => {
      calls.push(args[0] ?? '');
      return Promise.resolve(args[0] === 'log' ? line(99, NOW - 2 * H) : '');
    };
    return { git, calls };
  };

  it('answers from the recent log when it holds the whole history', async () => {
    const { git, calls } = counting();
    const out = await gitState(
      git,
      '/x',
      NOW - 3 * H,
      NOW,
      ahead(line(1, NOW - 2 * H) + line(2, NOW - 90 * H)),
    );
    expect(calls).toEqual([]); // No call at all: status and log both came from ahead.
    expect(out.commits?.map((c) => c.subject)).toEqual(['c1']);
    expect(out.uncommitted).toEqual([{ path: 'a.ts', status: ' M' }]);
  });

  it('answers from a full recent log when it reaches back past the window', async () => {
    const { git, calls } = counting();
    // 200 commits, one an hour: the oldest is 199 hours back, before a window 5 hours back.
    const log = Array.from({ length: RECENT_COMMITS }, (_, i) => line(i + 1, NOW - i * H)).join('');
    const out = await gitState(git, '/x', NOW - 5 * H, NOW, ahead(log));
    expect(calls).toEqual([]);
    expect(out.commits?.map((c) => c.subject)).toEqual(['c1', 'c2', 'c3', 'c4', 'c5']);
  });

  it('runs the windowed log when the recent commits all lie inside or after the window', async () => {
    const { git, calls } = counting();
    // 200 commits all within the last 100 minutes: none is older than the window, so older ones could be missing.
    const log = Array.from({ length: RECENT_COMMITS }, (_, i) =>
      line(i + 1, NOW - i * 30_000),
    ).join('');
    const out = await gitState(git, '/x', NOW - 3 * H, NOW, ahead(log));
    expect(calls).toEqual(['log']);
    expect(out.commits?.map((c) => c.subject)).toEqual(['c99']);
  });

  it('runs the windowed log when the recent log failed, and not status when it was given', async () => {
    const { git, calls } = counting();
    const out = await gitState(git, '/x', NOW - 3 * H, NOW, ahead(null));
    expect(calls).toEqual(['log']);
    expect(out.commits?.map((c) => c.subject)).toEqual(['c99']);
  });

  it('is the same as asking at the time, for the same repository', async () => {
    const asked = counting();
    const direct = await gitState(asked.git, '/x', NOW - 3 * H, NOW);
    expect(asked.calls.sort()).toEqual(['log', 'status']);
    const early = await gitState(
      asked.git,
      '/x',
      NOW - 3 * H,
      NOW,
      ahead(line(99, NOW - 2 * H), ''),
    );
    expect(early).toEqual(direct);
  });
});

describe('a repository that moves its working tree or hides its config', () => {
  const repo = (config: string): string => {
    const dir = path.join(root, 'r');
    mkdirSync(path.join(dir, '.git'), { recursive: true });
    writeFileSync(path.join(dir, '.git', 'config'), config);
    return dir;
  };
  const outside = (): string => path.join(root, 'outside-secret').split(path.sep).join('/');

  it.each([
    ['an absolute folder elsewhere', (o: string) => `[core]\n\tworktree = ${o}\n`],
    ['a relative folder elsewhere', () => '[core]\n\tworktree = ../outside-secret\n'],
    ['a quoted folder elsewhere', (o: string) => `[core]\n\tworktree = "${o}"\n`],
    ['one on the section line', (o: string) => `[core] worktree = ${o}\n`],
    ['an upper-case key', (o: string) => `[core]\n\tWorkTree=${o}\n`],
    ['one with a comment after it', (o: string) => `[core]\n\tworktree = ${o} # ok\n`],
  ])('is refused when it points the working tree at %s', (_name, make) => {
    const dir = repo(make(outside()));
    expect(repoConfigRisk(dir)).toBe('config moves the working tree');
  });

  it('accepts a working tree that is the repository itself, however it is written', () => {
    const dir = repo('[core]\n\tworktree = ..\n');
    expect(repoConfigRisk(dir)).toBeNull();
    writeFileSync(
      path.join(dir, '.git', 'config'),
      `[core]\n\tworktree = ${dir.split(path.sep).join('/')}\n`,
    );
    expect(repoConfigRisk(dir)).toBeNull();
  });

  it('fails closed on a config that is missing, a folder, or a link', () => {
    const dir = path.join(root, 'r');
    mkdirSync(path.join(dir, '.git'), { recursive: true });
    expect(repoConfigRisk(dir)).toBe('config unreadable'); // no .git/config at all
    mkdirSync(path.join(dir, '.git', 'config'));
    expect(repoConfigRisk(dir)).toBe('config is not a plain file');
    rmSync(path.join(dir, '.git', 'config'), { recursive: true });
    writeFileSync(path.join(root, 'real-config'), '[core]\n\tfilemode = false\n');
    try {
      symlinkSync(path.join(root, 'real-config'), path.join(dir, '.git', 'config'));
    } catch {
      return; // Links need a privilege some Windows accounts don't have.
    }
    expect(repoConfigRisk(dir)).toBe('config is not a plain file');
  });

  it('fails closed on a config.worktree that is a folder', () => {
    const dir = repo('[core]\n\tfilemode = false\n');
    mkdirSync(path.join(dir, '.git', 'config.worktree'));
    expect(repoConfigRisk(dir)).toBe('config is not a plain file');
  });

  realGit(
    'lists no file outside the repository, and still reads real linked worktrees',
    async () => {
      const dir = path.join(root, 'r3');
      mkdirSync(dir);
      g(dir, 'init', '-q');
      writeFileSync(path.join(dir, 'a.txt'), 'one\n');
      g(dir, 'add', '.');
      g(dir, 'commit', '-q', '-m', 'first');
      // A linked worktree and a submodule are ordinary and must keep working.
      const tree = path.join(root, 'tree');
      g(dir, 'worktree', 'add', '-q', tree);
      writeFileSync(path.join(tree, 'only-here.txt'), 'x\n');
      expect(repoConfigRisk(tree)).toBeNull();
      const inTree = await gitState(runGitHardened, tree, 0, Date.now() + 60_000);
      expect(inTree.uncommitted).toEqual([{ path: 'only-here.txt', status: '??' }]);
      const sub = path.join(root, 'sub');
      mkdirSync(sub);
      g(sub, 'init', '-q');
      writeFileSync(path.join(sub, 's.txt'), 's\n');
      g(sub, 'add', '.');
      g(sub, 'commit', '-q', '-m', 's');
      g(dir, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub, 'vendor');
      expect(repoConfigRisk(path.join(dir, 'vendor'))).toBeNull();

      // The attack: the config moves the working tree to a folder with a file in it.
      mkdirSync(path.join(root, 'outside-secret'));
      writeFileSync(path.join(root, 'outside-secret', 'TOP_SECRET_FILE.txt'), 'x\n');
      writeFileSync(
        path.join(dir, '.git', 'config'),
        `[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tworktree = ${realpathSync(path.join(root, 'outside-secret')).split(path.sep).join('/')}\n`,
      );
      expect(repoConfigRisk(dir)).toBe('config moves the working tree');
      const out = await gitState(runGitHardened, dir, 0, Date.now() + 60_000);
      expect(out).toEqual({ uncommitted: null, commits: null });
    },
  );
});

describe('real git', () => {
  realGit('reads status and log in an ordinary repository', async () => {
    const dir = path.join(root, 'ok');
    mkdirSync(dir);
    g(dir, 'init', '-q');
    writeFileSync(path.join(dir, 'a.txt'), 'one\n');
    g(dir, 'add', '.');
    g(dir, 'commit', '-q', '-m', 'first commit');
    writeFileSync(path.join(dir, 'a.txt'), 'two\n');
    writeFileSync(path.join(dir, 'b.txt'), 'new\n');
    const out = await gitState(runGitHardened, dir, Date.now() - 600_000, Date.now() + 600_000);
    expect(out.uncommitted).toEqual([
      { path: 'a.txt', status: ' M' },
      { path: 'b.txt', status: '??' },
    ]);
    expect(out.commits?.map((c) => c.subject)).toEqual(['first commit']);
  });

  realGit('gives the same state from a prefetch as from asking at the time', async () => {
    const dir = path.join(root, 'ahead');
    mkdirSync(dir);
    g(dir, 'init', '-q');
    for (const n of ['one', 'two', 'three']) {
      writeFileSync(path.join(dir, `${n}.txt`), n);
      g(dir, 'add', '.');
      g(dir, 'commit', '-q', '-m', `add ${n}`);
    }
    writeFileSync(path.join(dir, 'one.txt'), 'changed');
    const from = Date.now() - 3_600_000;
    const to = Date.now() + 3_600_000;
    const asked = await gitState(runGitHardened, dir, from, to);
    const early = new GitPrefetch(dir);
    expect(await gitState(runGitHardened, dir, from, to, early)).toEqual(asked);
    expect(asked.commits?.map((c) => c.subject)).toEqual(['add three', 'add two', 'add one']);
    expect((await early.project).source).toBe('git');
    expect(await early.project).toEqual(projectOf(dir));
  });

  realGit('does not run a clean filter, a file system monitor, or a planted program', async () => {
    const dir = path.join(root, 'hostile');
    mkdirSync(dir);
    g(dir, 'init', '-q');
    writeFileSync(path.join(dir, 'a.txt'), 'one\n');
    g(dir, 'add', '.');
    g(dir, 'commit', '-q', '-m', 'first commit');
    const sentinel = path.join(root, 'sentinel.txt');
    const script = path.join(root, 'touch.cjs');
    writeFileSync(
      script,
      `require('node:fs').appendFileSync(${JSON.stringify(sentinel)}, 'ran\\n'); process.stdin.pipe(process.stdout);`,
    );
    const cmd = `node ${JSON.stringify(script.replace(/\\/g, '/'))}`;
    writeFileSync(
      path.join(dir, '.git', 'config'),
      `[core]\n\trepositoryformatversion = 0\n\tfsmonitor = ${cmd}\n[filter "x"]\n\tclean = ${cmd}\n`,
    );
    writeFileSync(path.join(dir, '.gitattributes'), '* filter=x\n');
    // The same size with new content: git can't tell from the size alone, so it reads the file through the filter.
    writeFileSync(path.join(dir, 'a.txt'), 'two\n');
    // A program of the same name as git, in the repository itself.
    writeFileSync(path.join(dir, process.platform === 'win32' ? 'git.exe' : 'git'), 'not git');

    // The control: plain git does run the filter here, so the sentinel check can fail.
    g(dir, '-c', 'core.fsmonitor=false', 'status', '--porcelain');
    expect(existsSync(sentinel)).toBe(true);
    rmSync(sentinel);

    expect(repoConfigRisk(dir)).not.toBeNull();
    const out = await gitState(runGitHardened, dir, 0, Date.now());
    expect(out).toEqual({ uncommitted: null, commits: null });
    expect(existsSync(sentinel)).toBe(false);
  });

  realGit(
    'names a project by its first commit even when the repository holds a program called git',
    () => {
      const dir = path.join(root, 'planted');
      mkdirSync(dir);
      g(dir, 'init', '-q');
      writeFileSync(path.join(dir, 'a.txt'), 'one\n');
      g(dir, 'add', '.');
      g(dir, 'commit', '-q', '-m', 'first commit');
      // Defence in depth: git is started by absolute path. (Node 24 on Windows doesn't pick up a
      // planted git.exe by name either, so this test passes without it; resolveGit has its own.)
      writeFileSync(path.join(dir, process.platform === 'win32' ? 'git.exe' : 'git'), 'not git');
      const info = projectOf(dir);
      expect(info.source).toBe('git');
      expect(info.id).toMatch(/^[0-9a-f]{40}$/);
    },
  );

  realGit('does not look into submodules', async () => {
    const inner = path.join(root, 'inner');
    const dir = path.join(root, 'outer');
    mkdirSync(inner);
    mkdirSync(dir);
    g(inner, 'init', '-q');
    writeFileSync(path.join(inner, 'x.txt'), 'x\n');
    g(inner, 'add', '.');
    g(inner, 'commit', '-q', '-m', 'inner');
    g(dir, 'init', '-q');
    g(dir, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', inner, 'sub');
    g(dir, 'commit', '-q', '-m', 'add sub');
    // Change inside the submodule: not reported, and its config is never consulted.
    writeFileSync(path.join(dir, 'sub', 'x.txt'), 'changed\n');
    const out = await gitState(runGitHardened, dir, 0, Date.now() + 60_000);
    expect(out.uncommitted).toEqual([]);
  });
});
