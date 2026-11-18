import { existsSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { hookEntryPath } from './index.ts';

const DIST = path.join(import.meta.dirname, '../dist');

describe('hookEntryPath', () => {
  it('is hook.ts next to the source when running from source', () => {
    expect(hookEntryPath()).toBe(path.join(import.meta.dirname, 'hook.ts'));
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
