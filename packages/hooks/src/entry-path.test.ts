import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { hookEntryPath } from './index.ts';

const DIST = path.join(import.meta.dirname, '../dist');

describe('hookEntryPath', () => {
  it('is hook.ts next to the source when running from source', () => {
    expect(hookEntryPath()).toBe(path.join(import.meta.dirname, 'hook.ts'));
  });

  describe('by layout', () => {
    let dir = '';
    beforeEach(() => {
      dir = mkdtempSync(path.join(tmpdir(), 'rb-hook-entry-'));
    });
    afterEach(() => {
      rmSync(dir, { recursive: true, force: true });
    });
    const touch = (...parts: string[]): string => {
      const p = path.join(dir, ...parts);
      mkdirSync(path.dirname(p), { recursive: true });
      writeFileSync(p, '');
      return p;
    };

    // The installed package: this code is bundled into dist/ (bin.js or a chunk next to it),
    // and the hook bundle is dist/hooks/hook.js.
    it('is dist/hooks/hook.js in the installed package', () => {
      const hook = touch('relaybook', 'dist', 'hooks', 'hook.js');
      expect(hookEntryPath(path.join(dir, 'relaybook', 'dist', 'chunk-ABC.js'))).toBe(hook);
      expect(hookEntryPath(path.join(dir, 'relaybook', 'dist', 'bin.js'))).toBe(hook);
    });

    it('is the bundle in a built checkout', () => {
      const hook = touch('hooks', 'dist', 'bundle', 'hook.js');
      expect(hookEntryPath(path.join(dir, 'hooks', 'dist', 'index.js'))).toBe(hook);
    });

    it('falls back to hook.js next to an unbundled build', () => {
      expect(hookEntryPath(path.join(dir, 'hooks', 'dist', 'index.js'))).toBe(
        path.join(dir, 'hooks', 'dist', 'hook.js'),
      );
    });

    it('is hook.ts for any source path', () => {
      expect(hookEntryPath(path.join(dir, 'src', 'index.ts'))).toBe(
        path.join(dir, 'src', 'hook.ts'),
      );
    });
  });

  // `connect` writes this path into a tool's configuration: from a build it has to be the
  // bundle, not the per-file build that loads some 140 files.
  it.runIf(existsSync(path.join(DIST, 'bundle', 'hook.js')))(
    'is the bundle when the package is built and bundled',
    async () => {
      const built = (await import(pathToFileURL(path.join(DIST, 'index.js')).href)) as {
        hookEntryPath: () => string;
      };
      expect(built.hookEntryPath()).toBe(path.join(DIST, 'bundle', 'hook.js'));
    },
  );
});
