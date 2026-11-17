import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import fc from 'fast-check';
import { afterAll, describe, expect, it } from 'vitest';
import { canonicalPath, flavorOf, isInside, normalizePath, pathKey, samePath } from './paths.ts';

describe('flavorOf', () => {
  it.each([
    ['C:\\work', 'win32'],
    ['c:/work', 'win32'],
    ['\\\\server\\share\\x', 'win32'],
    ['\\\\?\\C:\\x', 'win32'],
    ['/home/a', 'posix'],
  ] as const)('%s is %s', (p, flavor) => {
    expect(flavorOf(p, 'linux')).toBe(flavor);
    expect(flavorOf(p, 'win32')).toBe(flavor);
  });

  it('takes the host flavor for a relative path', () => {
    expect(flavorOf('src/a.ts', 'win32')).toBe('win32');
    expect(flavorOf('src/a.ts', 'linux')).toBe('posix');
  });
});

describe('normalizePath (Windows paths)', () => {
  const cwd = 'C:\\work\\demo';
  it.each([
    ['c:\\work\\demo', 'C:\\work\\demo'],
    ['C:/work/demo/', 'C:\\work\\demo'],
    ['C:\\work\\demo\\..\\demo\\.\\src', 'C:\\work\\demo\\src'],
    ['\\\\?\\C:\\work\\demo', 'C:\\work\\demo'],
    ['\\\\.\\C:\\work', 'C:\\work'],
    ['\\\\?\\UNC\\server\\share\\dir', '\\\\server\\share\\dir'],
    ['//server/share/dir/', '\\\\server\\share\\dir'],
    ['\\\\server\\share\\', '\\\\server\\share\\'],
    ['C:\\', 'C:\\'],
    ['c:/', 'C:\\'],
    ['src\\a.ts', 'C:\\work\\demo\\src\\a.ts'],
  ])('%s -> %s', (input, expected) => {
    expect(normalizePath(input, cwd)).toBe(expected);
  });
});

describe('normalizePath (POSIX paths)', () => {
  it.each([
    ['/home/a/', '/home/a'],
    ['/home/a/../b/./c', '/home/b/c'],
    ['/home//a', '/home/a'],
    ['/', '/'],
    ['/Users/A/Repo', '/Users/A/Repo'],
  ])('%s -> %s', (input, expected) => {
    expect(normalizePath(input, '/home')).toBe(expected);
  });

  it('resolves a relative path against a POSIX cwd on any host', () => {
    // A relative path takes the flavor of the folder it's relative to, not the host's.
    expect(normalizePath('src/a.ts', '/repo')).toBe('/repo/src/a.ts');
    expect(normalizePath('../b', '/repo/src')).toBe('/repo/b');
  });
});

describe('pathKey', () => {
  it('ignores case and separators for Windows paths on every host', () => {
    for (const host of ['win32', 'linux', 'darwin'] as const) {
      expect(pathKey(normalizePath('c:/Work/Demo'), host)).toBe(
        pathKey(normalizePath('C:\\work\\demo'), host),
      );
    }
  });

  it('keeps case for POSIX paths on Linux and ignores it on macOS', () => {
    expect(pathKey('/Repo/A', 'linux')).not.toBe(pathKey('/repo/a', 'linux'));
    expect(pathKey('/Repo/A', 'darwin')).toBe(pathKey('/repo/a', 'darwin'));
  });
});

describe('isInside', () => {
  it.each([
    ['C:\\work\\demo\\src', 'C:\\work\\demo', true],
    ['C:\\work\\demo', 'C:\\work\\demo', true],
    ['C:\\work\\demo2', 'C:\\work\\demo', false],
    ['c:\\WORK\\demo\\x', 'C:\\work\\demo', true],
    ['C:\\x', 'C:\\', true],
    ['/repo/src', '/repo', true],
    ['/repo2', '/repo', false],
    ['/a', '/', true],
  ] as const)('%s inside %s is %s', (child, parent, expected) => {
    expect(isInside(child, parent, 'linux')).toBe(expected);
  });
});

describe('properties', () => {
  const segment = fc
    .stringMatching(/^[A-Za-z0-9 _.-]{1,8}$/)
    .filter((s) => s !== '.' && s !== '..');
  const winPath = fc
    .tuple(
      fc.constantFrom('C', 'c', 'D'),
      fc.array(segment, { maxLength: 6 }),
      fc.constantFrom('\\', '/'),
    )
    .map(([drive, segs, sep]) => `${drive}:${sep}${segs.join(sep)}`);
  const posixPath = fc.array(segment, { maxLength: 6 }).map((segs) => `/${segs.join('/')}`);

  it('normalizePath is idempotent', () => {
    fc.assert(
      fc.property(fc.oneof(winPath, posixPath), (p) => {
        const once = normalizePath(p, 'C:\\');
        expect(normalizePath(once, 'C:\\')).toBe(once);
      }),
    );
  });

  it('separator and case variants of a Windows path have one key', () => {
    fc.assert(
      fc.property(winPath, (p) => {
        const variant = p.replace(/[\\/]/g, '/').toUpperCase();
        expect(pathKey(normalizePath(variant), 'linux')).toBe(pathKey(normalizePath(p), 'linux'));
      }),
    );
  });

  it('a namespaced Windows path normalizes to the plain path', () => {
    fc.assert(
      fc.property(winPath, (p) => {
        const plain = normalizePath(p);
        expect(normalizePath(`\\\\?\\${plain}`)).toBe(plain);
      }),
    );
  });
});

describe('canonicalPath', () => {
  it('leaves paths from the other OS normalized but unresolved', () => {
    const calls: string[] = [];
    const realpath = (p: string): string => {
      calls.push(p);
      return p;
    };
    expect(canonicalPath('c:/work/demo', { host: 'linux', realpath })).toBe('C:\\work\\demo');
    expect(canonicalPath('/home/a', { host: 'win32', realpath })).toBe('/home/a');
    expect(calls).toEqual([]);
  });

  it('resolves the longest existing prefix and keeps the rest', () => {
    const realpath = (p: string): string => {
      if (p === '/link') return '/target';
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    };
    expect(canonicalPath('/link/new/file.ts', { host: 'linux', realpath })).toBe(
      '/target/new/file.ts',
    );
  });

  it('returns the normalized path when nothing exists', () => {
    const realpath = (): string => {
      throw new Error('missing');
    };
    expect(canonicalPath('/nope/x', { host: 'linux', realpath })).toBe('/nope/x');
  });

  describe('on this machine', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'rb-paths-'));
    afterAll(() => {
      rmSync(root, { recursive: true, force: true });
    });

    it('resolves a directory symlink or junction to its target', () => {
      const target = path.join(root, 'target');
      mkdirSync(target);
      writeFileSync(path.join(target, 'a.txt'), 'a');
      const link = path.join(root, 'link');
      // A junction needs no special rights on Windows; elsewhere the type is ignored.
      symlinkSync(target, link, 'junction');
      expect(samePath(path.join(link, 'a.txt'), path.join(target, 'a.txt'))).toBe(true);
      expect(canonicalPath(path.join(link, 'later.txt'))).toBe(
        path.join(canonicalPath(target), 'later.txt'),
      );
    });

    it('matches a differently cased path on Windows', () => {
      if (process.platform !== 'win32') return;
      expect(samePath(root.toUpperCase(), root.toLowerCase())).toBe(true);
    });
  });
});
