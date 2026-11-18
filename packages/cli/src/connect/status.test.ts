import { homeAt } from '@relaybook/core';
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runDoctor } from '../doctor.ts';
import { createContext } from '../context.ts';
import type { Io } from '../io.ts';
import { applyConnect } from './engine.ts';
import type { EntryPaths } from './entries.ts';
import { realFs } from './fs.ts';
import { checkConnection, checkHookLog, checkRestores, checkSpool } from './status.ts';

let root: string;
let project: string;
let home: ReturnType<typeof homeAt>;
let paths: EntryPaths;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'rb-status-'));
  project = path.join(root, 'project');
  mkdirSync(project);
  home = homeAt(path.join(root, 'home'));
  // Real files, so "the path exists" is true until a test removes one.
  mkdirSync(path.join(root, 'rb'));
  paths = {
    hook: path.join(root, 'rb', 'hook.js'),
    cli: path.join(root, 'rb', 'bin.js'),
    timeout: { SessionStart: 5, Stop: 3, StopFailure: 3, SessionEnd: 2 },
  };
  writeFileSync(paths.hook, '');
  writeFileSync(paths.cli, '');
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const connect = (tool: 'claude-code' | 'codex'): void => {
  applyConnect({ home, fs: realFs, now: () => Date.UTC(2026, 10, 17), paths }, tool, project);
};

describe('doctor: connection', () => {
  it('says not connected, connected, partly connected, or pointing at a missing path', () => {
    expect(checkConnection('claude-code', project)).toMatchObject({ level: 'ok' });
    expect(checkConnection('claude-code', project).detail).toContain('not connected');
    connect('claude-code');
    expect(checkConnection('claude-code', project)).toMatchObject({
      level: 'ok',
      detail: '4 hooks and the MCP server registered in this project.',
    });
    // Another tool's hooks aren't this tool's.
    expect(checkConnection('codex', project).detail).toContain('not connected');

    // The user removes one hook by hand: partly connected, with the fix.
    const file = path.join(project, '.claude', 'settings.local.json');
    const s = JSON.parse(readFileSync(file, 'utf8')) as { hooks: Record<string, unknown> };
    Reflect.deleteProperty(s.hooks, 'Stop');
    writeFileSync(file, JSON.stringify(s));
    const partly = checkConnection('claude-code', project);
    expect(partly.level).toBe('warn');
    expect(partly.detail).toContain('no hook for Stop');
    expect(partly.fix).toBe('relaybook connect claude-code --write');

    connect('claude-code');
    rmSync(paths.hook);
    const moved = checkConnection('claude-code', project);
    expect(moved.level).toBe('warn');
    expect(moved.detail).toContain('is gone');
  });

  it('reads a broken file as a warning and does not touch it', () => {
    writeFileSync(path.join(project, '.mcp.json'), '{ nope');
    const c = checkConnection('claude-code', project);
    expect(c.level).toBe('warn');
    expect(c.detail).toContain('.mcp.json can not be read as JSON');
  });
});

describe('doctor: spool, hook log and restores', () => {
  const NOW = Date.UTC(2026, 10, 18);

  it('counts waiting lines, and warns when they have waited over a day', () => {
    expect(checkSpool(home, NOW)).toMatchObject({ level: 'ok', detail: 'no hook lines waiting.' });
    mkdirSync(home.spool, { recursive: true });
    const f = path.join(home.spool, 'codex.jsonl');
    writeFileSync(f, '{"a":1}\n{"a":2}\n');
    utimesSync(f, NOW / 1000 - 60, NOW / 1000 - 60);
    expect(checkSpool(home, NOW)).toMatchObject({ level: 'ok' });
    expect(checkSpool(home, NOW).detail).toContain('2 hook line(s) waiting');
    utimesSync(f, NOW / 1000 - 3 * 86_400, NOW / 1000 - 3 * 86_400);
    expect(checkSpool(home, NOW)).toMatchObject({ level: 'warn', fix: 'relaybook sync' });
  });

  it('reports hook problems from the last day only', () => {
    expect(checkHookLog(home, NOW).level).toBe('ok');
    mkdirSync(home.logs, { recursive: true });
    const f = path.join(home.logs, 'hook.jsonl');
    appendFileSync(f, `${JSON.stringify({ at: NOW - 1000, code: 'timeout' })}\n`);
    appendFileSync(f, `${JSON.stringify({ at: NOW - 2000, code: 'timeout' })}\n`);
    appendFileSync(f, `${JSON.stringify({ at: NOW - 5 * 86_400_000, code: 'input' })}\n{cut`);
    const c = checkHookLog(home, NOW);
    expect(c.level).toBe('warn');
    expect(c.detail).toContain('timeout x2');
    expect(c.detail).not.toContain('input');
  });

  it('fails until a file a failed connect could not restore is put back', () => {
    const dir = path.join(home.root, 'connect');
    mkdirSync(dir, { recursive: true });
    const file = path.join(project, 'x.json');
    const backup = path.join(root, 'x.json.bak');
    writeFileSync(file, 'changed');
    writeFileSync(backup, 'original');
    writeFileSync(
      path.join(dir, 'k.codex.failed.json'),
      JSON.stringify({ v: 1, files: [{ file, backup }] }),
    );
    const bad = checkRestores(home);
    expect(bad.level).toBe('fail');
    expect(bad.fix).toBe(`copy ${backup} over ${file}`);
    writeFileSync(file, 'original');
    expect(checkRestores(home).level).toBe('ok');
  });
});

describe('relaybook doctor', () => {
  it('lists the connection of each tool in the current folder', () => {
    const io: Io = {
      out: () => undefined,
      err: () => undefined,
      env: {
        RELAYBOOK_HOME: home.root,
        CLAUDE_CONFIG_DIR: path.join(root, 'claude'),
        CODEX_HOME: path.join(root, 'codex'),
        HOME: root,
        USERPROFILE: root,
        PATH: process.env['PATH'] ?? '',
      },
      cwd: project,
      tty: false,
      now: () => Date.UTC(2026, 10, 18),
    };
    const out = runDoctor(createContext(io));
    const names = (out.json as { checks: { name: string }[] }).checks.map((c) => c.name);
    expect(names).toContain('connect claude-code');
    expect(names).toContain('connect codex');
  });
});
