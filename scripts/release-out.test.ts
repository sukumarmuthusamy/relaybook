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
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  canonical,
  contains,
  generated,
  MARKER,
  outProblems,
  parseOutArg,
  prepareOut,
  STAGE,
} from './release-out.ts';
import { stage } from './pack-release.ts';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(REPO, 'scripts', 'pack-release.ts');
const WIN = process.platform === 'win32';
const SENTINEL = 'sentinel: must survive\n';

// Every folder these tests may change is under a new temporary sandbox. The real checkout,
// home folder and file system root are only ever given to outProblems, which only reads.
let box = '';
let root = '';
let home = '';
const guarded = (): { root: string; home: string } => ({ root, home });

/** A folder with a sentinel file in it, and the sentinel's path. */
function withSentinel(dir: string): string {
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'sentinel.txt');
  writeFileSync(file, SENTINEL);
  return file;
}
const survived = (file: string): boolean =>
  existsSync(file) && readFileSync(file, 'utf8') === SENTINEL;
/** A directory link: a junction on Windows (no privilege needed), a symlink elsewhere. */
const link = (target: string, at: string): void => {
  symlinkSync(target, at, WIN ? 'junction' : 'dir');
};

beforeEach(() => {
  box = mkdtempSync(path.join(tmpdir(), 'rb-out-'));
  root = path.join(box, 'checkout');
  home = path.join(box, 'home');
});
afterEach(() => {
  rmSync(box, { recursive: true, force: true });
});

describe('parseOutArg', () => {
  it('reads --out <dir> and --out=<dir>, and nothing when it is absent', () => {
    expect(parseOutArg([])).toBeUndefined();
    expect(parseOutArg(['--out', 'x'])).toBe('x');
    expect(parseOutArg(['--out=x y'])).toBe('x y');
  });

  it.each([
    [['--out']],
    [['--out', '--x']],
    [['--out', '-x']],
    [['--out=-x']],
    [['--out=']],
    [['--out', '']],
    [['--out', '   ']],
    [['--out', 'a', '--out', 'b']],
    [['--out', 'a\0b']],
    [['release']],
    [['-o', 'x']],
    [['--output', 'x']],
  ])('refuses %j', (args) => {
    expect(() => parseOutArg(args)).toThrow();
  });
});

describe('contains', () => {
  it('is true for the folder itself and what is under it, not for a name that only starts the same', () => {
    expect(contains(box, box)).toBe(true);
    expect(contains(box, path.join(box, 'a', 'b'))).toBe(true);
    expect(contains(path.join(box, 'a'), box)).toBe(false);
    expect(contains(path.join(box, 'ab'), path.join(box, 'abc'))).toBe(false);
    expect(contains(path.join(box, '..x'), path.join(box, '..x', 'y'))).toBe(true);
  });

  it.runIf(WIN)('ignores letter case on Windows', () => {
    expect(contains(box.toUpperCase(), path.join(box.toLowerCase(), 'a'), 'win32')).toBe(true);
  });
});

describe('outProblems on real places (read only)', () => {
  it('refuses this checkout, its parent, the home folder and the file system root', () => {
    const real = { root: REPO };
    expect(outProblems(REPO, real)).not.toEqual([]);
    expect(outProblems(path.dirname(REPO), real)).not.toEqual([]);
    expect(outProblems(homedir(), real)).not.toEqual([]);
    expect(outProblems(path.parse(REPO).root, real)).not.toEqual([]);
    expect(outProblems(path.parse(box).root, real)).not.toEqual([]);
    expect(outProblems(path.join(REPO, 'packages'), real)).not.toEqual([]);
  });

  it('accepts the default folder, which the script owns or makes', () => {
    expect(outProblems(path.join(box, 'new', 'release'), { root: REPO })).toEqual([]);
  });
});

describe('prepareOut refuses, and deletes nothing', () => {
  it.each([
    ['the checkout', (): string => root],
    ['a folder holding the checkout', (): string => box],
    ['the home folder', (): string => home],
    [
      'the same checkout spelled with .. and a trailing separator',
      (): string => `${path.join(root, 'sub', '..')}${path.sep}`,
    ],
  ])('%s', (_what, out) => {
    const a = withSentinel(root);
    const b = withSentinel(home);
    expect(() => prepareOut(out(), guarded())).toThrow(/won't use that output folder/);
    expect(survived(a) && survived(b)).toBe(true);
    expect(existsSync(path.join(root, MARKER))).toBe(false);
    expect(existsSync(path.join(home, MARKER))).toBe(false);
  });

  it.runIf(WIN)('the checkout in other letter case', () => {
    const a = withSentinel(root);
    expect(() => prepareOut(root.toUpperCase(), guarded())).toThrow();
    expect(survived(a)).toBe(true);
  });

  it('a link or junction to the checkout', () => {
    const a = withSentinel(root);
    const at = path.join(box, 'alias');
    link(root, at);
    expect(() => prepareOut(at, guarded())).toThrow(/this checkout/);
    const up = path.join(box, 'up');
    link(path.dirname(root), up);
    expect(() => prepareOut(up, guarded())).toThrow(/this checkout/);
    expect(() => prepareOut(path.join(at, '..'), guarded())).toThrow(/this checkout/);
    expect(survived(a)).toBe(true);
    expect(readdirSync(root)).toEqual(['sentinel.txt']);
  });

  it('a link or junction to an unrelated folder, even an empty one', () => {
    const other = path.join(box, 'other');
    mkdirSync(other);
    const at = path.join(box, 'out');
    link(other, at);
    expect(() => prepareOut(at, guarded())).toThrow(/link or junction/);
    expect(readdirSync(other)).toEqual([]);
  });

  it('an unrelated folder with files in it, even ones named like the output', () => {
    const out = path.join(box, 'projects');
    const a = withSentinel(out);
    const b = withSentinel(path.join(out, STAGE));
    writeFileSync(path.join(out, 'relaybook-0.0.0.tgz'), SENTINEL);
    expect(() => prepareOut(out, guarded())).toThrow(/wasn't made by this script/);
    expect(survived(a) && survived(b) && survived(path.join(out, 'relaybook-0.0.0.tgz'))).toBe(
      true,
    );
    expect(existsSync(path.join(out, MARKER))).toBe(false);
  });

  it('a marker file with other text in it', () => {
    const out = path.join(box, 'forged');
    const a = withSentinel(path.join(out, STAGE));
    writeFileSync(path.join(out, MARKER), 'mine\n');
    expect(() => prepareOut(out, guarded())).toThrow(/wasn't made by this script/);
    expect(survived(a)).toBe(true);
  });

  it('its own folder whose package/ is a link or junction to somewhere else', () => {
    const out = path.join(box, 'release');
    prepareOut(out, guarded());
    rmSync(path.join(out, STAGE), { recursive: true });
    const elsewhere = path.join(box, 'elsewhere');
    const a = withSentinel(elsewhere);
    link(elsewhere, path.join(out, STAGE));
    expect(() => prepareOut(out, guarded())).toThrow(/link or junction/);
    expect(survived(a)).toBe(true);
  });

  it('a file where the folder should be', () => {
    const out = path.join(box, 'file');
    writeFileSync(out, SENTINEL);
    expect(() => prepareOut(out, guarded())).toThrow(/not a folder/);
    expect(survived(out)).toBe(true);
  });
});

describe('Git data and letter case', () => {
  it('refuses a folder inside .git, in the checkout or any other repository, even empty', () => {
    const tags = path.join(root, '.git', 'refs', 'tags');
    mkdirSync(tags, { recursive: true });
    expect(() => prepareOut(tags, guarded())).toThrow(/inside a \.git folder/);
    expect(readdirSync(tags)).toEqual([]);
    expect(() => prepareOut(path.join(box, 'other', '.git', 'new'), guarded())).toThrow(/\.git/);
    expect(existsSync(path.join(box, 'other'))).toBe(false);
    expect(outProblems(path.join(REPO, '.git', 'x'), { root: REPO })).not.toEqual([]);
  });

  it('refuses .GIT where letter case is ignored, and not where it counts', () => {
    const p = path.join(box, 'repo', '.GIT', 'x');
    expect(outProblems(p, { ...guarded(), platform: 'win32' })).not.toEqual([]);
    expect(outProblems(p, { ...guarded(), platform: 'darwin' })).not.toEqual([]);
    expect(outProblems(p, { ...guarded(), platform: 'linux' })).toEqual([]);
    expect(outProblems(path.join(box, 'my.git', 'x'), guarded())).toEqual([]);
  });

  it('names its own files in any letter case where case is ignored', () => {
    expect(generated('package', 'linux')).toBe('stage');
    expect(generated('PACKAGE', 'linux')).toBeNull();
    expect(generated('PACKAGE', 'win32')).toBe('stage');
    expect(generated('Relaybook-0.1.0.TGZ', 'darwin')).toBe('tarball');
    expect(generated('Relaybook-0.1.0.TGZ', 'linux')).toBeNull();
    expect(generated('relaybook-0.1.0.tgz.bak', 'win32')).toBeNull();
  });

  it('refuses an upper-case PACKAGE link in its own folder where case is ignored', () => {
    const out = path.join(box, 'release');
    prepareOut(out, guarded());
    rmSync(path.join(out, STAGE), { recursive: true });
    const elsewhere = path.join(box, 'elsewhere');
    const a = withSentinel(elsewhere);
    link(elsewhere, path.join(out, 'PACKAGE'));
    const problems = outProblems(out, { ...guarded(), platform: 'win32' });
    expect(problems.join('\n')).toMatch(/PACKAGE is a link or junction/);
    expect(() => prepareOut(out, { ...guarded(), platform: 'win32' })).toThrow(/link/);
    expect(survived(a)).toBe(true);
  });

  it('replaces a tarball named in another case where case is ignored, and keeps it elsewhere', () => {
    const out = path.join(box, 'release');
    prepareOut(out, guarded());
    const upper = path.join(out, 'Relaybook-0.0.0.TGZ');
    writeFileSync(upper, SENTINEL);
    prepareOut(out, { ...guarded(), platform: 'linux' });
    expect(survived(upper)).toBe(true);
    prepareOut(out, { ...guarded(), platform: 'win32' });
    expect(existsSync(upper)).toBe(false);
  });
});

describe('prepareOut in a folder it may use', () => {
  it('makes a new folder, marks it, and returns an empty package/ in it', () => {
    const out = path.join(box, 'a b', 'release');
    const stageDir = prepareOut(out, guarded());
    expect(stageDir).toBe(path.join(out, STAGE));
    expect(readdirSync(stageDir)).toEqual([]);
    expect(readdirSync(out).sort()).toEqual([MARKER, STAGE].sort());
  });

  it('claims an empty folder', () => {
    const out = path.join(box, 'empty');
    mkdirSync(out);
    prepareOut(out, guarded());
    expect(existsSync(path.join(out, MARKER))).toBe(true);
  });

  it('on a second run deletes only its package/ and tarballs, and keeps everything else', () => {
    const out = path.join(box, 'release');
    const stageDir = prepareOut(out, guarded());
    writeFileSync(path.join(stageDir, 'stale.js'), 'old');
    writeFileSync(path.join(out, 'relaybook-0.0.0.tgz'), 'old');
    const kept = [
      withSentinel(out),
      path.join(out, 'relaybook-0.0.0.tgz.bak'),
      path.join(out, 'other-1.0.0.tgz'),
    ];
    writeFileSync(kept[1] ?? '', SENTINEL);
    writeFileSync(kept[2] ?? '', SENTINEL);
    expect(prepareOut(out, guarded())).toBe(stageDir);
    expect(readdirSync(stageDir)).toEqual([]);
    expect(existsSync(path.join(out, 'relaybook-0.0.0.tgz'))).toBe(false);
    expect(kept.every(survived)).toBe(true);
  });

  it('resolves links in the folders above it', () => {
    const realParent = path.join(box, 'real');
    mkdirSync(realParent);
    const alias = path.join(box, 'alias');
    link(realParent, alias);
    prepareOut(path.join(alias, 'release'), guarded());
    expect(existsSync(path.join(realParent, 'release', MARKER))).toBe(true);
    expect(canonical(path.join(alias, 'release'))).toBe(
      path.join(canonical(realParent), 'release'),
    );
  });
});

describe('stage', () => {
  it('refuses a folder that is not empty, before writing anything', async () => {
    const a = withSentinel(path.join(box, 'stage'));
    await expect(stage(path.join(box, 'stage'), '0.0.0', REPO)).rejects.toThrow(/not empty/);
    expect(survived(a)).toBe(true);
    expect(readdirSync(path.join(box, 'stage'))).toEqual(['sentinel.txt']);
  });
});

describe('pack-release.ts on the command line', () => {
  // Each runs in a throwaway folder with a sentinel in it. Before this was fixed, a bare
  // --out resolved to the working folder and the script deleted it.
  it.each([[['--out']], [['--out', '']], [['--out=']], [['--out', '--x']], [['.']]])(
    'refuses %j and leaves the working folder alone',
    (args) => {
      const cwd = path.join(box, 'cwd');
      const a = withSentinel(cwd);
      const r = spawnSync(process.execPath, [SCRIPT, ...args], { cwd, encoding: 'utf8' });
      expect(r.status).not.toBe(0);
      expect(r.stdout).toBe('');
      expect(survived(a)).toBe(true);
      expect(readdirSync(cwd)).toEqual(['sentinel.txt']);
    },
  );

  // Not the working folder, which Windows won't let a process delete: any system would.
  it('refuses --out <a folder with files> and leaves it alone', () => {
    const other = path.join(box, 'other');
    const a = withSentinel(other);
    const r = spawnSync(process.execPath, [SCRIPT, '--out', other], {
      cwd: box,
      encoding: 'utf8',
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/wasn't made by this script/);
    expect(survived(a)).toBe(true);
    expect(readdirSync(other)).toEqual(['sentinel.txt']);
  });

  it('refuses --out . in a folder with files, before building anything', () => {
    const cwd = path.join(box, 'cwd');
    const a = withSentinel(cwd);
    const r = spawnSync(process.execPath, [SCRIPT, '--out', '.'], { cwd, encoding: 'utf8' });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/wasn't made by this script/);
    expect(survived(a)).toBe(true);
    expect(readdirSync(cwd)).toEqual(['sentinel.txt']);
  });
});
