// The pre-commit hook from docs/rules-sync.md, run by real git in a throwaway repository.
// The snippet is read out of the doc, so the text a reader copies is the text under test.

import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// Each case starts several git and Node processes; on a loaded Windows machine that is slow.
vi.setConfig({ testTimeout: 120_000 });

const SRC_BIN = path.join(import.meta.dirname, '..', 'bin.ts');
// The built command, run the way a user runs it. It is tested when a build exists, as the
// hook entry is: `npm run build` first, then `npm test`.
const DIST_BIN = path.join(import.meta.dirname, '..', '..', 'dist', 'bin.js');
type Entry = 'source' | 'built';
const ENTRIES: Entry[] = ['source', 'built'];
const argvFor = (entry: Entry, args: string[]): string[] =>
  entry === 'source' ? ['--conditions=source', SRC_BIN, ...args] : [DIST_BIN, ...args];
const DOC = path.join(import.meta.dirname, '..', '..', '..', '..', 'docs', 'rules-sync.md');
const posix = (p: string): string => p.replaceAll('\\', '/');

/** The first `sh` block under the "As a git pre-commit hook" heading of the doc. */
function hookFromDoc(doc: string): string {
  const at = doc.indexOf('### As a git pre-commit hook');
  if (at < 0) throw new Error('the doc has no pre-commit heading');
  const open = doc.indexOf('```sh\n', at);
  const close = doc.indexOf('\n```', open + 1);
  if (open < 0 || close < 0) throw new Error('the doc has no sh block under the heading');
  return doc.slice(open + '```sh\n'.length, close + 1);
}

interface Result {
  code: number | null;
  out: string;
  err: string;
}

let top = '';
const shims: Record<Entry, string> = { source: '', built: '' };
let hook = '';

beforeAll(() => {
  top = mkdtempSync(path.join(tmpdir(), 'rb-precommit-'));
  // A `relaybook` the hook's shell can find on PATH, for each way of running it.
  for (const entry of ENTRIES) {
    shims[entry] = path.join(top, `shims-${entry}`);
    mkdirSync(shims[entry]);
    const argv = argvFor(entry, []).map((a) => `"${posix(a)}"`);
    const shim = path.join(shims[entry], 'relaybook');
    writeFileSync(shim, `#!/bin/sh\nexec "${posix(process.execPath)}" ${argv.join(' ')} "$@"\n`);
    chmodSync(shim, 0o755);
  }
  hook = hookFromDoc(readFileSync(DOC, 'utf8'));
});

afterAll(() => {
  rmSync(top, { recursive: true, force: true });
});

class Repo {
  readonly dir: string;
  readonly work: string;
  readonly home: string;
  readonly env: NodeJS.ProcessEnv;
  readonly entry: Entry;

  constructor(name: string, entry: Entry) {
    this.entry = entry;
    this.dir = path.join(top, `${entry}-${name}`);
    this.work = path.join(this.dir, 'work');
    this.home = path.join(this.dir, 'home');
    mkdirSync(this.work, { recursive: true });
    const empty = path.join(this.dir, 'gitconfig');
    writeFileSync(empty, '');
    this.env = {
      ...process.env,
      RELAYBOOK_HOME: this.home,
      HOME: path.join(this.dir, 'user'),
      USERPROFILE: path.join(this.dir, 'user'),
      NO_COLOR: '1',
      GIT_CONFIG_GLOBAL: empty,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
      PATH: `${shims[entry]}${path.delimiter}${process.env['PATH'] ?? ''}`,
    };
  }

  git(...args: string[]): Result {
    return this.spawn('git', args);
  }

  relaybook(...args: string[]): Result {
    return this.spawn(process.execPath, argvFor(this.entry, args));
  }

  private spawn(cmd: string, args: string[], env: NodeJS.ProcessEnv = this.env): Result {
    const r = spawnSync(cmd, args, { cwd: this.work, env, encoding: 'utf8', timeout: 60_000 });
    return { code: r.status, out: r.stdout, err: r.stderr };
  }

  write(rel: string, text: string): void {
    const file = path.join(this.work, ...rel.split('/'));
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text);
  }

  read(rel: string): string {
    return readFileSync(path.join(this.work, ...rel.split('/')), 'utf8');
  }

  /** Edits the managed text in a tool file, the way a person would. */
  handEdit(rel: string): void {
    this.write(rel, this.read(rel).replace('Run the tests.', 'Run the tests, then the linter.'));
  }

  /** `git init`, a first commit, and the hook from the doc. */
  start(options: { odd: boolean }): void {
    const g = (...a: string[]): void => {
      const r = this.git(...a);
      if (r.code !== 0) throw new Error(`git ${a.join(' ')}: ${r.err}`);
    };
    g('init', '-q', '-b', 'main');
    g('config', 'user.name', 'Test User');
    g('config', 'user.email', 'test@users.noreply.example');
    g('config', 'commit.gpgsign', 'false');
    let hooks = path.join(this.work, '.git', 'hooks');
    if (options.odd) {
      // A repository the handoff code would refuse to run git in: a hooks path of its own and
      // a Git LFS style filter. `rules check` must not care, because it starts no git.
      hooks = path.join(this.work, '.githooks');
      mkdirSync(hooks);
      g('config', 'core.hooksPath', '.githooks');
      g('config', 'filter.lfs.clean', 'git-lfs clean -- %f');
      g('config', 'filter.lfs.smudge', 'git-lfs smudge -- %f');
      g('config', 'filter.lfs.process', 'git-lfs filter-process');
      g('config', 'filter.lfs.required', 'true');
    }
    this.write('README.md', '# Project\n');
    g('add', 'README.md');
    g('commit', '-q', '-m', 'chore: start');
    const file = path.join(hooks, 'pre-commit');
    writeFileSync(file, `#!/bin/sh\n${hook}`);
    chmodSync(file, 0o755);
  }

  /** Writes the source, syncs both tools and commits the three files. */
  synced(): void {
    expect(this.relaybook('rules', 'init').code).toBe(0);
    this.write(
      '.relaybook/rules.md',
      '---\ntargets: [claude-code, codex]\n---\n# Rules\n\nRun the tests.\n',
    );
    this.write('CLAUDE.md', '# Notes\n');
    expect(this.relaybook('rules', 'sync', '--write').code).toBe(0);
    expect(this.git('add', '.relaybook/rules.md', 'CLAUDE.md', 'AGENTS.md').code).toBe(0);
    const r = this.git('commit', '-q', '-m', 'docs: add rules');
    expect(r.err).toContain('CLAUDE.md: in sync');
    expect(r.code).toBe(0);
  }

  /** Changes the source and syncs the tool files, leaving everything unstaged. */
  changeSource(): void {
    this.write(
      '.relaybook/rules.md',
      '---\ntargets: [claude-code, codex]\n---\n# Rules\n\nRun the tests.\nUse strict mode.\n',
    );
    expect(this.relaybook('rules', 'sync', '--write').code).toBe(0);
  }

  commitCount(): number {
    return Number(this.git('rev-list', '--count', 'HEAD').out.trim());
  }
}

for (const entry of ENTRIES) {
  (entry === 'built' ? describe.runIf(existsSync(DIST_BIN)) : describe)(
    `with the ${entry} command`,
    () => {
      describe.each([
        ['an ordinary repository', false],
        ['a repository with core.hooksPath and an LFS style filter', true],
      ])('the pre-commit hook in %s', (_name, odd) => {
        const make = (): Repo => {
          const repo = new Repo(odd ? 'odd' : 'plain', entry);
          repo.start({ odd });
          return repo;
        };
        const clean = (repo: Repo): void => {
          rmSync(repo.dir, { recursive: true, force: true });
        };

        it('lets a synced and staged commit through', () => {
          const repo = make();
          try {
            repo.synced();
            expect(repo.commitCount()).toBe(2);
          } finally {
            clean(repo);
          }
        });

        it('stops a commit when a tool file was edited by hand', () => {
          const repo = make();
          try {
            repo.synced();
            repo.handEdit('CLAUDE.md');
            expect(repo.git('add', 'CLAUDE.md').code).toBe(0);
            const r = repo.git('commit', '-q', '-m', 'docs: edit');
            expect(r.code).not.toBe(0);
            expect(r.out + r.err).toContain('edited by hand');
            expect(repo.commitCount()).toBe(2);
          } finally {
            clean(repo);
          }
        });

        it('stops a commit when the files are synced but not staged', () => {
          const repo = make();
          try {
            repo.synced();
            repo.changeSource();
            repo.write('notes.txt', 'unrelated\n');
            expect(repo.git('add', 'notes.txt').code).toBe(0);
            const r = repo.git('commit', '-q', '-m', 'chore: notes');
            expect(r.code).not.toBe(0);
            expect(r.out + r.err).toContain('Stage the rules files: git add');
            expect(repo.commitCount()).toBe(2);
          } finally {
            clean(repo);
          }
        });

        it('stops a commit when a tool file is new and untracked', () => {
          const repo = make();
          try {
            expect(repo.relaybook('rules', 'init').code).toBe(0);
            repo.write(
              '.relaybook/rules.md',
              '---\ntargets: [claude-code, codex]\n---\n# Rules\n\nRun the tests.\n',
            );
            expect(repo.relaybook('rules', 'sync', '--write').code).toBe(0);
            expect(repo.git('add', '.relaybook/rules.md', 'CLAUDE.md').code).toBe(0);
            const r = repo.git('commit', '-q', '-m', 'docs: add rules');
            expect(r.code).not.toBe(0);
            expect(r.out + r.err).toContain('Add the new rules files: git add AGENTS.md');
            expect(repo.commitCount()).toBe(1);
          } finally {
            clean(repo);
          }
        });

        it('treats `git commit -a` as staging the changed files', () => {
          const repo = make();
          try {
            repo.synced();
            repo.changeSource();
            const r = repo.git('commit', '-q', '-a', '-m', 'docs: strict mode');

            expect(r.code).toBe(0);
            expect(repo.commitCount()).toBe(3);
          } finally {
            clean(repo);
          }
        });

        it('treats `git commit <paths>` as staging only those paths', () => {
          const repo = make();
          try {
            repo.synced();
            repo.changeSource();
            // AGENTS.md changed too and isn't in the commit, so the commit has to be refused.
            const partial = repo.git('commit', '-q', '-m', 'docs: partial', '--', 'CLAUDE.md');
            expect(partial.code).not.toBe(0);
            expect(partial.out + partial.err).toContain('Stage the rules files: git add');
            expect(repo.commitCount()).toBe(2);
            const all = repo.git(
              'commit',
              '-q',
              '-m',
              'docs: strict mode',
              '--',
              '.relaybook/rules.md',
              'CLAUDE.md',
              'AGENTS.md',
            );

            expect(all.code).toBe(0);
            expect(repo.commitCount()).toBe(3);
          } finally {
            clean(repo);
          }
        });
      });

      describe('rules next to the review folder', () => {
        it('works next to the review folder Relaybook keeps in .relaybook/local', () => {
          const repo = new Repo('coexist', entry);
          repo.start({ odd: false });
          try {
            repo.synced();
            const asked = repo.relaybook('review', 'request', '--to', 'codex');
            expect(asked.code).toBe(0);
            const local = path.join(repo.work, '.relaybook', 'local');
            const before = readdirSync(local).sort();
            expect(before).toContain('.gitignore');
            expect(before.some((f) => f.startsWith('REVIEW-'))).toBe(true);
            repo.changeSource();
            expect(repo.relaybook('rules', 'check').code).toBe(0);
            expect(readdirSync(local).sort()).toEqual(before);
            expect(repo.git('status', '--porcelain', '--', '.relaybook/local').out).toBe('');
            const r = repo.git('commit', '-q', '-a', '-m', 'docs: strict mode');

            expect(r.code).toBe(0);
          } finally {
            rmSync(repo.dir, { recursive: true, force: true });
          }
        });
      });

      describe('rules check without git', () => {
        it('needs no git on PATH and creates no data folder', () => {
          const repo = new Repo('nogit', entry);
          try {
            repo.start({ odd: false });
            repo.synced();
            rmSync(repo.home, { recursive: true, force: true });
            // PATH holds only the folder of this Node, so no `git` can be started.
            const env = { ...repo.env, PATH: path.dirname(process.execPath) };
            const r = spawnSync(process.execPath, argvFor(entry, ['rules', 'check']), {
              cwd: repo.work,
              env,
              encoding: 'utf8',
              timeout: 60_000,
            });
            expect(r.status).toBe(0);
            expect(r.stdout).toContain('CLAUDE.md: in sync');
            expect(existsSync(repo.home)).toBe(false);
          } finally {
            rmSync(repo.dir, { recursive: true, force: true });
          }
        });
      });
    },
  );
}

describe('the pre-commit snippet in the doc', () => {
  it('is the hook these tests run', () => {
    expect(hook).toContain('relaybook rules check || exit 1');
    expect(hook).toContain('git diff --quiet -- $paths');
    expect(hook).toContain('git ls-files --others --exclude-standard -- $paths');
    expect(hook.split('\n')[0]).toBe('#!/bin/sh');
  });
});
