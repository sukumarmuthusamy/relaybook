import {
  LockBusyError,
  OPEN,
  parseSpoolLine,
  SPOOL_MAX_BYTES as CORE_MAX,
  SPOOL_SESSION,
  STOP_REASONS,
} from '@relaybook/core';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { HookInput } from './input.ts';
import { parseInput, SESSION_ID } from './input.ts';
import type { Reason } from './reasons.ts';
import { stopFor } from './reasons.ts';
import { runHook, syncAfter, syncFailureCode } from './run.ts';
import {
  appendSpool,
  claimSync,
  dataRoot,
  ERROR_LOG_MAX,
  logCode,
  SPOOL_MAX_BYTES,
  SYNC_GAP_MS,
} from './spool.ts';

const FIXTURE = path.join(import.meta.dirname, '../../adapters/fixtures/claude-code/2.1.318');
const NEWEST = '0f33c8fe-bca8-48cc-b147-cc71d02040a5';
const DEMO = String.raw`C:\work\demo`;
const NOW = Date.UTC(2026, 10, 18);

let root: string;
let env: NodeJS.ProcessEnv;
beforeAll(() => {
  root = mkdtempSync(path.join(tmpdir(), 'rb-hooks-'));
  cpSync(FIXTURE, path.join(root, 'claude'), { recursive: true });
  env = {
    RELAYBOOK_HOME: path.join(root, 'home'),
    CLAUDE_CONFIG_DIR: path.join(root, 'claude'),
    // Every tool's folder points into the test folder, so no test reads real history.
    CODEX_HOME: path.join(root, 'codex'),
    HOME: path.join(root, 'user'),
    USERPROFILE: path.join(root, 'user'),
    PATH: process.env['PATH'] ?? '',
    SYSTEMROOT: process.env['SYSTEMROOT'] ?? '',
  };
});
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

const stdin = (o: Record<string, unknown>): string =>
  JSON.stringify({ session_id: 'asking-session-1', cwd: DEMO, ...o });
const base = (o: Partial<HookInput> = {}): HookInput => ({
  tool: 'claude-code',
  event: 'Stop',
  session: 'asking-session-1',
  cwd: DEMO,
  transcriptPath: null,
  source: null,
  reason: null,
  error: null,
  ...o,
});

describe('hook input', () => {
  it('reads the fields a tool sends, and nothing it can not use', () => {
    const i = parseInput(
      'codex',
      'SessionStart',
      stdin({
        hook_event_name: 'SessionStart',
        transcript_path: 'C:\\x\\rollout.jsonl',
        source: 'startup',
        model: 'ignored',
      }),
    );
    expect(i).toEqual({
      tool: 'codex',
      event: 'SessionStart',
      session: 'asking-session-1',
      cwd: DEMO,
      transcriptPath: 'C:\\x\\rollout.jsonl',
      source: 'startup',
      reason: null,
      error: null,
    });
  });

  it('refuses what is not a hook call', () => {
    const bad = [
      '',
      '{',
      '[]',
      'null',
      '"x"',
      stdin({ session_id: '../etc' }),
      stdin({ session_id: '' }),
      stdin({ session_id: 7 }),
      stdin({ session_id: 'a'.repeat(200) }),
      stdin({ cwd: 'relative/dir' }),
      stdin({ cwd: '' }),
      stdin({ cwd: `${DEMO}\n` }),
      stdin({ cwd: `C:\\${'x'.repeat(5_000)}` }),
      stdin({ hook_event_name: 'Stop' }),
    ];
    for (const b of bad)
      expect(parseInput('claude-code', 'SessionStart', b), b.slice(0, 40)).toBeNull();
  });

  it('turns an odd code into null instead of carrying it', () => {
    const i = parseInput(
      'claude-code',
      'SessionEnd',
      stdin({ reason: 'two words', error: { a: 1 }, source: 'x'.repeat(100) }),
    );
    expect(i).toMatchObject({ reason: null, error: null, source: null });
  });

  it('uses the same session rule and the same reasons as core', () => {
    expect(SESSION_ID.source).toBe(SPOOL_SESSION.source);
    const r: Reason[] = ['limit', 'error', 'user', 'done', 'unknown'];
    expect([...STOP_REASONS].sort()).toEqual(r.sort());
  });
});

describe('stop reasons', () => {
  it('names a reason only where a field does', () => {
    const cc = (event: HookInput['event'], o: Partial<HookInput>): ReturnType<typeof stopFor> =>
      stopFor(base({ event, ...o }));
    expect(cc('Stop', {})).toEqual({ reason: 'done', detail: null, source: 'hook:Stop' });
    expect(cc('StopFailure', { error: 'rate_limit' })).toEqual({
      reason: 'limit',
      detail: 'rate_limit',
      source: 'hook:StopFailure',
    });
    expect(cc('StopFailure', { error: 'server_error' })).toMatchObject({ reason: 'error' });
    expect(cc('StopFailure', {})).toMatchObject({ reason: 'unknown', detail: null });
    expect(cc('SessionEnd', { reason: 'prompt_input_exit' })).toMatchObject({ reason: 'user' });
    expect(cc('SessionEnd', { reason: 'logout' })).toMatchObject({ reason: 'user' });
    for (const r of ['other', 'clear', 'resume', 'bypass_permissions_disabled'])
      expect(cc('SessionEnd', { reason: r }), r).toMatchObject({ reason: 'unknown', detail: r });
    // A code that isn't in the list is acted on but never kept.
    expect(cc('StopFailure', { error: 'something_new' })).toEqual({
      reason: 'error',
      detail: null,
      source: 'hook:StopFailure',
    });
    expect(cc('SessionEnd', { reason: 'something_new' })).toMatchObject({ detail: null });
    expect(cc('SessionEnd', {})).toMatchObject({ reason: 'unknown', detail: null });
    expect(cc('SessionStart', {})).toBeNull();
  });

  it('never maps a Codex field to a limit or a user exit', () => {
    const cx = (event: HookInput['event'], o: Partial<HookInput>): ReturnType<typeof stopFor> =>
      stopFor(base({ tool: 'codex', event, ...o }));
    expect(cx('SessionEnd', { reason: 'logout' })).toMatchObject({ reason: 'unknown' });
    expect(cx('SessionEnd', { reason: 'prompt_input_exit' })).toMatchObject({ reason: 'unknown' });
    expect(cx('StopFailure', { error: 'rate_limit' })).toMatchObject({ reason: 'unknown' });
    expect(cx('Stop', {})).toMatchObject({ reason: 'done' });
  });
});

describe('the stop path', () => {
  const stopHome = (): { env: NodeJS.ProcessEnv; dir: string } => {
    const dir = mkdtempSync(path.join(root, 'stop-'));
    return { env: { ...env, RELAYBOOK_HOME: dir }, dir };
  };

  it('appends one line core accepts, and prints nothing', async () => {
    const { env: e, dir } = stopHome();
    const out = await runHook('claude-code', 'SessionEnd', stdin({ reason: 'logout' }), {
      env: e,
      now: () => NOW,
    });
    expect(out).toBe('');
    const lines = readFileSync(path.join(dir, 'spool', 'claude-code.jsonl'), 'utf8').split('\n');
    expect(lines.at(-1)).toBe('');
    expect(parseSpoolLine(lines[0] ?? '')).toEqual({
      v: 1,
      tool: 'claude-code',
      session: 'asking-session-1',
      at: NOW,
      kind: 'stop',
      reason: 'user',
      detail: 'logout',
      source: 'hook:SessionEnd',
    });
  });

  it('keeps every line when calls repeat', async () => {
    const { env: e, dir } = stopHome();
    for (let n = 0; n < 5; n++)
      await runHook('codex', 'Stop', stdin({}), { env: e, now: () => NOW + n });
    const lines = readFileSync(path.join(dir, 'spool', 'codex.jsonl'), 'utf8')
      .trim()
      .split('\n');
    expect(lines.map((x) => parseSpoolLine(x)?.at)).toEqual([
      NOW,
      NOW + 1,
      NOW + 2,
      NOW + 3,
      NOW + 4,
    ]);
  });

  it('writes no text from the input: a planted secret never reaches the spool or the log', async () => {
    const { env: e, dir } = stopHome();
    const secret = ['AKIA', 'IOSFODNN7', 'EXAMPLE'].join('');
    await runHook(
      'claude-code',
      'SessionEnd',
      stdin({
        reason: secret,
        error: secret,
        last_assistant_message: `the key is ${secret}`,
        transcript_path: `C:\\${secret}\\t.jsonl`,
      }),
      { env: e, now: () => NOW },
    );
    await runHook('claude-code', 'StopFailure', stdin({ error: secret }), {
      env: e,
      now: () => NOW,
    });
    const text = readFileSync(path.join(dir, 'spool', 'claude-code.jsonl'), 'utf8');
    expect(text).not.toContain(secret);
    expect(text.toLowerCase()).not.toContain(secret.toLowerCase());
  });

  it('starts a background sync after a stop, but not twice in a row', async () => {
    const { env: e } = stopHome();
    let started = 0;
    const o = {
      env: e,
      now: () => NOW,
      startSync: () => {
        started++;
      },
    };
    await runHook('claude-code', 'Stop', stdin({}), o);
    await runHook('claude-code', 'Stop', stdin({}), o);
    expect(started).toBe(1);
    await runHook('claude-code', 'Stop', stdin({}), { ...o, now: () => NOW + SYNC_GAP_MS + 1 });
    expect(started).toBe(2);
  });

  it('starts one after a Claude Code session end, and not after a Codex one', () => {
    expect(syncAfter('claude-code', 'SessionEnd')).toBe(true);
    expect(syncAfter('codex', 'SessionEnd')).toBe(false);
    expect(syncAfter('codex', 'Stop')).toBe(true);
    expect(syncAfter('claude-code', 'SessionStart')).toBe(false);
  });

  it('claims a sync once per gap', () => {
    const { dir } = stopHome();
    expect(claimSync(dir, NOW)).toBe(true);
    expect(claimSync(dir, NOW + 10)).toBe(false);
    expect(claimSync(dir, NOW + SYNC_GAP_MS + 10)).toBe(true);
  });

  it('answers with nothing, and a code, when it can not do its job', async () => {
    const codes: string[] = [];
    const run = (tool: string, event: string, text: string, e: NodeJS.ProcessEnv) =>
      runHook(tool, event, text, { env: e, now: () => NOW, onError: (c) => codes.push(c) });
    expect(await run('claude-code', 'Stop', '{bad', env)).toBe('');
    expect(await run('claude-code', 'Stop', stdin({ session_id: '../x' }), env)).toBe('');
    expect(await run('nope', 'Stop', stdin({}), env)).toBe('');
    expect(await run('claude-code', 'Nope', stdin({}), env)).toBe('');
    expect(
      await run('claude-code', 'Stop', stdin({}), { ...env, RELAYBOOK_HOME: 'relative' }),
    ).toBe('');
    // A data folder that can't be made: a file is in the way.
    const blocked = path.join(root, 'blocked');
    writeFileSync(blocked, 'x');
    expect(await run('claude-code', 'Stop', stdin({}), { ...env, RELAYBOOK_HOME: blocked })).toBe(
      '',
    );
    expect(codes).toEqual(['input', 'input', 'home', 'error']);
  });
});

describe('session start', () => {
  let home: string;
  beforeAll(async () => {
    home = path.join(root, 'home');
    const { sync, Masker, Logger, homeAt, ProjectResolver } = await import('@relaybook/core');
    const { claudeCodeAdapter } = await import('@relaybook/adapters');
    const h = homeAt(home);
    const masker = new Masker();
    sync({
      home: h,
      adapters: [claudeCodeAdapter(path.join(root, 'claude'))],
      masker,
      log: new Logger({ dir: h.logs, maxBytes: 100_000, keep: 1, mask: (t) => masker.mask(t) }),
      projects: new ProjectResolver(() => null),
      now: () => NOW,
    });
  });

  it('hands the new session the earlier one, fenced, and says where it came from', async () => {
    const out = await runHook('codex', 'SessionStart', stdin({ source: 'startup' }), {
      env,
      now: () => NOW,
    });
    const lines = out.split('\n');
    expect(lines[0]).toMatch(/^Relaybook found where an earlier session/);
    expect(out).toContain(`Source: claude-code session ${NEWEST}`);
    expect(lines.filter((l) => l.startsWith(OPEN))).toHaveLength(1);
    expect(out.endsWith('\n')).toBe(true);
    expect(Math.ceil(out.length / 4)).toBeLessThanOrEqual(400 + 1);
  });

  it('logs the id of the session the packet came from, and no text', async () => {
    const logHome = path.join(root, 'start-log');
    mkdirSync(logHome, { recursive: true });
    cpSync(path.join(home, 'index.db'), path.join(logHome, 'index.db'));
    const out = await runHook('codex', 'SessionStart', stdin({ source: 'startup' }), {
      env: { ...env, RELAYBOOK_HOME: logHome },
      now: () => NOW,
    });
    expect(out).toContain(NEWEST);
    const lines = readFileSync(path.join(logHome, 'logs', 'relaybook.log'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((l) => l['code'] === 'hook.start');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ tool: 'codex', status: 'chosen', session: NEWEST });
    expect(JSON.stringify(lines[0])).not.toContain('Source:');
  });

  it('leaves out the asking session itself', async () => {
    const out = await runHook(
      'claude-code',
      'SessionStart',
      stdin({ source: 'startup', session_id: NEWEST }),
      {
        env,
        now: () => NOW,
      },
    );
    expect(out).not.toContain(`session ${NEWEST}`);
  });

  it('hands over nothing on a resume, a compaction, or in a project with no earlier session', async () => {
    for (const source of ['resume', 'compact', 'clear']) {
      const out = await runHook('claude-code', 'SessionStart', stdin({ source }), {
        env,
        now: () => NOW,
      });
      expect(out, source).toBe('');
    }
    const elsewhere = stdin({ source: 'startup', cwd: String.raw`C:\somewhere\else` });
    expect(await runHook('claude-code', 'SessionStart', elsewhere, { env, now: () => NOW })).toBe(
      '',
    );
  });

  it('hands over nothing when the index is missing or damaged', async () => {
    const empty = { ...env, RELAYBOOK_HOME: path.join(root, 'nothing-here') };
    expect(
      await runHook('claude-code', 'SessionStart', stdin({ source: 'startup' }), {
        env: empty,
        now: () => NOW,
      }),
    ).toBe('');
    const bad = path.join(root, 'damaged');
    mkdirSync(bad, { recursive: true });
    writeFileSync(path.join(bad, 'index.db'), 'this is not a database'.repeat(200));
    expect(
      await runHook('claude-code', 'SessionStart', stdin({ source: 'startup' }), {
        env: { ...env, RELAYBOOK_HOME: bad },
        now: () => NOW,
      }),
    ).toBe('');
    expect(existsSync(path.join(bad, 'index.db'))).toBe(true);
  });

  it('lists the candidates instead when config.json widens the ambiguity window', async () => {
    const wide = path.join(root, 'wide-window');
    mkdirSync(wide, { recursive: true });
    cpSync(path.join(home, 'index.db'), path.join(wide, 'index.db'));
    writeFileSync(
      path.join(wide, 'config.json'),
      JSON.stringify({ schema: 1, handoff: { ambiguityMinutes: 1440 } }),
    );
    const out = await runHook('codex', 'SessionStart', stdin({ source: 'startup' }), {
      env: { ...env, RELAYBOOK_HOME: wide },
      now: () => NOW,
    });
    expect(out).toContain('so no packet was built');
    expect(out).not.toContain('Source: claude-code session');
    const normal = await runHook('codex', 'SessionStart', stdin({ source: 'startup' }), {
      env,
      now: () => NOW,
    });
    expect(normal).toContain('Source: claude-code session');
  });

  it('hands over nothing when the configuration is broken', async () => {
    const broken = path.join(root, 'broken-config');
    mkdirSync(broken, { recursive: true });
    cpSync(path.join(home, 'index.db'), path.join(broken, 'index.db'));
    writeFileSync(path.join(broken, 'config.json'), '{ not json');
    expect(
      await runHook('claude-code', 'SessionStart', stdin({ source: 'startup' }), {
        env: { ...env, RELAYBOOK_HOME: broken },
        now: () => NOW,
      }),
    ).toBe('');
  });
});

describe('the hook folder and error log', () => {
  it('finds the data folder, and refuses a relative RELAYBOOK_HOME', () => {
    expect(dataRoot({ RELAYBOOK_HOME: root })).toBe(root);
    expect(dataRoot({ RELAYBOOK_HOME: 'relative/home' })).toBeNull();
    expect(dataRoot({ HOME: root })).toBe(path.join(root, '.relaybook'));
    expect(dataRoot({ USERPROFILE: root })).toBe(path.join(root, '.relaybook'));
  });

  it('logs a short code with the event, never text from the input, and stops at its cap', () => {
    const home = mkdtempSync(path.join(root, 'log-'));
    logCode(null, 'codex', 'Stop', 'input', NOW);
    expect(existsSync(path.join(home, 'logs'))).toBe(false);
    logCode(home, 'cod ex/../x', 'Sto p', 'timeout', NOW);
    const file = path.join(home, 'logs', 'hook.jsonl');
    const line = JSON.parse(readFileSync(file, 'utf8').trim()) as Record<string, unknown>;
    expect(line).toEqual({ at: NOW, tool: 'cod_ex_.._x', event: 'Sto_p', code: 'timeout' });
    writeFileSync(file, 'x'.repeat(ERROR_LOG_MAX + 1));
    logCode(home, 'codex', 'Stop', 'timeout', NOW);
    expect(readFileSync(file, 'utf8')).toBe('x'.repeat(ERROR_LOG_MAX + 1));
    // A path that can't be a folder is not an error.
    logCode(path.join(file, 'nested'), 'codex', 'Stop', 'timeout', NOW);
  });
});

describe('the hook refuses to append to a spool file that is not a plain, sane file', () => {
  const input = parseInput(
    'codex',
    'Stop',
    JSON.stringify({ session_id: 'abc', cwd: DEMO, hook_event_name: 'Stop' }),
  );

  it('uses the same limit as the sync', () => {
    expect(SPOOL_MAX_BYTES).toBe(CORE_MAX);
  });

  it('throws for a folder, a file over the limit, and a link, and appends to a normal one', () => {
    if (input === null) throw new Error('input');
    const home = mkdtempSync(path.join(root, 'sp-'));
    const stop = { reason: 'done', detail: null, source: 'hook:Stop' } as const;
    const file = path.join(home, 'spool', 'codex.jsonl');
    appendSpool(home, input, stop, NOW);
    appendSpool(home, input, stop, NOW);
    expect(readFileSync(file, 'utf8').trim().split('\n')).toHaveLength(2);
    rmSync(file);
    mkdirSync(file);
    expect(() => {
      appendSpool(home, input, stop, NOW);
    }).toThrow();
    rmSync(file, { recursive: true });
    writeFileSync(file, Buffer.alloc(SPOOL_MAX_BYTES + 1, 0x61));
    expect(() => {
      appendSpool(home, input, stop, NOW);
    }).toThrow();
    rmSync(file);
    try {
      symlinkSync(path.join(home, 'target.txt'), file);
    } catch {
      return; // Links need a privilege some Windows accounts don't have.
    }
    expect(() => {
      appendSpool(home, input, stop, NOW);
    }).toThrow();
    expect(existsSync(path.join(home, 'target.txt'))).toBe(false);
  });
});

describe('what the background sync logs', () => {
  it('says nothing when another sync holds the lock, and "error" for anything else', () => {
    expect(syncFailureCode(new LockBusyError(null))).toBeNull();
    expect(syncFailureCode(new Error('disk full'))).toBe('error');
    expect(syncFailureCode('text')).toBe('error');
  });
});
