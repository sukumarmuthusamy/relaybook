// The hook entry as a tool runs it: a child process with JSON on stdin. Whatever goes wrong,
// it exits 0 with nothing on stdout, inside its time limit.

import {
  Logger,
  Masker,
  ProjectResolver,
  homeAt,
  lockState,
  readJournalFile,
  sync,
} from '@relaybook/core';
import { claudeCodeAdapter } from '@relaybook/adapters';
import { spawn } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OPEN } from '@relaybook/core';

const FIXTURE = path.join(import.meta.dirname, '../../adapters/fixtures/claude-code/2.1.318');
const SRC = path.join(import.meta.dirname, 'hook.ts');
const DIST = path.join(import.meta.dirname, '../dist/bundle/hook.js');
const NEWEST = '0f33c8fe-bca8-48cc-b147-cc71d02040a5';
const DEMO = String.raw`C:\work\demo`;

interface Out {
  code: number | null;
  stdout: string;
  stderr: string;
  ms: number;
}

/** Runs the entry. `stdin` null leaves the pipe open and never writes (a tool that hangs). */
function hook(
  entry: 'source' | 'built',
  args: string[],
  stdin: string | null,
  env: NodeJS.ProcessEnv,
): Promise<Out> {
  const argv = entry === 'source' ? ['--conditions=source', SRC, ...args] : [DIST, ...args];
  const started = performance.now();
  return new Promise((resolve) => {
    const child = spawn(process.execPath, argv, { env, windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString('utf8')));
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString('utf8')));
    child.on('close', (code) => {
      resolve({ code, stdout, stderr, ms: Math.round(performance.now() - started) });
    });
    if (stdin !== null) child.stdin.end(stdin);
    // A tool that never closes stdin: the entry must not wait for it forever.
    else setTimeout(() => child.kill(), 10_000).unref();
  });
}

let root: string;
let home: string;
let env: NodeJS.ProcessEnv;
beforeAll(() => {
  root = mkdtempSync(path.join(tmpdir(), 'rb-entry-'));
  home = path.join(root, 'home');
  cpSync(FIXTURE, path.join(root, 'claude'), { recursive: true });
  env = {
    RELAYBOOK_HOME: home,
    CLAUDE_CONFIG_DIR: path.join(root, 'claude'),
    CODEX_HOME: path.join(root, 'codex'),
    HOME: path.join(root, 'user'),
    USERPROFILE: path.join(root, 'user'),
    RELAYBOOK_HOOK_SYNC: '0',
    PATH: process.env['PATH'] ?? '',
    SYSTEMROOT: process.env['SYSTEMROOT'] ?? '',
  };
  const h = homeAt(home);
  const masker = new Masker();
  sync({
    home: h,
    adapters: [claudeCodeAdapter(path.join(root, 'claude'))],
    masker,
    log: new Logger({ dir: h.logs, maxBytes: 100_000, keep: 1, mask: (t) => masker.mask(t) }),
    projects: new ProjectResolver(() => null),
    now: () => Date.UTC(2026, 10, 18),
  });
});
afterAll(async () => {
  // A stop can start a background sync that outlives its test and still holds files in the
  // data folder. On Windows removing a folder with an open file fails with EBUSY or EPERM,
  // so wait for the writer lock to be free, and retry the removal for any file still closing.
  const lock = homeAt(home).lock;
  const deadline = Date.now() + 20_000;
  while (lockState(lock) !== 'free' && Date.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, 200));
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

const call = (o: Record<string, unknown> = {}): string =>
  JSON.stringify({ session_id: 'asking-session-1', cwd: DEMO, ...o });

describe.each(['source', 'built'] as const)('the %s hook entry never fails or blocks', (entry) => {
  (entry === 'built' ? describe.runIf(existsSync(DIST)) : describe)('cases', () => {
    const fresh = (): NodeJS.ProcessEnv => ({
      ...env,
      RELAYBOOK_HOME: mkdtempSync(path.join(root, 'h-')),
    });

    it('takes a stop: exit 0, nothing printed, one line spooled', async () => {
      const e = fresh();
      const r = await hook(entry, ['claude-code', 'Stop'], call({ hook_event_name: 'Stop' }), e);
      expect(r).toMatchObject({ code: 0, stdout: '' });
      const spool = path.join(e['RELAYBOOK_HOME'] ?? '', 'spool', 'claude-code.jsonl');
      expect(readFileSync(spool, 'utf8').trim().split('\n')).toHaveLength(1);
    });

    it('answers bad stdin, odd arguments and no arguments with exit 0 and nothing', async () => {
      const e = fresh();
      for (const [args, input] of [
        [['claude-code', 'Stop'], '{not json'],
        [['claude-code', 'Stop'], ''],
        [['claude-code', 'Stop'], 'x'.repeat(3_000_000)],
        [['claude-code', 'Stop'], '[]'],
        [['claude-code', 'SessionStart'], call({ session_id: '../../x', source: 'startup' })],
        [['nobody', 'Stop'], call()],
        [['claude-code', 'Nothing'], call()],
        [['claude-code'], call()],
        [[], call()],
      ] as [string[], string][]) {
        const r = await hook(entry, args, input, e);
        expect(r, JSON.stringify(args)).toMatchObject({ code: 0, stdout: '' });
      }
    });

    it('gives up on a tool that never closes stdin, inside its limit, with a log code', async () => {
      const e = fresh();
      const r = await hook(entry, ['claude-code', 'Stop'], null, e);
      expect(r).toMatchObject({ code: 0, stdout: '' });
      expect(r.ms).toBeLessThan(4_000);
      const log = readFileSync(path.join(e['RELAYBOOK_HOME'] ?? '', 'logs', 'hook.jsonl'), 'utf8');
      expect(JSON.parse(log.trim().split('\n').at(-1) ?? '{}')).toMatchObject({
        code: 'timeout',
        event: 'Stop',
      });
    });

    it('with no usable data folder, still exits 0 and prints nothing', async () => {
      const rel = await hook(entry, ['claude-code', 'Stop'], call(), {
        ...env,
        RELAYBOOK_HOME: 'relative/home',
      });
      expect(rel).toMatchObject({ code: 0, stdout: '' });
      const blocked = path.join(root, `blocked-${entry}`);
      writeFileSync(blocked, 'a file where the folder should be');
      const file = await hook(entry, ['codex', 'SessionEnd'], call(), {
        ...env,
        RELAYBOOK_HOME: blocked,
      });
      expect(file).toMatchObject({ code: 0, stdout: '' });
    });

    it('hands a new session the earlier one at start, fenced', async () => {
      const r = await hook(entry, ['codex', 'SessionStart'], call({ source: 'startup' }), env);
      expect(r.code).toBe(0);
      expect(r.stdout).toContain(`Source: claude-code session ${NEWEST}`);
      expect(r.stdout.split('\n').filter((l) => l.startsWith(OPEN))).toHaveLength(1);
      // Nothing on stderr either: Node's SQLite warning is filtered.
      expect(r.stderr).toBe('');
    });

    it('prints nothing at start when the index is damaged', async () => {
      const bad = path.join(root, `damaged-${entry}`);
      mkdirSync(bad, { recursive: true });
      writeFileSync(path.join(bad, 'index.db'), 'not a database'.repeat(500));
      const r = await hook(entry, ['claude-code', 'SessionStart'], call({ source: 'startup' }), {
        ...env,
        RELAYBOOK_HOME: bad,
      });
      expect(r).toMatchObject({ code: 0, stdout: '' });
    });
  });
});

// The one test that lets a stop start a background sync. It needs the built entry and a
// fresh build of core, so it only runs when asked for.
const e2e = existsSync(DIST) && process.env['RELAYBOOK_TEST_DIST'] === '1';
describe.runIf(e2e)('a stop starts a sync that takes the spool', () => {
  it('moves the stop line into the journal without the hook waiting', async () => {
    const e = Object.fromEntries(Object.entries(env).filter(([k]) => k !== 'RELAYBOOK_HOOK_SYNC'));
    const r = await hook('built', ['claude-code', 'Stop'], call({ session_id: NEWEST }), e);
    expect(r).toMatchObject({ code: 0, stdout: '' });
    const spool = path.join(home, 'spool', 'claude-code.jsonl');
    const file = path.join(home, 'journal', 'claude-code', `${NEWEST}.jsonl`);
    const deadline = Date.now() + 20_000;
    let stops = 0;
    while (Date.now() < deadline) {
      stops = readJournalFile(file).events.filter((x) => x.kind === 'stop').length;
      if (stops > 0 && !existsSync(spool)) break;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    expect(stops).toBe(1);
    expect(existsSync(spool)).toBe(false);
  });
});
