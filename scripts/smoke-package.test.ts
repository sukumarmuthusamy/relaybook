import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { finishWork, parseSmokeArgs, prepareWork } from './smoke-package.ts';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'smoke-package.ts');
const SENTINEL = 'sentinel: must survive\n';

// Everything these tests touch is under a new temporary sandbox. No test here installs
// anything: each one stops at the arguments or the work folder.
let box = '';
let tgz = '';
let old = '';
beforeEach(() => {
  box = mkdtempSync(path.join(tmpdir(), 'rb-smoke-'));
  tgz = path.join(box, 'relaybook-0.1.1.tgz');
  old = path.join(box, 'relaybook-0.1.0.tgz');
  writeFileSync(tgz, 'not really a tarball');
  writeFileSync(old, 'not really a tarball');
});
afterEach(() => {
  rmSync(box, { recursive: true, force: true });
});

/** A folder holding one file with a sentinel, named like a file the smoke check writes. */
function victim(dir: string, name = 'empty npmrc'): string {
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  writeFileSync(file, SENTINEL);
  return file;
}
const intact = (file: string): boolean =>
  existsSync(file) && readFileSync(file, 'utf8') === SENTINEL;

describe('parseSmokeArgs', () => {
  it('reads a tarball, --from, --work and --keep', () => {
    expect(parseSmokeArgs([tgz], box)).toEqual({ tarball: tgz, keep: false });
    expect(parseSmokeArgs(['relaybook-0.1.1.tgz', '--from', 'relaybook-0.1.0.tgz'], box)).toEqual({
      tarball: tgz,
      from: old,
      keep: false,
    });
    expect(parseSmokeArgs([tgz, '--work=a b'], box)).toEqual({
      tarball: tgz,
      work: path.join(box, 'a b'),
      keep: false,
    });
    expect(parseSmokeArgs([tgz, '--keep'], box).keep).toBe(true);
  });

  it.each([
    ['no tarball', []],
    ['two tarballs', ['T', 'O']],
    ['--work with no value', ['T', '--work']],
    ['--work followed by an option', ['T', '--work', '--from', 'O']],
    ['an empty --work', ['T', '--work', '']],
    ['an empty --work=', ['T', '--work=']],
    ['a blank --work', ['T', '--work', '  ']],
    ['an option-like --work', ['T', '--work=-x']],
    ['--work twice', ['T', '--work', 'a', '--work', 'b']],
    ['--from twice', ['T', '--from', 'O', '--from', 'O']],
    ['an empty --from', ['T', '--from=']],
    ['--keep twice', ['T', '--keep', '--keep']],
    ['--keep with --work', ['T', '--keep', '--work', 'a']],
    ['--from the same file', ['T', '--from', 'T']],
    ['an unknown option', ['T', '--out', 'x']],
    ['a missing tarball', ['relaybook-9.9.9.tgz']],
    ['a missing --from', ['T', '--from', 'relaybook-9.9.8.tgz']],
    ['a tarball with another name', ['notes.txt']],
    ['a folder for the tarball', ['relaybook-dir.tgz']],
  ])('refuses %s', (_what, args) => {
    mkdirSync(path.join(box, 'relaybook-dir.tgz'));
    writeFileSync(path.join(box, 'notes.txt'), '');
    const real = args.map((a) => (a === 'T' ? tgz : a === 'O' ? old : a));
    expect(() => parseSmokeArgs(real, box)).toThrow();
  });
});

describe('prepareWork', () => {
  it('makes a temporary folder it owns when --work is not given', () => {
    const temp = path.join(box, 'temp');
    mkdirSync(temp);
    const w = prepareWork(undefined, temp);
    expect(w.owned).toBe(true);
    expect(path.dirname(w.dir)).toBe(temp);
    expect(path.basename(w.dir)).toMatch(/^relaybook smoke /);
  });

  it('uses a new or empty --work folder, and does not own it', () => {
    expect(prepareWork(path.join(box, 'new', 'work'))).toEqual({
      dir: path.join(box, 'new', 'work'),
      owned: false,
    });
    mkdirSync(path.join(box, 'empty'));
    expect(prepareWork(path.join(box, 'empty')).owned).toBe(false);
  });

  it('refuses a --work folder with files in it, and leaves them alone', () => {
    const work = path.join(box, 'work');
    const a = victim(work);
    expect(() => prepareWork(work)).toThrow(/not empty/);
    expect(intact(a)).toBe(true);
    expect(readdirSync(work)).toEqual(['empty npmrc']);
  });

  it('refuses a --work that is a link or junction, or a file', () => {
    const target = path.join(box, 'target');
    mkdirSync(target);
    const at = path.join(box, 'link');
    symlinkSync(target, at, process.platform === 'win32' ? 'junction' : 'dir');
    expect(() => prepareWork(at)).toThrow(/link or junction/);
    expect(readdirSync(target)).toEqual([]);
    const file = path.join(box, 'file');
    writeFileSync(file, SENTINEL);
    expect(() => prepareWork(file)).toThrow(/not a folder/);
    expect(intact(file)).toBe(true);
  });
});

describe('finishWork', () => {
  it('deletes only its own temporary folder, and only after a pass without --keep', () => {
    const mine = (): { dir: string; owned: boolean } => ({
      dir: mkdtempSync(path.join(box, 'relaybook smoke ')),
      owned: true,
    });
    const passed = mine();
    victim(passed.dir);
    expect(finishWork(passed, true, false)).toMatch(/^removed /);
    expect(existsSync(passed.dir)).toBe(false);

    const failed = mine();
    expect(finishWork(failed, false, false)).toMatch(/evidence/);
    expect(existsSync(failed.dir)).toBe(true);

    const kept = mine();
    expect(finishWork(kept, true, true)).toMatch(/--keep/);
    expect(existsSync(kept.dir)).toBe(true);

    const given = path.join(box, 'given');
    const a = victim(given);
    expect(finishWork({ dir: given, owned: false }, true, false)).toMatch(/--work/);
    expect(intact(a)).toBe(true);
  });
});

describe('smoke-package.ts on the command line', () => {
  // The cases that wrote into the working folder before the arguments were checked: each runs
  // in a throwaway working folder holding a sentinel named like a file the check writes, with
  // the temporary folder pointed into the sandbox too.
  it.each([
    [['relaybook-9.9.9.tgz', '--work', '--from', 'relaybook-0.1.0.tgz']],
    [['relaybook-9.9.9.tgz', '--work', '']],
    [['relaybook-0.1.1.tgz', '--work', '']],
    [['relaybook-0.1.1.tgz', '--work', '.']],
    [['relaybook-9.9.9.tgz']],
    [['--work', 'w']],
  ])('refuses %j and creates nothing', (args) => {
    const cwd = path.join(box, 'cwd');
    const a = victim(cwd);
    writeFileSync(path.join(cwd, 'relaybook-0.1.1.tgz'), SENTINEL);
    writeFileSync(path.join(cwd, 'relaybook-0.1.0.tgz'), SENTINEL);
    const temp = path.join(box, 'temp');
    mkdirSync(temp);
    const r = spawnSync(process.execPath, [SCRIPT, ...args], {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, TMPDIR: temp, TEMP: temp, TMP: temp },
    });
    expect(r.status).toBe(2);
    expect(intact(a)).toBe(true);
    expect(readdirSync(cwd).sort()).toEqual(
      ['empty npmrc', 'relaybook-0.1.0.tgz', 'relaybook-0.1.1.tgz'].sort(),
    );
    expect(readdirSync(temp)).toEqual([]);
  });
});
