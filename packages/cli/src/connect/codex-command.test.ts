import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { resolveProgram } from '@relaybook/core';
import { afterAll, describe, expect, it } from 'vitest';
import type { EntryPaths } from './entries.ts';
import {
  codexCommand,
  codexMcpSnippet,
  hookEntry,
  ourHookEvent,
  parseCodexCommand,
} from './entries.ts';
import { ConnectError } from './jsonfile.ts';

const paths = (hook: string): EntryPaths => ({
  hook,
  cli: '/opt/rb/bin.js',
  timeout: { Stop: 3 },
});

// Paths a shell would act on if they were only wrapped in double quotes.
const HOSTILE = [
  '/tmp/foo$(id)/hook.js',
  '/tmp/`id`/hook.js',
  '/tmp/$HOME/hook.js',
  '/tmp/a"b/hook.js',
  "/tmp/it's here/hook.js",
  '/tmp/a\\b/hook.js',
  '/tmp/a;b&c|d>e<f/hook.js',
  '/tmp/%TEMP%/hook.js',
  '/tmp/a!b/hook.js',
  '/tmp/a b/(x)/hook.js',
];

describe('the Codex hook command on POSIX', () => {
  it.each(HOSTILE)('puts %s in single quotes, where nothing is special', (hook) => {
    const cmd = codexCommand(hook, 'Stop', 'linux');
    expect(cmd.startsWith("node '")).toBe(true);
    expect(cmd.endsWith("' codex Stop")).toBe(true);
    // The original path comes back, so disconnect and doctor find it again.
    expect(parseCodexCommand(cmd)).toEqual({ file: hook, event: 'Stop' });
  });

  it('refuses a control character or a line break', () => {
    for (const bad of [
      '/tmp/a\nb/hook.js',
      '/tmp/a\rb/hook.js',
      '/tmp/a\u0000b/hook.js',
      '/tmp/a\u001bb/hook.js',
    ])
      expect(() => codexCommand(bad, 'Stop', 'linux')).toThrow(ConnectError);
  });

  // A real POSIX shell: `sh` on PATH, or the one Git for Windows carries next to git.
  const findSh = (): string | null => {
    if (process.platform !== 'win32') return resolveProgram('sh');
    const git = resolveProgram('git');
    if (git === null) return null;
    for (const up of ['..', path.join('..', '..')]) {
      const candidate = path.join(path.dirname(git), up, 'usr', 'bin', 'sh.exe');
      if (existsSync(candidate)) return candidate;
    }
    return null;
  };
  const sh = findSh();
  const withSh = sh === null ? it.skip : it;
  withSh('is read back by a real shell as one argument, with nothing run', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'rb-sh-'));
    try {
      const marker = path.join(dir, 'marker');
      for (const name of [
        'plain',
        `a$(touch ${marker.split(path.sep).join('/')})b`,
        "it's",
        'a b',
      ]) {
        const cmd = codexCommand(path.posix.join('/x', name, 'hook.js'), 'Stop', 'linux');
        // Replace `node` with a program that prints its first argument.
        const out = execFileSync(
          sh ?? 'sh',
          ['-c', `printf %s ${cmd.slice('node '.length).split(' codex ')[0] ?? ''}`],
          {
            encoding: 'utf8',
          },
        );
        expect(out).toBe(path.posix.join('/x', name, 'hook.js'));
      }
      expect(() => {
        rmSync(marker);
      }).toThrow(); // The command substitution never ran.
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the Codex hook command on Windows', () => {
  it('keeps double quotes for a path with spaces and the characters both shells leave alone', () => {
    for (const hook of [
      String.raw`C:\Program Files\Relaybook\hook.js`,
      String.raw`C:\Users\A & B (x)\hook.js`,
      String.raw`C:\Users\a^b;c,d'e[f]\hook.js`,
      String.raw`C:\Users\Zoë\hook.js`,
    ]) {
      const cmd = codexCommand(hook, 'Stop', 'win32');
      expect(cmd).toBe(`node "${hook}" codex Stop`);
      expect(parseCodexCommand(cmd)).toEqual({ file: hook, event: 'Stop' });
    }
  });

  it.each([
    String.raw`C:\Users\%TEMP%\hook.js`,
    String.raw`C:\Users\a$b\hook.js`,
    String.raw`C:\Users\a` + '`' + String.raw`b\hook.js`,
    String.raw`C:\Users\a"b\hook.js`,
    String.raw`C:\Users\a!b\hook.js`,
    'C:\\Users\\a\nb\\hook.js',
  ])('refuses %j, which a Windows shell would act on', (hook) => {
    expect(() => codexCommand(hook, 'Stop', 'win32')).toThrow(ConnectError);
  });

  const winIt = process.platform === 'win32' ? it : it.skip;
  const probe = (...argv: string[]): string =>
    execFileSync(process.execPath, ['-p', 'process.argv.slice(1).join("|")', ...argv], {
      encoding: 'utf8',
    }).trim();

  winIt('is read by the real cmd.exe and PowerShell as one argument, with nothing expanded', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'rb-win-'));
    try {
      for (const name of ['A & B (x)', "a^b;c,d'e", 'plain dir']) {
        const hook = path.join(dir, name, 'hook.js');
        mkdirSync(path.dirname(hook), { recursive: true });
        writeFileSync(hook, '');
        const quoted =
          codexCommand(hook, 'Stop', 'win32').slice('node '.length).split(' codex ')[0] ?? '';
        const node = `"${process.execPath}"`;
        const line = `${node} -p "process.argv[1]" ${quoted}`;
        // cmd.exe, the way a tool starts a command string (`cmd /d /s /c "<line>"`).
        const viaCmd = spawnSync(
          process.env['ComSpec'] ?? 'cmd.exe',
          ['/d', '/s', '/c', `"${line}"`],
          {
            encoding: 'utf8',
            windowsVerbatimArguments: true,
          },
        );
        expect(viaCmd.stdout.trim()).toBe(hook);
        const viaPs = spawnSync(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-Command', `& ${node} -p "process.argv[1]" ${quoted}`],
          { encoding: 'utf8' },
        );
        expect(viaPs.stdout.trim()).toBe(hook);
      }
      expect(probe('a b', 'c')).toBe('a b|c');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the entry and its identification', () => {
  afterAll(() => undefined);

  it('writes the host platform form and recognises both forms', () => {
    const hook = process.platform === 'win32' ? String.raw`C:\rb\hook.js` : '/opt/rb/hook.js';
    const e = hookEntry('codex', 'Stop', paths(hook));
    expect(e['command']).toBe(codexCommand(hook, 'Stop'));
    expect(ourHookEvent('codex', e)).toBe('Stop');
    expect(ourHookEvent('codex', { type: 'command', command: `node "${hook}" codex Stop` })).toBe(
      'Stop',
    );
    expect(ourHookEvent('codex', { type: 'command', command: `node '${hook}' codex Stop` })).toBe(
      'Stop',
    );
    // Not ours: another program, another event, or something added after the command.
    for (const command of [
      `node '${hook}' codex Nope`,
      `node '${hook}' codex Stop; rm -rf x`,
      `node '/opt/rb/other.js' codex Stop`,
      `python '${hook}' codex Stop`,
    ])
      expect(ourHookEvent('codex', { type: 'command', command })).toBeNull();
  });

  it('refuses to write a hook path with a line break, for either tool form', () => {
    expect(() => hookEntry('codex', 'Stop', paths('/opt/a\nb/hook.js'))).toThrow(ConnectError);
  });

  it('hands over no MCP lines for a path a TOML literal string cannot hold', () => {
    expect(codexMcpSnippet({ ...paths('/x/hook.js'), cli: '/opt/rb/bin.js' })).not.toBeNull();
    expect(codexMcpSnippet({ ...paths('/x/hook.js'), cli: "/opt/r'b/bin.js" })).toBeNull();
    expect(codexMcpSnippet({ ...paths('/x/hook.js'), cli: '/opt/r\nb/bin.js' })).toBeNull();
    expect(codexMcpSnippet({ ...paths('/x/hook.js'), cli: '/opt/r\u0000b/bin.js' })).toBeNull();
  });
});
