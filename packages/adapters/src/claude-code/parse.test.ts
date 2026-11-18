import type { Line, ParseContext, RelayEvent } from '@relaybook/core';
import { parseEvent, readNewLines } from '@relaybook/core';
import fc from 'fast-check';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { claudeCodeAdapter, discoverTranscripts, subagentSession } from './index.ts';
import { HOLD_MS, parseLines, SKIPPED_TYPES } from './parse.ts';
import { exitCodeOf, isTestCommand, oneLine, summarize } from './summary.ts';

export const FIXTURE_ROOT = path.join(import.meta.dirname, '../../fixtures/claude-code/2.1.318');
const PROJECT = path.join(FIXTURE_ROOT, 'projects', 'C--work-demo');
const MAIN = '5959ae9d-0375-4871-b06c-8bbf10932000';
const AGENT = 'ad0f6642fa790c23d';

const ctx = (over: Partial<ParseContext> = {}): ParseContext => ({
  tool: 'claude-code',
  session: MAIN,
  parent: null,
  startOffset: 0,
  project: (cwd) => `project:${cwd}`,
  mtimeMs: 0,
  now: HOLD_MS * 10,
  ...over,
});

function linesOf(file: string): Line[] {
  return readNewLines(file, undefined).lines;
}

/** Lines from records, at the offsets they would have in a file. */
function toLines(records: readonly unknown[]): Line[] {
  let offset = 0;
  return records.map((r) => {
    const text = typeof r === 'string' ? r : JSON.stringify(r);
    const line = { offset, text };
    offset += Buffer.byteLength(text) + 1;
    return line;
  });
}

const T = '2026-11-17T07:00:00.000Z';
const user = (content: unknown, extra: Record<string, unknown> = {}): unknown => ({
  type: 'user',
  timestamp: T,
  cwd: '/work/demo',
  message: { role: 'user', content },
  ...extra,
});
const assistant = (
  content: unknown[],
  id = 'm1',
  extra: Record<string, unknown> = {},
): unknown => ({
  type: 'assistant',
  timestamp: T,
  cwd: '/work/demo',
  message: {
    id,
    model: 'model-x',
    role: 'assistant',
    content,
    usage: { input_tokens: 2, cache_read_input_tokens: 10, output_tokens: 5 },
  },
  ...extra,
});
const bash = (id: string, command: string): unknown => ({
  type: 'tool_use',
  id,
  name: 'Bash',
  input: { command },
});
const result = (id: string, content: string, isError = false): unknown => ({
  type: 'tool_result',
  tool_use_id: id,
  content,
  is_error: isError,
});

const kinds = (events: readonly RelayEvent[]): string[] => events.map((e) => e.kind);
const strip = (events: readonly RelayEvent[]): unknown[] => events.map((e) => ({ ...e, id: '' }));

describe('the notebook session', () => {
  const session = '0f33c8fe-bca8-48cc-b147-cc71d02040a5';
  const r = parseLines(linesOf(path.join(PROJECT, `${session}.jsonl`)), ctx({ session }));

  it('records a notebook edit by its notebook_path', () => {
    const edits = r.events.flatMap((e) => (e.kind === 'file.edit' ? [[e.path, e.op]] : []));
    expect(edits).toEqual([
      ['C:\\work\\demo\\calc.js', 'edit'],
      ['C:\\work\\demo\\config.env', 'create'],
      ['C:\\work\\demo\\demo.ipynb', 'edit'],
    ]);
  });

  it('records no command for a call the permission check refused', () => {
    const calls = r.events.flatMap((e) =>
      e.kind === 'tool.call' && e.name === 'Bash' ? [e.summary] : [],
    );
    expect(calls).toHaveLength(3);
    expect(calls[0]).toMatch(/\(failed\)$/);
    const commands = r.events.flatMap((e) => (e.kind === 'command' ? [[e.exit, e.isTest]] : []));
    // The refused call never ran; the two that did are a failing and a passing test run.
    expect(commands).toEqual([
      [1, true],
      [null, true],
    ]);
  });
});

describe('the fixture session', () => {
  const main = parseLines(linesOf(path.join(PROJECT, `${MAIN}.jsonl`)), ctx());

  it('gives the events VERIFIED.md describes', () => {
    expect(main).toMatchObject({ bad: 0, skipped: 0, unknown: 0, holdFrom: null });
    expect(kinds(main.events).filter((k) => k !== 'usage')).toEqual([
      'session.start',
      'prompt',
      'tool.call',
      'file.edit',
      'tool.call',
      'file.edit',
      'tool.call',
      'command',
      'tool.call',
      'command',
      'tool.call',
      'command',
      'reply',
      'tool.call',
      'reply',
    ]);
    expect(main.events[0]).toMatchObject({
      kind: 'session.start',
      cwd: 'C:\\work\\demo',
      model: 'claude-opus-5-5',
      branch: 'main',
      parent: null,
      project: 'project:C:\\work\\demo',
    });
    const edits = main.events.filter((e) => e.kind === 'file.edit');
    expect(edits.map((e) => [e.path, e.op])).toEqual([
      ['C:\\work\\demo\\calc.js', 'create'],
      ['C:\\work\\demo\\calc.js', 'edit'],
    ]);
    const commands = main.events.filter((e) => e.kind === 'command');
    expect(commands.map((e) => e.exit)).toEqual([null, null, 3]);
    const failed = main.events.filter(
      (e) => e.kind === 'tool.call' && e.summary.endsWith(' (failed)'),
    );
    expect(failed).toHaveLength(1);
  });

  it('counts usage once per message', () => {
    const usage = main.events.filter((e) => e.kind === 'usage');
    // Records 11, 12 and 13 are one message.
    expect(usage).toHaveLength(7);
    expect(new Set(usage.map((e) => e.id)).size).toBe(7);
  });

  it('keeps no thinking, no tool output and no subagent hand-back', () => {
    const text = JSON.stringify(main.events);
    expect(text).not.toContain('x'.repeat(100));
    expect(text).not.toContain('Subagent hand-back');
    expect(text).not.toContain('Shell cwd was reset');
    expect(text).not.toContain('"thinking"');
  });

  it('gives valid events with unique ids', () => {
    for (const e of main.events) expect(parseEvent(e), e.kind).toEqual(e);
    expect(new Set(main.events.map((e) => e.id)).size).toBe(main.events.length);
  });

  it('reads a subagent with its parent', () => {
    const file = path.join(PROJECT, MAIN, 'subagents', `agent-${AGENT}.jsonl`);
    const session = subagentSession(MAIN, AGENT);
    const r = parseLines(linesOf(file), ctx({ session, parent: MAIN }));
    expect(r.events[0]).toMatchObject({ kind: 'session.start', session, parent: MAIN });
    expect(r.events.every((e) => e.session === session)).toBe(true);
  });

  it('reads a CRLF copy the same, apart from the byte offsets in the ids', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'rb-crlf-'));
    try {
      const lf = linesOf(path.join(PROJECT, `${MAIN}.jsonl`));
      const file = path.join(dir, 'crlf.jsonl');
      writeFileSync(file, lf.map((l) => `${l.text}\r\n`).join(''));
      const crlf = parseLines(linesOf(file), ctx());
      expect(strip(crlf.events)).toEqual(strip(main.events));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('parseLines', () => {
  it('writes the session start once, on a read from the start of the file', () => {
    const lines = toLines([user('hello'), user('again')]);
    expect(kinds(parseLines(lines, ctx()).events)).toEqual(['session.start', 'prompt', 'prompt']);
    expect(kinds(parseLines(lines, ctx({ startOffset: 10 })).events)).toEqual(['prompt', 'prompt']);
  });

  it('holds a tool call without its result, until the result or a new prompt', () => {
    const call = assistant([bash('t1', 'npm test')]);
    const recent = { mtimeMs: 1_000, now: 2_000 };
    const waiting = toLines([user('run the tests'), call]);
    const r = parseLines(waiting, ctx(recent));
    expect(r.holdFrom).toBe(waiting[1]?.offset);
    expect(kinds(r.events)).toEqual(['session.start', 'prompt']);

    const done = toLines([user('run the tests'), call, user([result('t1', 'Exit code 1', true)])]);
    const d = parseLines(done, ctx(recent));
    expect(d.holdFrom).toBeNull();
    expect(d.events.find((e) => e.kind === 'command')).toMatchObject({
      cmd: 'npm test',
      exit: 1,
      isTest: true,
    });

    // A prompt after the call means the session moved on without a result.
    const movedOn = toLines([user('run the tests'), call, user('never mind')]);
    expect(parseLines(movedOn, ctx(recent)).holdFrom).toBeNull();
    // So does a file that has been quiet for HOLD_MS.
    expect(parseLines(waiting, ctx({ mtimeMs: 0, now: HOLD_MS })).holdFrom).toBeNull();
  });

  it("doesn't hold a file at a line before its session start was written", () => {
    const lines = toLines([assistant([bash('t1', 'ls')])]);
    const r = parseLines(lines, ctx({ mtimeMs: 1, now: 2 }));
    expect(r.holdFrom).toBe(0);
    expect(r.events).toEqual([]);
  });

  it('counts skipped, unknown and bad records instead of failing', () => {
    const lines = toLines([
      ...[...SKIPPED_TYPES].map((type) => ({ type })),
      { type: 'brand-new-record' },
      'not json',
      '[1, 2]',
      { type: 'user' },
      user('ok', { timestamp: 'not a date' }),
      user([{ type: 'brand-new-block' }, { type: 'text', text: 'kept' }]),
      assistant([{ type: 'brand-new-block' }]),
      '',
    ]);
    const r = parseLines(lines, ctx());
    expect(r.skipped).toBe(SKIPPED_TYPES.size);
    expect(r.unknown).toBe(3);
    expect(r.bad).toBe(4);
    expect(r.events.flatMap((e) => (e.kind === 'prompt' ? [e.text] : []))).toEqual(['kept']);
  });

  it('resolves a relative edited path against the session folder', () => {
    const lines = toLines([
      user('edit it'),
      assistant([{ type: 'tool_use', id: 'e1', name: 'Edit', input: { file_path: 'src/a.ts' } }]),
      user([result('e1', 'ok')], { toolUseResult: { filePath: 'src/a.ts' } }),
      assistant([{ type: 'tool_use', id: 'e2', name: 'Write', input: { file_path: '/x/b.ts' } }]),
      user([result('e2', 'no', true)], { toolUseResult: 'Error: denied' }),
    ]);
    const edits = parseLines(lines, ctx()).events.flatMap((e) =>
      e.kind === 'file.edit' ? [e.path] : [],
    );
    // The failed write isn't an edit.
    expect(edits).toEqual(['/work/demo/src/a.ts']);
  });

  it('never throws on cut, corrupted or reordered lines', () => {
    const source = linesOf(path.join(PROJECT, `${MAIN}.jsonl`)).map((l) => l.text);
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            line: fc.nat(source.length - 1),
            cut: fc.option(fc.nat(2_000)),
            noise: fc.option(fc.string({ maxLength: 20 })),
          }),
          { maxLength: 30 },
        ),
        fc.nat(),
        (ops, start) => {
          const texts = ops.map(({ line, cut, noise }) => {
            let t = source[line] ?? '';
            if (cut !== null) t = t.slice(0, cut);
            if (noise !== null) t = `${t.slice(0, t.length >> 1)}${noise}${t.slice(t.length >> 1)}`;
            return t;
          });
          const r = parseLines(toLines(texts), ctx({ startOffset: start % 2 === 0 ? 0 : 1 }));
          for (const e of r.events) expect(parseEvent(e)).not.toBeNull();
        },
      ),
      { numRuns: 300, seed: 20261117 },
    );
  });
});

describe('summaries', () => {
  it('says what a call did in one line', () => {
    expect(summarize('Bash', { command: 'npm\n  test' })).toBe('$ npm test');
    expect(summarize('Edit', { file_path: '/a/b.ts' })).toBe('edit /a/b.ts');
    expect(summarize('Agent', { subagent_type: 'Explore', description: 'look' })).toBe(
      'subagent Explore: look',
    );
    expect(summarize('Glob', { pattern: '**/*.ts' })).toBe('glob **/*.ts');
    expect(summarize('TodoWrite', { todos: [] })).toBe('update the task list');
    expect(summarize('mcp__x__y', { q: 'find this' })).toBe('mcp__x__y find this');
    expect(summarize('Other', {})).toBe('Other');
    expect(oneLine('a'.repeat(300))).toHaveLength(200);
  });

  it.each([
    ['npm test', true],
    ['npm run test:unit', true],
    ['CI=1 npx vitest run', true],
    ['npm ci && npm test', true],
    ['node --test src', true],
    ['node --experimental-strip-types --test x.ts', true],
    ['python -m pytest -q', true],
    ['go test ./...', true],
    ['cargo test', true],
    ['./gradlew clean test', true],
    ['make check', true],
    ['npm run build', false],
    ['node -e "test"', false],
    ['git commit -m "test"', false],
    ['echo testing', false],
    ['cat test.txt', false],
  ])('%s is a test command: %s', (cmd, expected) => {
    expect(isTestCommand(cmd)).toBe(expected);
  });

  it('reads the exit code of a failed command', () => {
    expect(exitCodeOf('Exit code 3')).toBe(3);
    expect(exitCodeOf('Error: Exit code 127\nnot found')).toBe(127);
    expect(exitCodeOf('something else')).toBeNull();
  });
});

describe('discovery', () => {
  it('finds sessions and subagents, sorted, and nothing else', () => {
    const files = discoverTranscripts(FIXTURE_ROOT);
    expect(files.map((f) => [path.relative(FIXTURE_ROOT, f.path), f.session, f.parent])).toEqual([
      [
        path.join('projects', 'C--work-demo', '0f33c8fe-bca8-48cc-b147-cc71d02040a5.jsonl'),
        '0f33c8fe-bca8-48cc-b147-cc71d02040a5',
        null,
      ],
      [path.join('projects', 'C--work-demo', `${MAIN}.jsonl`), MAIN, null],
      [
        path.join('projects', 'C--work-demo', MAIN, 'subagents', `agent-${AGENT}.jsonl`),
        `${MAIN}.agent-${AGENT}`,
        MAIN,
      ],
      [
        path.join('projects', 'C--work-demo', '634901df-8406-4611-aacd-4d31a42d0c71.jsonl'),
        '634901df-8406-4611-aacd-4d31a42d0c71',
        null,
      ],
    ]);
    expect(discoverTranscripts(path.join(FIXTURE_ROOT, 'missing'))).toEqual([]);
    expect(claudeCodeAdapter(FIXTURE_ROOT).discover()).toEqual(files);
  });
});

describe('finding one session', () => {
  it('finds a top-level transcript by id, and nothing for a subagent or an odd id', () => {
    const adapter = claudeCodeAdapter(FIXTURE_ROOT);
    const all = discoverTranscripts(FIXTURE_ROOT);
    const main = all.find((f) => f.session === MAIN);
    expect(adapter.sessionFile?.(MAIN)).toEqual(main);
    expect(adapter.sessionFile?.(`${MAIN}.agent-${AGENT}`)).toBeNull();
    expect(adapter.sessionFile?.('../../etc/passwd')).toBeNull();
    expect(adapter.sessionFile?.('f'.repeat(36))).toBeNull();
    expect(claudeCodeAdapter(path.join(FIXTURE_ROOT, 'missing')).sessionFile?.(MAIN)).toBeNull();
  });
});
