import {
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
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Io } from '../io.ts';
import { CliError, EXIT } from '../io.ts';
import { createContext } from '../context.ts';
import { main } from '../main.ts';
import { cliEntryPath, entryPaths, runConnect, runDisconnect } from './command.ts';
import { runnerCache } from './runner-cache.ts';

let root: string;
let project: string;
let env: NodeJS.ProcessEnv;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'rb-connect-cli-'));
  project = path.join(root, 'project');
  mkdirSync(project);
  env = {
    RELAYBOOK_HOME: path.join(root, 'home'),
    HOME: path.join(root, 'user'),
    USERPROFILE: path.join(root, 'user'),
    CLAUDE_CONFIG_DIR: path.join(root, 'claude'),
    CODEX_HOME: path.join(root, 'codex'),
    NO_COLOR: '1',
    PATH: process.env['PATH'] ?? '',
    SYSTEMROOT: process.env['SYSTEMROOT'] ?? '',
  };
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

async function run(args: string[]): Promise<{ code: number; out: string; err: string }> {
  const sink = { out: '', err: '' };
  const io: Io = {
    out: (t) => (sink.out += t),
    err: (t) => (sink.err += t),
    env,
    cwd: project,
    tty: false,
    now: () => Date.UTC(2026, 10, 18),
  };
  const code = await main(args, io);
  return { code, ...sink };
}

describe('relaybook connect', () => {
  it('shows what it would do, and writes nothing without --write', async () => {
    const r = await run(['connect', 'claude-code']);
    expect(r.code).toBe(EXIT.ok);
    expect(r.out).toContain('Connect claude-code in');
    expect(r.out).toContain('.mcp.json: mcpServers.relaybook');
    expect(r.out).toContain('+ ');
    expect(r.out).toContain('Nothing was written. Add --write');
    expect(existsSync(path.join(project, '.mcp.json'))).toBe(false);
    expect(existsSync(env['RELAYBOOK_HOME'] ?? '')).toBe(false);
  });

  it('writes with --write, says so again as already connected, and undoes it', async () => {
    const w = await run(['connect', 'claude-code', '--write']);
    expect(w.code).toBe(EXIT.ok);
    expect(w.out).toContain(
      'Connected claude-code. Undo with: relaybook disconnect claude-code --write',
    );
    const mcp = JSON.parse(readFileSync(path.join(project, '.mcp.json'), 'utf8')) as {
      mcpServers: { relaybook: { args: string[] } };
    };
    expect(mcp.mcpServers.relaybook.args).toEqual([cliEntryPath(), 'mcp']);
    expect(path.basename(entryPaths().hook)).toMatch(/^hook\.(js|ts)$/);

    const again = await run(['connect', 'claude-code', '--write', '--json']);
    expect(JSON.parse(again.out)).toMatchObject({ status: 'already', written: false });

    const plan = await run(['disconnect', 'claude-code']);
    expect(plan.out).toContain('Disconnect claude-code in');
    expect(plan.out).toContain('Nothing was written');
    expect(existsSync(path.join(project, '.mcp.json'))).toBe(true);

    const d = await run(['disconnect', 'claude-code', '--write']);
    expect(d.out).toContain('Disconnected claude-code.');
    expect(existsSync(path.join(project, '.mcp.json'))).toBe(false);
    expect(existsSync(path.join(project, '.claude'))).toBe(false);

    const none = await run(['disconnect', 'claude-code', '--write']);
    expect(none.code).toBe(EXIT.ok);
    expect(none.out).toContain('nothing to undo');
  });

  it('tells a Codex user what stays with them', async () => {
    const r = await run(['connect', 'codex', '--write']);
    expect(r.out).toContain('trust this project and review the hooks in Codex');
    expect(r.out).toContain('[mcp_servers.relaybook]');
    // What was and wasn't checked, and the step after a change to the hooks file.
    expect(r.out).toContain('Checked with the Codex CLI');
    expect(r.out).toContain('desktop app');
    expect(r.out).toContain('Run /hooks in Codex again whenever connect changes this file');
    expect(r.out).not.toContain('has not been');
    expect(existsSync(path.join(project, '.codex', 'hooks.json'))).toBe(true);
    expect(existsSync(path.join(project, '.codex', 'config.toml'))).toBe(false);
  });

  it('refuses what it can not do, with the usage exit code or a fix line', async () => {
    for (const args of [
      ['connect'],
      ['connect', 'nobody'],
      ['connect', 'claude-code', 'codex'],
      ['connect', 'claude-code', '--user'],
      ['disconnect', '--user', 'codex'],
    ]) {
      const r = await run(args);
      expect(r.code, args.join(' ')).toBe(EXIT.usage);
      expect(r.err).toMatch(/^relaybook: .+\n {2}Fix: .+\n$/);
    }
    writeFileSync(path.join(project, '.mcp.json'), '{ broken');
    const bad = await run(['connect', 'claude-code', '--write']);
    expect(bad.code).toBe(EXIT.error);
    expect(bad.err).toContain('.mcp.json is not valid JSON');
    expect(bad.err).toContain('Fix:');
    expect(readFileSync(path.join(project, '.mcp.json'), 'utf8')).toBe('{ broken');
    const j = await run(['connect', 'claude-code', '--write', '--json']);
    expect(JSON.parse(j.out)).toMatchObject({ error: { code: 'connect' } });
  });
});

describe('cliEntryPath', () => {
  it('is bin.ts or bin.js one folder up in a checkout', () => {
    const src = path.join(root, 'packages', 'cli', 'src');
    expect(cliEntryPath(path.join(src, 'connect', 'command.ts'))).toBe(path.join(src, 'bin.ts'));
    const dist = path.join(root, 'packages', 'cli', 'dist');
    expect(cliEntryPath(path.join(dist, 'connect', 'command.js'))).toBe(path.join(dist, 'bin.js'));
  });

  it('is dist/bin.js in the installed package, from the entry or a chunk', () => {
    const dist = path.join(root, 'node_modules', 'relaybook', 'dist');
    expect(cliEntryPath(path.join(dist, 'chunk-ABC.js'))).toBe(path.join(dist, 'bin.js'));
    expect(cliEntryPath(path.join(dist, 'bin.js'))).toBe(path.join(dist, 'bin.js'));
  });
});

describe('connect from a package runner’s temporary folder', () => {
  const npx = (): { cli: string; hook: string; timeout: Record<string, number> } => {
    const pkg = path.join(root, 'npm-cache', '_npx', '0123abcd', 'node_modules', 'relaybook');
    return {
      cli: path.join(pkg, 'dist', 'bin.js'),
      hook: path.join(pkg, 'dist', 'hooks', 'hook.js'),
      timeout: entryPaths().timeout,
    };
  };
  const ctx = (): ReturnType<typeof createContext> =>
    createContext({
      out: () => undefined,
      err: () => undefined,
      env,
      cwd: project,
      tty: false,
      now: () => Date.UTC(2026, 10, 18),
    });

  it('warns on a dry run and writes nothing', () => {
    const r = runConnect(ctx(), 'claude-code', { write: false, paths: npx() });
    expect(r.text.join('\n')).toContain('This relaybook runs from a temporary npx folder');
    expect(r.text.join('\n')).toContain('npm install -g relaybook');
    expect(r.json).toMatchObject({ status: 'plan', written: false });
    expect((r.json as { warning?: string }).warning).toContain('npx');
    expect(readdirSync(project)).toEqual([]);
  });

  it.each(['claude-code', 'codex'] as const)(
    'refuses --write for %s before reading or writing anything',
    (tool) => {
      let caught: unknown;
      try {
        runConnect(ctx(), tool, { write: true, paths: npx() });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(CliError);
      expect((caught as CliError).exit).toBe(EXIT.usage);
      expect((caught as CliError).code).toBe('temporary-install');
      expect((caught as CliError).fix).toContain(`relaybook connect ${tool} --write`);
      expect(readdirSync(project)).toEqual([]);
      expect(existsSync(env['RELAYBOOK_HOME'] ?? '')).toBe(false);
    },
  );

  it('still writes from an ordinary install, and a disconnect from npx still works', async () => {
    const installed = path.join(root, 'prefix', 'lib', 'node_modules', 'relaybook', 'dist');
    const paths = {
      cli: path.join(installed, 'bin.js'),
      hook: path.join(installed, 'hooks', 'hook.js'),
      timeout: entryPaths().timeout,
    };
    expect(runConnect(ctx(), 'claude-code', { write: true, paths }).json).toMatchObject({
      status: 'connected',
    });
    // Recovery: whatever path disconnect runs from, it finds Relaybook's entries by shape.
    runDisconnect(ctx(), 'claude-code', { write: true, paths: npx() });
    expect(existsSync(path.join(project, '.mcp.json'))).toBe(false);
    expect((await run(['connect', 'claude-code'])).code).toBe(EXIT.ok);
  });
});

describe('runnerCache', () => {
  it.each([
    String.raw`C:\Users\u\AppData\Local\npm-cache\_npx\9f86d081\node_modules\relaybook\dist\bin.js`,
    '/home/u/.npm/_npx/9f86d081/node_modules/relaybook/dist/hooks/hook.js',
    '/home/u/.cache/pnpm/dlx/abc/node_modules/relaybook/dist/bin.js',
    '/Users/u/Library/Caches/pnpm/dlx/abc/node_modules/relaybook/dist/bin.js',
    String.raw`C:\Users\u\AppData\Local\pnpm-cache\dlx\abc\node_modules\relaybook\dist\bin.js`,
    '/tmp/xfs-1a2b3c/dlx-4242/node_modules/relaybook/dist/bin.js',
    '/tmp/bunx-1000-relaybook@0.1.0/node_modules/relaybook/dist/bin.js',
  ])('names the runner for %s', (p) => {
    expect(runnerCache([p])).toMatchObject({ path: p });
  });

  it.each([
    String.raw`C:\Users\u\AppData\Roaming\npm\node_modules\relaybook\dist\bin.js`,
    '/usr/local/lib/node_modules/relaybook/dist/bin.js',
    '/home/u/.local/share/pnpm/global/5/node_modules/relaybook/dist/bin.js',
    '/home/u/project/node_modules/relaybook/dist/bin.js',
    String.raw`C:\src\relaybook\packages\cli\src\bin.ts`,
    '/home/u/dlx/node_modules/relaybook/dist/bin.js',
    '/home/u/my_npx/relaybook/packages/cli/dist/bin.js',
    '/tmp/runner work/prefix/lib/node_modules/relaybook/dist/bin.js',
  ])('accepts %s', (p) => {
    expect(runnerCache([p])).toBeNull();
  });

  it.each([
    [
      'win32',
      String.raw`C:\Users\U\AppData\Local\NPM-CA~1\_NPX\9F86D0~1\NODE_M~1\relaybook\dist\bin.js`,
    ],
    [
      'win32',
      String.raw`C:\Users\U\AppData\Local\Temp\BUNX-1~1\node_modules\relaybook\dist\bin.js`,
    ],
    [
      'win32',
      String.raw`C:\Users\U\AppData\Local\Temp\xfs-1\DLX-4242\node_modules\relaybook\dist\bin.js`,
    ],
    ['darwin', '/Users/u/.npm/_NPX/9f86d081/node_modules/relaybook/dist/bin.js'],
  ] as const)('on %s, names the runner for %s in another letter case', (platform, p) => {
    expect(runnerCache([p], platform)).toMatchObject({ path: p });
  });

  it.each([
    ['linux', '/home/u/.npm/_NPX/9f86d081/node_modules/relaybook/dist/bin.js'],
    ['linux', '/tmp/BUNX-1000-relaybook@0.1.0/node_modules/relaybook/dist/bin.js'],
    ['win32', String.raw`C:\USERS\U\APPDATA\ROAMING\NPM\NODE_MODULES\RELAYBOOK\DIST\BIN.JS`],
    ['win32', String.raw`C:\SRC\RELAYBOOK\PACKAGES\CLI\DIST\BIN.JS`],
    ['darwin', '/USR/LOCAL/LIB/NODE_MODULES/RELAYBOOK/DIST/BIN.JS'],
    ['win32', String.raw`C:\Users\U\MY_NPX\relaybook\packages\cli\dist\bin.js`],
  ] as const)('on %s, accepts %s', (platform, p) => {
    expect(runnerCache([p], platform)).toBeNull();
  });
});
