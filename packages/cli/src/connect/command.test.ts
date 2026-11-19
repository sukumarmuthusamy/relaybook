import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Io } from '../io.ts';
import { EXIT } from '../io.ts';
import { main } from '../main.ts';
import { cliEntryPath, entryPaths } from './command.ts';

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
