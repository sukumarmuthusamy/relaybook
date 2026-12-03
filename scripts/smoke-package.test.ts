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
import { finishWork, parseSmokeArgs, prepareWork, repointArgs } from './smoke-package.ts';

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

describe('repointArgs', () => {
  // A fake install with the two files the tools' settings name, and a sibling folder whose
  // name starts the same way.
  let dist = '';
  let gone = '';
  let bin = '';
  let hook = '';
  beforeEach(() => {
    dist = path.join(box, 'npm prefix', 'node_modules', 'relaybook', 'dist');
    gone = path.join(box, 'old install', 'dist');
    bin = path.join(dist, 'bin.js');
    hook = path.join(dist, 'hooks', 'hook.js');
    mkdirSync(path.join(dist, 'hooks'), { recursive: true });
    mkdirSync(`${dist}-old`);
    for (const f of [bin, hook, path.join(`${dist}-old`, 'bin.js')]) writeFileSync(f, '');
  });
  const mcp = (
    file: string,
  ): { mcpServers: { relaybook: { command: string; args: string[] } } } => ({
    mcpServers: { relaybook: { command: 'node', args: [file, 'mcp'] } },
  });

  it('points the MCP server and every hook at the same files under the removed install', () => {
    const settings = {
      hooks: {
        SessionStart: [
          {
            hooks: [
              { type: 'command', command: 'node', args: [hook, 'claude-code', 'SessionStart'] },
            ],
          },
        ],
        Stop: [
          { hooks: [{ type: 'command', command: 'node', args: [hook, 'claude-code', 'Stop'] }] },
        ],
      },
      env: { KEEP: bin },
    };
    expect(repointArgs(settings, dist, gone)).toBe(2);
    expect(settings.hooks.SessionStart[0]?.hooks[0]?.args).toEqual([
      path.join(gone, 'hooks', 'hook.js'),
      'claude-code',
      'SessionStart',
    ]);
    expect(settings.hooks.Stop[0]?.hooks[0]?.args[0]).toBe(path.join(gone, 'hooks', 'hook.js'));
    expect(settings.env.KEEP).toBe(bin); // not a command argument
    expect(repointArgs(settings, dist, gone)).toBe(0); // nothing left that names the install

    const m = mcp(bin);
    expect(repointArgs(m, dist, gone)).toBe(1);
    expect(m.mcpServers.relaybook.args).toEqual([path.join(gone, 'bin.js'), 'mcp']);
  });

  it.runIf(process.platform === 'win32')(
    'finds a file whose path has the drive letter in the other case',
    () => {
      // connect writes the path as the process saw it, `c:\...` when the work folder was
      // given that way, while the file system's real path has `C:\...`.
      const lower = `${bin.charAt(0).toLowerCase()}${bin.slice(1)}`;
      const upper = `${bin.charAt(0).toUpperCase()}${bin.slice(1)}`;
      for (const spelled of [lower, upper]) {
        const m = mcp(spelled);
        expect(repointArgs(m, dist, gone)).toBe(1);
        expect(m.mcpServers.relaybook.args[0]).toBe(path.join(gone, 'bin.js'));
      }
      // The same with the drive letter of `dist` itself in the other case.
      const m = mcp(upper);
      expect(repointArgs(m, `${dist.charAt(0).toLowerCase()}${dist.slice(1)}`, gone)).toBe(1);
    },
  );

  it('finds a file reached through a link or junction to the install', () => {
    const alias = path.join(box, 'alias');
    symlinkSync(path.dirname(dist), alias, process.platform === 'win32' ? 'junction' : 'dir');
    const m = mcp(path.join(alias, 'dist', 'bin.js'));
    expect(repointArgs(m, dist, gone)).toBe(1);
    expect(m.mcpServers.relaybook.args[0]).toBe(path.join(gone, 'bin.js'));
  });

  it('leaves alone what is not a file of the install', () => {
    const outside = [
      path.join(`${dist}-old`, 'bin.js'), // a sibling folder named alike
      path.join(dist, 'missing.js'), // not there
      path.join('relaybook', 'dist', 'bin.js'), // relative
      dist, // the folder itself, not a file in it
    ];
    for (const file of outside) {
      const m = mcp(file);
      expect(repointArgs(m, dist, gone)).toBe(0);
      expect(m.mcpServers.relaybook.args[0]).toBe(file);
    }
    const noCommand = { args: [bin] };
    expect(repointArgs(noCommand, dist, gone)).toBe(0);
    expect(repointArgs(mcp(bin), path.join(box, 'no such dist'), gone)).toBe(0);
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
