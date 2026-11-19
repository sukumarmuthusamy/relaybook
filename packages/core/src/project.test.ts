import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { canonicalPath } from './paths.ts';
import {
  oldestRoot,
  projectOf,
  projectOfAsync,
  ProjectResolver,
  type GitRunner,
} from './project.ts';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);

describe('oldestRoot', () => {
  it('picks the oldest root commit, then the smaller hash', () => {
    expect(oldestRoot(`${B} 200\n${A} 100\n`)).toBe(A);
    expect(oldestRoot(`${B} 100\n${A} 100\n`)).toBe(A);
    expect(oldestRoot(`${A} 100`)).toBe(A);
  });

  it('accepts sha-256 hashes and ignores junk', () => {
    const long = 'c'.repeat(64);
    expect(oldestRoot(`junk\n${long} 5\n`)).toBe(long);
    expect(oldestRoot('')).toBeNull();
    expect(oldestRoot('fatal: bad revision')).toBeNull();
  });
});

describe('projectOf with a fake git', () => {
  it('falls back to the path when git finds no repository', () => {
    const info = projectOf('/no/repo', () => null);
    expect(info).toEqual({ id: canonicalPath('/no/repo'), root: null, source: 'path' });
  });

  it('falls back to the repository root when it has no commits', () => {
    const git: GitRunner = (_cwd, args) => (args[0] === 'rev-parse' ? '/repo\n' : null);
    expect(projectOf('/repo/src', git)).toEqual({
      id: canonicalPath('/repo'),
      root: canonicalPath('/repo'),
      source: 'path',
    });
  });

  it('starts no real process when it was given a fake git', async () => {
    let calls = 0;
    const fake: GitRunner = () => {
      calls++;
      return null;
    };
    const r = new ProjectResolver(fake);
    await r.prime('/somewhere/else');
    expect(calls).toBe(0);
    expect(r.resolve('/somewhere/else').source).toBe('path');
    expect(calls).toBe(1);
  });

  it('caches per folder', () => {
    let calls = 0;
    const git: GitRunner = (_cwd, args) => {
      calls++;
      return args[0] === 'rev-parse' ? '/repo\n' : `${A} 1\n`;
    };
    const resolver = new ProjectResolver(git);
    expect(resolver.resolve('/repo').id).toBe(A);
    expect(resolver.resolve('/repo/').id).toBe(A);
    expect(calls).toBe(2);
  });
});

describe('projectOf with real git', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'rb-project-'));
  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.invalid',
    GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
    GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
  };
  const git = (cwd: string, ...args: string[]): string =>
    execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=', ...args], {
      cwd,
      env,
      encoding: 'utf8',
    }).trim();

  it('gives two clones of one repository the same id, from the first commit', () => {
    const origin = path.join(root, 'origin');
    mkdirSync(origin);
    git(origin, 'init', '-q');
    writeFileSync(path.join(origin, 'a.txt'), 'a');
    git(origin, 'add', 'a.txt');
    git(origin, 'commit', '-q', '-m', 'first');
    const first = git(origin, 'rev-parse', 'HEAD');
    writeFileSync(path.join(origin, 'b.txt'), 'b');
    git(origin, 'add', 'b.txt');
    git(origin, 'commit', '-q', '-m', 'second');
    git(root, 'clone', '-q', origin, 'clone');
    mkdirSync(path.join(origin, 'sub'));

    const a = projectOf(path.join(origin, 'sub'));
    const b = projectOf(path.join(root, 'clone'));
    expect(a).toMatchObject({ id: first, source: 'git' });
    expect(b.id).toBe(first);
    expect(a.root).toBe(canonicalPath(origin));
  });

  it('uses the path for a repository with no commits and for a plain folder', () => {
    const empty = path.join(root, 'empty');
    mkdirSync(empty);
    git(empty, 'init', '-q');
    expect(projectOf(empty)).toMatchObject({ id: canonicalPath(empty), source: 'path' });
  });

  it('ignores GIT_ variables in the caller environment', async () => {
    const mk = (name: string, msg: string): string => {
      const d = path.join(root, name);
      mkdirSync(d);
      git(d, 'init', '-q');
      writeFileSync(path.join(d, 'f.txt'), msg);
      git(d, 'add', 'f.txt');
      git(d, 'commit', '-q', '-m', msg);
      return d;
    };
    const one = mk('env-one', 'one');
    const two = mk('env-two', 'two');
    const want = projectOf(one);
    const was = { dir: process.env['GIT_DIR'], count: process.env['GIT_CONFIG_COUNT'] };
    process.env['GIT_DIR'] = path.join(two, '.git');
    try {
      expect(projectOf(one)).toEqual(want);
      expect(await projectOfAsync(one)).toEqual(want);
      expect(want.id).not.toBe(projectOf(two).id);
    } finally {
      if (was.dir === undefined) Reflect.deleteProperty(process.env, 'GIT_DIR');
      else process.env['GIT_DIR'] = was.dir;
    }
  });

  it('uses the path for a folder that no longer exists', () => {
    const gone = path.join(root, 'gone', 'x');
    expect(projectOf(gone)).toEqual({ id: canonicalPath(gone), root: null, source: 'path' });
  });

  it('finds the same project without blocking, from the top folder and from a subfolder', async () => {
    const repo = path.join(root, 'async-repo');
    mkdirSync(path.join(repo, 'src', 'deep'), { recursive: true });
    git(repo, 'init', '-q');
    writeFileSync(path.join(repo, 'a.txt'), 'a');
    git(repo, 'add', 'a.txt');
    git(repo, 'commit', '-q', '-m', 'first');
    const sub = path.join(repo, 'src', 'deep');
    expect(await projectOfAsync(repo)).toEqual(projectOf(repo));
    expect(await projectOfAsync(sub)).toEqual(projectOf(sub));
    expect(await projectOfAsync(sub)).toMatchObject({ source: 'git' });
    const gone = path.join(root, 'gone-async');
    expect(await projectOfAsync(gone)).toEqual(projectOf(gone));
    // A resolver that is primed answers `resolve` from what prime found.
    const r = new ProjectResolver();
    await r.prime(sub);
    expect(r.resolve(sub)).toEqual(projectOf(sub));
  });
});

describe('a repository whose config is not safe to ask', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'rb-project-hostile-'));
  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.invalid',
  };
  const git = (cwd: string, ...args: string[]): string =>
    execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=', ...args], {
      cwd,
      env,
      encoding: 'utf8',
    }).trim();
  /** A path with forward slashes, which git config reads on every system. */
  const fwd = (p: string): string => p.split(path.sep).join('/');
  const make = (name: string, extraConfig: string): string => {
    const repo = path.join(root, name);
    mkdirSync(repo);
    git(repo, 'init', '-q');
    writeFileSync(path.join(repo, 'a.txt'), 'x');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'first');
    appendFileSync(path.join(repo, '.git', 'config'), extraConfig);
    return repo;
  };

  it('is not asked where its top folder is when its config moves the working tree', async () => {
    const outside = path.join(root, 'outside');
    mkdirSync(outside);
    const repo = make('moves', `[core]\n\tworktree = ${fwd(outside)}\n`);
    // Asked, git would answer with the folder outside the repository.
    expect(projectOf(repo)).toEqual({ id: canonicalPath(repo), root: null, source: 'path' });
    expect(await projectOfAsync(repo)).toEqual({
      id: canonicalPath(repo),
      root: null,
      source: 'path',
    });
    expect(new ProjectResolver().resolve(repo).root).toBeNull();
  });

  it('is not asked when its config includes another file or names a program', async () => {
    for (const [name, text] of [
      ['includes', `[include]\n\tpath = ${fwd(path.join(root, 'other.cfg'))}\n`],
      ['program', '[core]\n\tfsmonitor = some-program\n'],
    ] as const) {
      const repo = make(name, text);
      expect(projectOf(repo).source, name).toBe('path');
      expect((await projectOfAsync(repo)).source, name).toBe('path');
    }
  });

  it('is still identified by its first commit when its config is ordinary', () => {
    const repo = make('ordinary', '[user]\n\tname = Someone\n');
    expect(projectOf(repo)).toMatchObject({ source: 'git' });
  });
});
