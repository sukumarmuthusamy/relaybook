// Disk test: ingest transcripts with planted secrets, then read every file under the
// data folder. No secret, and no 8-character piece of one, may be found.
//
// The adapter here is a minimal stand-in for the Claude Code adapter (which reads the
// same records) that makes every event kind. Everything else is the real sync: cursors,
// masker, journal, index, log and tombstones.

import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Adapter, ParseResult, SourceFile } from '../adapter.ts';
import { EVENT_KINDS, eventId, type RelayEvent } from '../events.ts';
import { homeAt } from '../home.ts';
import { journalFile, listJournal, readJournalFile } from '../journal.ts';
import { Logger } from '../log.ts';
import { Tombstones } from '../offrecord.ts';
import { Store } from '../store/store.ts';
import { sync } from '../sync.ts';
import { Masker } from './masker.ts';
import { positives, type Positive } from './test-support/corpus.ts';
import { expand, seededRng } from './test-support/template.ts';

const FIXTURE = path.join(
  import.meta.dirname,
  '../../../adapters/fixtures/claude-code/2.1.318/projects/C--work-demo',
);
const MAIN_SESSION = '5959ae9d-0375-4871-b06c-8bbf10932000';
const OFF_RECORD_SESSION = '634901df-8406-4611-aacd-4d31a42d0c71';
const AGENT = 'ad0f6642fa790c23d';
const TOOL = 'claude-code' as const;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const count = (v: unknown): number | null =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null;

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = path.join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

/** Turns one transcript record into events of every kind it can give. */
function eventsOf(record: unknown, offset: number, parent: string | null): RelayEvent[] {
  if (!isObject(record) || (record['type'] !== 'user' && record['type'] !== 'assistant')) return [];
  const agent = str(record['agentId']);
  const session = `${String(record['sessionId'])}${agent === null ? '' : `.agent-${agent}`}`;
  const message = record['message'];
  if (!isObject(message)) return [];
  const cwd = str(record['cwd']);
  const out: RelayEvent[] = [];
  const base = () => ({
    v: 1 as const,
    id: eventId(TOOL, session, offset, out.length),
    session,
    tool: TOOL,
    project: cwd,
    at: Date.parse(String(record['timestamp'])) || 0,
    maskVersion: 0,
  });
  if (offset === 0) {
    out.push({
      ...base(),
      kind: 'session.start',
      cwd,
      model: str(message['model']),
      branch: str(record['gitBranch']),
      parent,
    });
  }
  const content = message['content'];
  const blocks: unknown[] =
    typeof content === 'string'
      ? [{ type: 'text', text: content }]
      : Array.isArray(content)
        ? content
        : [];
  for (const block of blocks) {
    if (!isObject(block)) continue;
    if (block['type'] === 'text' && typeof block['text'] === 'string') {
      const kind = record['type'] === 'user' ? 'prompt' : 'reply';
      out.push({ ...base(), kind, text: block['text'] });
    } else if (block['type'] === 'tool_use' && typeof block['name'] === 'string') {
      const input = isObject(block['input']) ? block['input'] : {};
      const summary = JSON.stringify(input).replace(/\s+/g, ' ').slice(0, 200);
      out.push({ ...base(), kind: 'tool.call', name: block['name'], summary });
      const cmd = str(input['command']);
      if (block['name'] === 'Bash' && cmd !== null) {
        out.push({ ...base(), kind: 'command', cmd, exit: null, isTest: false });
      }
      const file = str(input['file_path']);
      if ((block['name'] === 'Write' || block['name'] === 'Edit') && file !== null) {
        const op = block['name'] === 'Write' ? 'create' : 'edit';
        out.push({ ...base(), kind: 'file.edit', path: file, op, reverted: false });
      }
    }
  }
  const usage = message['usage'];
  if (isObject(usage)) {
    out.push({
      ...base(),
      kind: 'usage',
      inputTokens: count(usage['input_tokens']),
      outputTokens: count(usage['output_tokens']),
      costUsd: null,
    });
  }
  const stop = str(message['stop_reason']);
  if (stop === 'end_turn') {
    out.push({
      ...base(),
      kind: 'stop',
      reason: 'done',
      detail: stop,
      resetsAt: null,
      source: null,
    });
  }
  return out;
}

/**
 * A stand-in adapter over the source folder: transcripts in any folder, subagents in
 * <session>/subagents/agent-<id>.jsonl, read subagents first, as an adapter that walks
 * folders depth first would.
 */
function standIn(source: string): Adapter {
  return {
    tool: TOOL,
    discover: (): SourceFile[] =>
      walk(source)
        .filter((f) => f.endsWith('.jsonl'))
        .sort(
          (a, b) =>
            Number(b.includes('subagents')) - Number(a.includes('subagents')) || a.localeCompare(b),
        )
        .map((file) => {
          const stem = path.basename(file, '.jsonl');
          if (path.basename(path.dirname(file)) !== 'subagents')
            return { path: file, session: stem, parent: null };
          const parent = path.basename(path.dirname(path.dirname(file)));
          return {
            path: file,
            session: `${parent}.${stem}`,
            parent,
          };
        }),
    parse: (lines, ctx): ParseResult => {
      const events: RelayEvent[] = [];
      for (const l of lines) {
        let record: unknown;
        try {
          record = JSON.parse(l.text);
        } catch {
          continue;
        }
        events.push(...eventsOf(record, l.offset, ctx.parent));
      }
      return { events, holdFrom: null, bad: 0, skipped: 0, unknown: 0 };
    },
  };
}

/** An adapter whose one file gives a session with a secret in every field. */
function everyFieldAdapter(file: string, p: readonly Positive[]): Adapter {
  return {
    tool: 'manual',
    discover: () => [{ path: file, session: 'every-field', parent: null }],
    parse: () => ({ events: everyField(p), holdFrom: null, bad: 0, skipped: 0, unknown: 0 }),
  };
}

/** A session with a planted secret in every text field of every event kind. */
function everyField(p: readonly Positive[]): RelayEvent[] {
  const t = (i: number): string => p[i % p.length]?.text ?? '';
  const session = 'every-field';
  const base = (n: number) => ({
    v: 1 as const,
    id: eventId('manual', session, n, 0),
    session,
    tool: 'manual' as const,
    project: t(n),
    at: 1,
    maskVersion: 0,
  });
  return [
    { ...base(0), kind: 'session.start', cwd: t(10), model: t(11), branch: t(12), parent: null },
    { ...base(1), kind: 'prompt', text: t(13) },
    { ...base(2), kind: 'reply', text: t(14) },
    { ...base(3), kind: 'tool.call', name: t(15), summary: t(16) },
    { ...base(4), kind: 'file.edit', path: t(17), op: 'edit', reverted: false },
    { ...base(5), kind: 'command', cmd: t(18), exit: 1, isTest: true },
    { ...base(6), kind: 'usage', inputTokens: 1, outputTokens: 2, costUsd: null },
    { ...base(7), kind: 'stop', reason: 'error', detail: t(19), resetsAt: null, source: null },
  ];
}

function line(session: string, agentId: string | null, text: string, i: number): string {
  return JSON.stringify({
    type: 'user',
    sessionId: session,
    ...(agentId === null ? {} : { agentId, isSidechain: true }),
    cwd: 'C:\\work\\demo',
    timestamp: new Date(Date.UTC(2026, 10, 17, 0, 0, i)).toISOString(),
    message: { role: 'user', content: text },
  });
}

describe('no secret reaches disk', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'rb-disk-'));
  const source = path.join(root, 'source');
  const home = homeAt(path.join(root, 'home'));
  const rng = seededRng(42);
  const fixtureKey = expand('sk-proj-{B20}4{B60}', rng);
  // A folder name that holds a key, so a stored source path would leak it.
  const pathSecret = expand('AKIA{U16}', rng);
  const offRecordSecrets = [expand('ghp_{A36}', rng), expand('ghp_{A36}', rng)];
  const planted = positives(99);
  const fields = positives(77);
  let sourceText = '';
  let childAfterFirstSync = true;
  const LATE_AGENT = 'a0000000000000001';
  const lateChild = `${OFF_RECORD_SESSION}.agent-${LATE_AGENT}`;
  const lateChildFile = path.join(
    root,
    'source',
    OFF_RECORD_SESSION,
    'subagents',
    `agent-${LATE_AGENT}.jsonl`,
  );

  const offChild = `${OFF_RECORD_SESSION}.agent-${AGENT}`;
  const offChildFile = path.join(source, OFF_RECORD_SESSION, 'subagents', `agent-${AGENT}.jsonl`);
  const offParentFile = path.join(source, `${OFF_RECORD_SESSION}.jsonl`);
  const plantedFile = path.join(source, `C--work-${pathSecret}`, 'planted-secrets.jsonl');

  beforeAll(() => {
    cpSync(FIXTURE, source, { recursive: true });
    const main = path.join(source, `${MAIN_SESSION}.jsonl`);
    writeFileSync(
      main,
      readFileSync(main, 'utf8').replace('RB_FAKE_SECRET_PLACEHOLDER', fixtureKey),
    );

    // A subagent of the off-record session, holding a secret.
    mkdirSync(path.dirname(offChildFile), { recursive: true });
    const child = readFileSync(
      path.join(source, MAIN_SESSION, 'subagents', `agent-${AGENT}.jsonl`),
      'utf8',
    ).replaceAll(MAIN_SESSION, OFF_RECORD_SESSION);
    writeFileSync(
      offChildFile,
      `${child}${line(OFF_RECORD_SESSION, AGENT, offRecordSecrets[0] ?? '', 0)}\n`,
    );

    // A synthetic session with every corpus positive as a prompt, in a folder whose
    // name holds a key.
    mkdirSync(path.dirname(plantedFile), { recursive: true });
    const lines = planted.map((p, i) => line('planted-secrets', null, p.text, i));
    writeFileSync(plantedFile, `${lines.join('\n')}\n`);

    sourceText = [
      ...walk(source).map((f) => readFileSync(f, 'utf8')),
      ...fields.map((p) => p.text),
    ].join('\n');

    const masker = new Masker();
    const log = new Logger({
      dir: home.logs,
      maxBytes: 1_048_576,
      keep: 2,
      mask: (t) => masker.mask(t),
    });
    const fieldsFile = path.join(root, 'every-field.jsonl');
    writeFileSync(fieldsFile, '{}\n');
    const run = (): void => {
      sync({
        home,
        adapters: [standIn(source), everyFieldAdapter(fieldsFile, fields)],
        masker,
        log,
      });
    };
    // The subagent is read before its parent, so it's written, then removed with it.
    run();
    childAfterFirstSync = existsSync(journalFile(home.journal, TOOL, offChild));
    // A second sync reads nothing new and must not add anything either.
    run();
    // A subagent that turns up after its parent went off the record stays out.
    mkdirSync(path.dirname(lateChildFile), { recursive: true });
    writeFileSync(
      lateChildFile,
      `${line(OFF_RECORD_SESSION, LATE_AGENT, offRecordSecrets[1] ?? '', 0)}\n`,
    );
    // New lines in the off-record session and its subagent stay out.
    appendFileSync(
      offParentFile,
      `${line(OFF_RECORD_SESSION, null, offRecordSecrets[1] ?? '', 1)}\n`,
    );
    appendFileSync(
      offChildFile,
      `${line(OFF_RECORD_SESSION, AGENT, offRecordSecrets[1] ?? '', 2)}\n`,
    );
    run();
    // So does everything, when the cursors are lost and every file is read again.
    rmSync(home.cursors);
    run();
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const events = (session: string): RelayEvent[] =>
    readJournalFile(journalFile(home.journal, TOOL, session)).events;
  const unique = (list: RelayEvent[]): number => new Set(list.map((e) => e.id)).size;

  it('ingested the fixture, its subagent and the planted sessions', () => {
    const main = readJournalFile(journalFile(home.journal, TOOL, MAIN_SESSION));
    expect(main.bad).toBe(0);
    const kinds = new Set(main.events.map((e) => e.kind));
    for (const k of ['session.start', 'prompt', 'reply', 'tool.call', 'command', 'file.edit']) {
      expect(kinds.has(k as RelayEvent['kind']), k).toBe(true);
    }
    expect(unique(events(`${MAIN_SESSION}.agent-${AGENT}`))).toBeGreaterThan(0);
    expect(
      events(`${MAIN_SESSION}.agent-${AGENT}`).find((e) => e.kind === 'session.start'),
    ).toMatchObject({ parent: MAIN_SESSION });
    expect(unique(events('planted-secrets'))).toBe(planted.length + 1);
    expect(unique(readJournalFile(journalFile(home.journal, 'manual', 'every-field')).events)).toBe(
      EVENT_KINDS.length,
    );
  });

  it('wrote every event kind to the journal', () => {
    const kinds = new Set(
      listJournal(home.journal).flatMap((j) => readJournalFile(j.file).events.map((e) => e.kind)),
    );
    expect([...kinds].sort()).toEqual([...EVENT_KINDS].sort());
  });

  it('dropped the off-record session and its subagents, and kept them out', () => {
    expect(childAfterFirstSync).toBe(false);
    expect(existsSync(journalFile(home.journal, TOOL, OFF_RECORD_SESSION))).toBe(false);
    expect(existsSync(journalFile(home.journal, TOOL, offChild))).toBe(false);
    expect(existsSync(journalFile(home.journal, TOOL, lateChild))).toBe(false);
    const t = new Tombstones(home.tombstones);
    expect(t.has(TOOL, OFF_RECORD_SESSION)).toBe(true);
    expect(t.has(TOOL, offChild)).toBe(true);
    expect(t.has(TOOL, lateChild)).toBe(true);
    expect(t.has(TOOL, MAIN_SESSION)).toBe(false);
  });

  it('indexed what the journal has, and nothing off the record', () => {
    const store = Store.open(home.index, { readOnly: true });
    try {
      for (const s of [OFF_RECORD_SESSION, offChild, lateChild])
        expect(store.hasSession(TOOL, s), s).toBe(false);
      expect(store.hasSession(TOOL, MAIN_SESSION)).toBe(true);
      const journaled = new Set(
        listJournal(home.journal).flatMap((j) => readJournalFile(j.file).events.map((e) => e.id)),
      );
      expect(store.stats().events).toBe(journaled.size);
    } finally {
      store.close();
    }
  });

  it('left no secret or piece of one in any file', () => {
    const secrets = [
      fixtureKey,
      pathSecret,
      ...offRecordSecrets,
      ...planted.map((p) => p.secret),
      ...fields.map((p) => p.secret),
    ];
    let around = sourceText;
    for (const s of secrets) around = around.split(s).join('\n');
    const files = walk(home.root);
    expect(files.map((f) => path.relative(home.root, f).split(path.sep)[0]).sort()).toEqual(
      expect.arrayContaining(['cursors.json', 'index.db', 'journal', 'logs', 'tombstones.jsonl']),
    );
    const leaks: string[] = [];
    const grams = (text: string): Set<string> => {
      const out = new Set<string>();
      for (let i = 0; i + 8 <= text.length; i++) out.add(text.slice(i, i + 8));
      return out;
    };
    const aroundGrams = grams(around);
    for (const file of files) {
      const text = readFileSync(file).toString('latin1') + readFileSync(file, 'utf8');
      const fileGrams = grams(text);
      for (const secret of secrets) {
        const n = Math.min(8, secret.length);
        for (let i = 0; i + n <= secret.length; i++) {
          const piece = secret.slice(i, i + n);
          const found =
            n === 8
              ? fileGrams.has(piece) && !aroundGrams.has(piece)
              : text.includes(piece) && !around.includes(piece);
          if (found) {
            leaks.push(`${path.relative(home.root, file)}: piece of a planted secret`);
            break;
          }
        }
      }
    }
    expect(leaks).toEqual([]);
  });

  it('stores no source path and no off-record session id', () => {
    expect(readFileSync(home.cursors, 'utf8')).not.toContain('C--work');
    expect(readFileSync(home.tombstones, 'utf8')).not.toContain(OFF_RECORD_SESSION);
  });
});
