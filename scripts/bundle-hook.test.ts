import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BUNDLE_ENTRY, bundleHook, foreignInputs, inputsOf } from './bundle-hook.ts';

describe('foreignInputs', () => {
  it('accepts this repository’s packages only', () => {
    expect(foreignInputs(['packages/core/src/index.ts', 'packages/hooks/src/hook.ts'])).toEqual([]);
  });

  it.each([
    ['node_modules/zod/index.js'],
    ['packages/mcp/node_modules/zod/index.js'],
    ['scripts/other.ts'],
    ['../elsewhere/x.ts'],
  ])('names %s', (p) => {
    expect(foreignInputs(['packages/core/src/index.ts', p])).toEqual([p]);
  });

  it('reads input paths with forward slashes', () => {
    expect(inputsOf({ inputs: { [String.raw`packages\core\src\a.ts`]: {} } })).toEqual([
      'packages/core/src/a.ts',
    ]);
  });
});

describe('the built bundle', () => {
  let dir = '';
  let files: string[] = [];
  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'relaybook-bundle-'));
    files = (await bundleHook(path.join(dir, 'bundle'))).files;
  }, 60_000);
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  /** Files the entry loads before it runs anything: its static imports, and theirs. */
  function staticClosure(): string[] {
    const seen = new Set<string>();
    const walk = (name: string): void => {
      if (seen.has(name)) return;
      seen.add(name);
      const text = readFileSync(path.join(dir, 'bundle', name), 'utf8');
      for (const m of text.matchAll(/^(?:import|export)\b[^;]*?from\s+"\.\/([^"]+)"/gms)) {
        walk(m[1] ?? '');
      }
    };
    walk(BUNDLE_ENTRY);
    return [...seen];
  }

  it('is a few files, with the entry among them', () => {
    expect(files).toContain(BUNDLE_ENTRY);
    expect(files.length).toBeLessThan(30);
  });

  it('keeps SQLite out of what a stop loads', () => {
    const loaded = staticClosure();
    expect(loaded).toContain(BUNDLE_ENTRY);
    for (const f of loaded) {
      expect(readFileSync(path.join(dir, 'bundle', f), 'utf8')).not.toContain('node:sqlite');
    }
    // It is in the bundle, in a file the entry only imports on demand.
    const all = files.map((f) => readFileSync(path.join(dir, 'bundle', f), 'utf8'));
    expect(all.some((t) => t.includes('node:sqlite'))).toBe(true);
  });

  it('holds no rules sync code', () => {
    const all = files.map((f) => readFileSync(path.join(dir, 'bundle', f), 'utf8')).join(' ');
    for (const needle of ['relaybook:start', 'relaybook:hash', 'rules-sync', 'relaybook:only']) {
      expect(all).not.toContain(needle);
    }
  });

  it('runs from a folder of its own: a stop with no input prints nothing and exits 0', () => {
    const home = mkdtempSync(path.join(dir, 'home-'));
    const r = spawnSync(
      process.execPath,
      [path.join(dir, 'bundle', BUNDLE_ENTRY), 'claude-code', 'Stop'],
      {
        input: '',
        encoding: 'utf8',
        timeout: 15_000,
        env: {
          PATH: process.env['PATH'] ?? '',
          RELAYBOOK_HOME: home,
          RELAYBOOK_HOOK_SYNC: '0',
          HOME: home,
          USERPROFILE: home,
        },
      },
    );
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('');
  });
});
