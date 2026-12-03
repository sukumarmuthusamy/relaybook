import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Packed, PackedFile } from './pack-release.ts';
import {
  contentProblems,
  leakProblems,
  manifestProblems,
  packRelease,
  releaseManifest,
  REQUIRED,
  runtimeDependencies,
  staticClosure,
} from './pack-release.ts';
import { rootVersion } from './release-version.ts';

const REPO = path.resolve(import.meta.dirname, '..');
const file = (p: string, mode = 0o644): PackedFile => ({ path: p, size: 1, mode });
const good = (): PackedFile[] => [
  ...REQUIRED.map((p) => file(p, p.endsWith('bin.js') || p.endsWith('hook.js') ? 0o755 : 0o644)),
  file('dist/chunk-ABC123.js'),
  file('dist/hooks/chunk-XYZ789.js'),
];

describe('runtimeDependencies', () => {
  it('is the MCP SDK and zod, at the exact versions the workspaces pin', () => {
    expect(runtimeDependencies(REPO)).toEqual({
      '@modelcontextprotocol/server': '2.4.0',
      zod: '4.6.7',
    });
  });
});

describe('manifestProblems', () => {
  const v = rootVersion(REPO);
  it('accepts the manifest the script writes', () => {
    expect(manifestProblems(releaseManifest(v, REPO), v, REPO)).toEqual([]);
  });

  it.each([
    ['private', { private: true }],
    ['bundleDependencies', { bundleDependencies: ['@relaybook/cli'] }],
    ['a workspace dependency', { dependencies: { '@relaybook/core': v } }],
    [
      'a bin inside node_modules',
      { bin: { relaybook: 'node_modules/@relaybook/cli/dist/bin.js' } },
    ],
    ['another name', { name: '@relaybook/cli' }],
    ['another version', { version: '9.9.9' }],
    ['scripts', { scripts: { postinstall: 'node x.js' } }],
  ])('flags %s', (_name, change) => {
    expect(manifestProblems({ ...releaseManifest(v, REPO), ...change }, v, REPO)).not.toEqual([]);
  });

  it('flags a missing repository link', () => {
    const m = releaseManifest(v, REPO);
    delete m['repository'];
    expect(manifestProblems(m, v, REPO)).toEqual(['package.json has no repository']);
  });
});

describe('contentProblems', () => {
  it('accepts the allowed files', () => {
    expect(contentProblems(good(), 'linux')).toEqual([]);
  });

  it.each([
    'dist/bin.js.map',
    'dist/bin.d.ts',
    'dist/.tsbuildinfo',
    'dist/test-support.js',
    'dist/hooks/bundle/hook.js',
    'node_modules/@relaybook/cli/dist/bin.js',
    'fixtures/claude-code/session.jsonl',
    'notes/draft.md',
    '.env',
    'src/bin.ts',
    'dist/fence.js',
  ])('flags %s', (p) => {
    expect(contentProblems([...good(), file(p)], 'linux')).toEqual([`unexpected file ${p}`]);
  });

  it('flags a missing licence', () => {
    expect(
      contentProblems(
        good().filter((f) => f.path !== 'LICENSE'),
        'linux',
      ),
    ).toEqual(['missing LICENSE']);
  });

  it('wants the command executable on POSIX systems, not on Windows', () => {
    const files = good().map((f) => (f.path === 'dist/bin.js' ? { ...f, mode: 0o644 } : f));
    expect(contentProblems(files, 'linux')).toEqual(['dist/bin.js is not executable (mode 644)']);
    expect(contentProblems(files, 'win32')).toEqual([]);
  });
});

describe('leakProblems', () => {
  it('flags this checkout’s path in either slash style', () => {
    expect(leakProblems('x.js', `at ${REPO}${path.sep}packages`, REPO)).not.toEqual([]);
    expect(leakProblems('x.js', `at ${REPO.replaceAll('\\', '/')}/packages`, REPO)).not.toEqual([]);
    expect(leakProblems('x.js', '// packages/cli/src/bin.ts', REPO)).toEqual([]);
  });
});

describe('the package', () => {
  let out = '';
  let packed: Packed;
  beforeAll(async () => {
    out = mkdtempSync(path.join(tmpdir(), 'rb-pack-'));
    packed = await packRelease(path.join(out, 'release'), REPO);
  }, 120_000);
  afterAll(() => {
    rmSync(out, { recursive: true, force: true });
  });
  const stageDir = (): string => path.join(out, 'release', 'package');

  it('is a tarball of the allowed files, a few dozen of them', () => {
    expect(existsSync(packed.tarball)).toBe(true);
    expect(path.basename(packed.tarball)).toBe(`relaybook-${rootVersion(REPO)}.tgz`);
    expect(contentProblems(packed.files, 'win32')).toEqual([]);
    expect(packed.files.length).toBeLessThan(60);
  });

  it('loads the MCP SDK and zod only for relaybook mcp', () => {
    const dist = path.join(stageDir(), 'dist');
    const startup = staticClosure(dist, 'bin.js')
      .map((f) => readFileSync(path.join(dist, f), 'utf8'))
      .join('\n');
    expect(startup).not.toContain('@modelcontextprotocol');
    expect(startup).not.toMatch(/from "zod/);
  });

  // Nothing is installed next to the staged package, so these also show that the commands
  // other than mcp run without the third-party dependencies.
  it.each([['--version'], ['rules', '--help'], ['--help']])(
    'runs relaybook %s from the staged files',
    (...args) => {
      const r = spawnSync(process.execPath, [path.join(stageDir(), 'dist', 'bin.js'), ...args], {
        encoding: 'utf8',
        env: { ...process.env, RELAYBOOK_HOME: path.join(out, 'home'), NO_COLOR: '1' },
      });
      expect(r.status).toBe(0);
      if (args[0] === '--version') expect(r.stdout.trim()).toBe(rootVersion(REPO));
    },
  );

  it('packs again into the same folder, and keeps a file it did not make there', async () => {
    const release = path.join(out, 'release');
    writeFileSync(path.join(release, 'notes.txt'), 'keep me\n');
    writeFileSync(path.join(stageDir(), 'stale.js'), 'old\n');
    const again = await packRelease(release, REPO);
    expect(again.tarball).toBe(packed.tarball);
    expect(again.files.map((f) => f.path).sort()).toEqual(packed.files.map((f) => f.path).sort());
    expect(existsSync(path.join(stageDir(), 'stale.js'))).toBe(false);
    expect(readFileSync(path.join(release, 'notes.txt'), 'utf8')).toBe('keep me\n');
  }, 120_000);

  it('runs the hook from the staged files: a stop with no input prints nothing', () => {
    const r = spawnSync(
      process.execPath,
      [path.join(stageDir(), 'dist', 'hooks', 'hook.js'), 'claude-code', 'Stop'],
      {
        encoding: 'utf8',
        input: '',
        env: { ...process.env, RELAYBOOK_HOME: path.join(out, 'home') },
      },
    );
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('');
  });
});
