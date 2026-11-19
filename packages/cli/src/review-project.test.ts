// The project a review is filed under. A record filed under a path because git ran out of
// time would sit where later lookups, which do get the commit, never look.

import type { GitRunner } from '@relaybook/core';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createContext, reviewProject } from './context.ts';
import type { Io } from './io.ts';
import { EXIT } from './io.ts';
import { main } from './main.ts';

const COMMIT = 'c'.repeat(40);

let root: string;
let env: NodeJS.ProcessEnv;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'rb-review-project-'));
  env = {
    RELAYBOOK_HOME: path.join(root, 'home'),
    CLAUDE_CONFIG_DIR: path.join(root, 'claude'),
    CODEX_HOME: path.join(root, 'codex'),
    HOME: path.join(root, 'user'),
    USERPROFILE: path.join(root, 'user'),
    NO_COLOR: '1',
    PATH: process.env['PATH'] ?? '',
    SYSTEMROOT: process.env['SYSTEMROOT'] ?? '',
  };
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const ioAt = (cwd: string, sink = { out: '', err: '' }): Io => ({
  out: (t) => (sink.out += t),
  err: (t) => (sink.err += t),
  env,
  cwd,
  tty: false,
  now: () => Date.UTC(2026, 10, 18),
});

/** A folder inside a git checkout (it has a .git entry), without running git. */
function checkout(name: string): string {
  const dir = path.join(root, name);
  mkdirSync(path.join(dir, '.git'), { recursive: true });
  return dir;
}

const answers: GitRunner = (_cwd, args) =>
  args[0] === 'rev-parse' ? `${root}\n` : `${COMMIT} 1\n`;
const silent: GitRunner = () => null;

describe('reviewProject', () => {
  it('is the commit when git answers', () => {
    const dir = checkout('answers');
    const ctx = createContext(ioAt(dir));
    expect(reviewProject(ctx, answers, true)).toBe(COMMIT);
  });

  it('is null in a git checkout that git gave no answer for, instead of the path', () => {
    const dir = checkout('silent');
    const ctx = createContext(ioAt(dir));
    expect(reviewProject(ctx, silent, true)).toBeNull();
    // Asked from a sub-folder, the checkout above it is still found.
    const sub = path.join(dir, 'a', 'b');
    mkdirSync(sub, { recursive: true });
    expect(reviewProject(createContext(ioAt(sub)), silent, true)).toBeNull();
  });

  it('is null when git gives the top folder but runs out of time before the root commit', () => {
    // The top folder is found (so `root` is set) and the root-commit lookup gets no answer:
    // the id would be the path, which later commit-based lookups never find.
    const dir = checkout('partial');
    const partial: GitRunner = (_cwd, args) => (args[0] === 'rev-parse' ? `${dir}\n` : null);
    const ctx = createContext(ioAt(dir));
    expect(reviewProject(ctx, partial, true)).toBeNull();
    // Asked from a sub-folder, the same.
    const sub = path.join(dir, 'a');
    mkdirSync(sub, { recursive: true });
    expect(reviewProject(createContext(ioAt(sub)), partial, true)).toBeNull();
    // Once git answers fully, the commit is used (nothing was remembered).
    expect(reviewProject(ctx, answers, true)).toBe(COMMIT);
  });

  it('is null in a checkout with no commits, which can hold no review', () => {
    const dir = checkout('unborn');
    const unborn: GitRunner = (_cwd, args) => (args[0] === 'rev-parse' ? `${dir}\n` : '');
    expect(reviewProject(createContext(ioAt(dir)), unborn, true)).toBeNull();
  });

  it('is the path for a folder that is not in a checkout, and when git is not installed', () => {
    const plain = path.join(root, 'plain');
    mkdirSync(plain);
    const ctx = createContext(ioAt(plain));
    expect(reviewProject(ctx, silent, true)).toMatch(/plain/);
    const dir = checkout('nogit');
    expect(reviewProject(createContext(ioAt(dir)), silent, false)).toMatch(/nogit/);
  });

  it('is not remembered: a later call asks again', () => {
    const dir = checkout('again');
    const ctx = createContext(ioAt(dir));
    expect(reviewProject(ctx, silent, true)).toBeNull();
    expect(reviewProject(ctx, answers, true)).toBe(COMMIT);
  });
});

describe('a review command in a repository git cannot be asked about', () => {
  it('reads and writes nothing, and says why with a fix line', async () => {
    // A repository whose config moves the working tree is not asked (see project.ts), so
    // the project can't be told. A request there would have filed under the folder's path.
    const dir = checkout('hostile');
    appendFileSync(
      path.join(dir, '.git', 'config'),
      `[core]\n\tworktree = ${root.split(path.sep).join('/')}\n`,
    );
    for (const args of [
      ['review', 'list'],
      ['review', 'request', '--to', 'codex'],
      ['review', 'show', 'rABCDEFGH'],
    ]) {
      const sink = { out: '', err: '' };
      const code = await main(args, ioAt(dir, sink));
      expect(code, args.join(' ')).toBe(EXIT.error);
      expect(sink.err, args.join(' ')).toContain('Git did not identify this repository');
      expect(sink.err).toContain('relaybook doctor');
    }
    const reviews = path.join(root, 'home', 'reviews');
    expect(
      existsSync(reviews) ? readdirSync(reviews).filter((n) => n.endsWith('.jsonl')) : [],
    ).toEqual([]);
  });
});
