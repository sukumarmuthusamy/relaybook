import type { Line, ParseContext, RelayEvent } from '@relaybook/core';
import { parseEvent } from '@relaybook/core';
import fc from 'fast-check';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { codexRoot, discoverRollouts } from './discover.ts';
import { codexAdapter } from './index.ts';
import { parseRollout } from './parse.ts';

const SESSION = '01a1eba8-85b2-74f0-a092-e82da06635f5';

function ctx(over: Partial<ParseContext> = {}): ParseContext {
  return {
    tool: 'codex',
    session: SESSION,
    parent: null,
    startOffset: 0,
    project: (cwd) => `project:${cwd}`,
    // A file long quiet unless a test says otherwise.
    mtimeMs: 0,
    now: Date.UTC(2100, 0, 1),
    ...over,
  };
}

/** Records as rollout lines, with byte offsets as a file would give them. */
function lines(records: readonly unknown[]): Line[] {
  let offset = 0;
  return records.map((r) => {
    const text = JSON.stringify(r);
    const line = { offset, text };
    offset += Buffer.byteLength(text) + 1;
    return line;
  });
}

const T = '2026-11-17T22:37:35.800Z';
const meta = {
  timestamp: T,
  type: 'session_meta',
  payload: {
    id: SESSION,
    cwd: 'C:\\work\\demo',
    base_instructions: { text: 'SYSTEM PROMPT TEXT' },
    git: { branch: 'main' },
  },
};
const turn = {
  timestamp: T,
  type: 'turn_context',
  payload: { cwd: 'C:\\work\\demo', model: 'm-1' },
};
const message = (role: string, kinds: string[] | null, text: string): unknown => ({
  timestamp: T,
  type: 'response_item',
  payload: {
    type: 'message',
    role,
    content: [{ type: 'input_text', text }],
    ...(kinds === null
      ? {}
      : { internal_chat_message_metadata_passthrough: { content_item_kinds: kinds } }),
  },
});
const item = (body: Record<string, unknown>): unknown => ({
  timestamp: T,
  type: 'event_msg',
  payload: { type: 'item_completed', item: body },
});

const kinds = (events: readonly RelayEvent[]): string[] => events.map((e) => e.kind);

describe('parseRollout', () => {
  it('starts the session from its record, with the model from the first turn', () => {
    const r = parseRollout(lines([meta, turn]), ctx());
    expect(r.events).toEqual([
      expect.objectContaining({
        kind: 'session.start',
        cwd: 'C:\\work\\demo',
        model: 'm-1',
        branch: 'main',
        parent: null,
        project: 'project:C:\\work\\demo',
      }),
    ]);
    expect(JSON.stringify(r.events)).not.toContain('SYSTEM PROMPT');
  });

  it('waits for the first turn before writing the session start of a live file', () => {
    const now = Date.UTC(2026, 10, 17);
    const live = ctx({ mtimeMs: now, now });
    const early = parseRollout(lines([meta]), live);
    expect(early).toMatchObject({ events: [], holdFrom: 0 });
    expect(parseRollout(lines([meta, turn]), live)).toMatchObject({ holdFrom: null });
    // A file quiet for long enough is read as it is.
    const quiet = parseRollout(lines([meta]), ctx({ mtimeMs: 0, now }));
    expect(quiet.holdFrom).toBeNull();
    expect(quiet.events[0]).toMatchObject({ kind: 'session.start', model: null });
  });

  it('takes prompts only from messages labelled as typed by the user', () => {
    const r = parseRollout(
      lines([
        meta,
        message('user', ['user.text'], 'fix the test'),
        message('user', ['environments.environment_context'], '<environment_context>'),
        message('developer', ['hooks.additional_context'], 'PACKET FROM A HOOK'),
        message('user', ['user.text', 'hooks.additional_context'], 'MIXED'),
        message('user', null, 'NO LABEL'),
        message('user', [], 'EMPTY LABEL'),
        message('assistant', ['unknown'], 'an assistant message'),
        item({ type: 'UserMessage', content: [{ type: 'text', text: 'fix the test' }] }),
      ]),
      ctx(),
    );
    const prompts = r.events.flatMap((e) => (e.kind === 'prompt' ? [e.text] : []));
    expect(prompts).toEqual(['fix the test']);
    for (const t of ['environment_context', 'PACKET', 'MIXED', 'NO LABEL', 'EMPTY', 'assistant'])
      expect(JSON.stringify(r.events)).not.toContain(t);
    expect(r.skipped).toBe(7);
  });

  it('takes replies from final answers, not from progress notes', () => {
    const r = parseRollout(
      lines([
        item({
          type: 'AgentMessage',
          phase: 'commentary',
          content: [{ type: 'Text', text: 'on it' }],
        }),
        item({
          type: 'AgentMessage',
          phase: 'final_answer',
          content: [{ type: 'Text', text: 'done' }],
        }),
      ]),
      ctx(),
    );
    expect(r.events).toEqual([expect.objectContaining({ kind: 'reply', text: 'done' })]);
  });

  it('records commands with their exit code and never their output', () => {
    const r = parseRollout(
      lines([
        item({
          type: 'CommandExecution',
          command: ['powershell.exe', '-Command', 'node --test'],
          parsed_cmd: [{ type: 'unknown', cmd: 'node --test' }],
          status: 'failed',
          exit_code: 1,
          aggregated_output: 'OUTPUT THAT IS NEVER STORED',
        }),
        item({
          type: 'CommandExecution',
          command: ['sh', '-c', 'ls'],
          status: 'completed',
          exit_code: 0,
        }),
        item({ type: 'CommandExecution', parsed_cmd: [], status: 'failed' }),
      ]),
      ctx(),
    );
    expect(kinds(r.events)).toEqual(['tool.call', 'command', 'tool.call', 'command']);
    expect(r.events[0]).toMatchObject({ name: 'exec_command', summary: '$ node --test (failed)' });
    expect(r.events[1]).toMatchObject({ cmd: 'node --test', exit: 1, isTest: true });
    expect(r.events[3]).toMatchObject({ cmd: 'ls', exit: 0, isTest: false });
    expect(JSON.stringify(r.events)).not.toContain('OUTPUT');
    expect(r.bad).toBe(1);
  });

  it('records an edit per changed file, only when the change went through', () => {
    const r = parseRollout(
      lines([
        meta,
        item({
          type: 'FileChange',
          status: 'completed',
          changes: {
            'C:\\work\\demo\\calc.js': { type: 'update', unified_diff: 'DIFF' },
            'C:\\work\\demo\\new.js': { type: 'add', content: 'NEW CONTENT' },
            'C:\\work\\demo\\old.js': { type: 'delete' },
            'C:\\work\\demo\\odd.js': { type: 'rename' },
          },
        }),
        item({
          type: 'FileChange',
          status: 'failed',
          changes: { 'C:\\work\\demo\\x.js': { type: 'update' } },
        }),
      ]),
      ctx(),
    );
    const edits = r.events.filter((e) => e.kind === 'file.edit');
    expect(edits.map((e) => [e.path, e.op])).toEqual([
      ['C:\\work\\demo\\calc.js', 'edit'],
      ['C:\\work\\demo\\new.js', 'create'],
      ['C:\\work\\demo\\old.js', 'delete'],
    ]);
    expect(r.unknown).toBe(1);
    expect(r.events.filter((e) => e.kind === 'tool.call').at(-1)).toMatchObject({
      summary: 'edit C:\\work\\demo\\x.js (failed)',
    });
    expect(JSON.stringify(r.events)).not.toMatch(/DIFF|NEW CONTENT/);
  });

  it('counts tokens from each token count record', () => {
    const r = parseRollout(
      lines([
        { timestamp: T, type: 'event_msg', payload: { type: 'token_count', info: null } },
        {
          timestamp: T,
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: { last_token_usage: { input_tokens: 10, output_tokens: 2 } },
            rate_limits: { rate_limit_reached_type: 'primary' },
          },
        },
      ]),
      ctx(),
    );
    expect(r.events).toEqual([
      expect.objectContaining({ kind: 'usage', inputTokens: 10, outputTokens: 2, costUsd: null }),
    ]);
    // A limit field is never read as a stop: its meaning isn't documented.
    expect(r.events.some((e) => e.kind === 'stop')).toBe(false);
  });

  it("trusts nothing in another session's record", () => {
    const r = parseRollout(lines([{ ...meta, payload: { ...meta.payload, id: 'other' } }]), ctx());
    expect(r.events).toEqual([]);
    expect(r.bad).toBe(1);
  });

  it('takes the project from the index for a read that starts past the first line', () => {
    const r = parseRollout(
      lines([
        item({
          type: 'AgentMessage',
          phase: 'final_answer',
          content: [{ type: 'Text', text: 'x' }],
        }),
      ]),
      ctx({ startOffset: 500, known: { project: 'known-project' } }),
    );
    expect(r.events[0]?.project).toBe('known-project');
  });

  it('counts bad lines and unknown types, and never throws', () => {
    const r = parseRollout(
      [
        { offset: 0, text: 'not json' },
        { offset: 9, text: '[]' },
        { offset: 12, text: '{"type":"x"}' },
        { offset: 25, text: '{"type":"session_meta","payload":{},"timestamp":"never"}' },
        {
          offset: 80,
          text: '{"type":"brand_new","payload":{},"timestamp":"2026-11-17T00:00:00Z"}',
        },
        { offset: 150, text: '' },
      ],
      ctx(),
    );
    expect(r).toMatchObject({ bad: 4, unknown: 1, events: [] });
    fc.assert(
      fc.property(fc.array(fc.oneof(fc.string(), fc.json())), (texts) => {
        const got = parseRollout(
          texts.map((text, i) => ({ offset: i * 10, text })),
          ctx(),
        );
        for (const e of got.events) expect(parseEvent(e)).toEqual(e);
      }),
    );
  });
});

describe('discoverRollouts', () => {
  it('finds rollouts by date folder, preferring the plain file of a session', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'rb-codex-'));
    try {
      const day = path.join(root, 'sessions', '2026', '11', '17');
      mkdirSync(day, { recursive: true });
      const a = 'rollout-2026-11-17T10-00-00-01a1eba8-85b2-74f0-a092-e82da06635f5.jsonl';
      const b = 'rollout-2026-11-17T09-00-00-01a1ebaa-6927-79a3-a736-d74fa464491e.jsonl.zst';
      for (const f of [a, `${a}.zst`, b, 'rollout-bad.jsonl', 'notes.txt'])
        writeFileSync(path.join(day, f), '');
      mkdirSync(path.join(root, 'sessions', 'misc'), { recursive: true });
      const found = discoverRollouts(root);
      expect(found.map((f) => [path.basename(f.path), f.encoding ?? 'plain'])).toEqual([
        [b, 'zstd'],
        [a, 'plain'],
      ]);
      expect(found[1]?.session).toBe(SESSION);
      expect(discoverRollouts(path.join(root, 'missing'))).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('uses CODEX_HOME, or ~/.codex', () => {
    expect(codexRoot({ CODEX_HOME: 'X' }, 'H')).toBe('X');
    expect(codexRoot({}, homedir())).toBe(path.join(homedir(), '.codex'));
  });
});

describe('findRollout', () => {
  it('goes to the day folders of the id, prefers the plain file, and falls back to a listing', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'rb-codex-'));
    try {
      // The id is a UUIDv7: its first 48 bits are the start time in ms.
      const ms = Number.parseInt(SESSION.replace(/-/g, '').slice(0, 12), 16);
      const t = new Date(ms);
      const dayOf = (d: Date): string =>
        path.join(
          root,
          'sessions',
          String(d.getUTCFullYear()),
          String(d.getUTCMonth() + 1).padStart(2, '0'),
          String(d.getUTCDate()).padStart(2, '0'),
        );
      const name = `rollout-2026-11-17T10-00-00-${SESSION}.jsonl`;
      mkdirSync(dayOf(t), { recursive: true });
      writeFileSync(path.join(dayOf(t), `${name}.zst`), '');
      expect(codexAdapter(root).sessionFile?.(SESSION)).toMatchObject({
        session: SESSION,
        encoding: 'zstd',
      });
      writeFileSync(path.join(dayOf(t), name), '');
      const plain = codexAdapter(root).sessionFile?.(SESSION);
      expect(plain?.path).toBe(path.join(dayOf(t), name));
      expect(plain?.encoding).toBeUndefined();
      expect(codexAdapter(root).sessionFile?.('01a1ebaa-6927-79a3-a736-d74fa464491e')).toBeNull();
      // A folder far from the id's day is found by the full listing.
      rmSync(path.join(root, 'sessions'), { recursive: true });
      const far = path.join(root, 'sessions', '2020', '01', '01');
      mkdirSync(far, { recursive: true });
      writeFileSync(path.join(far, name), '');
      expect(codexAdapter(root).sessionFile?.(SESSION)?.path).toBe(path.join(far, name));
      // An id that isn't a UUIDv7 can't name a folder, and a listing finds nothing for it.
      expect(codexAdapter(root).sessionFile?.('not-an-id')).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
