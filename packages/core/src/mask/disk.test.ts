// Disk test: ingest transcripts with planted secrets, then read every file under the
// data folder. No secret, and no 8-character piece of one, may be found.
//
// The ingest here is a minimal stand-in for the Claude Code adapter (which reads the
// same records): prompts, replies and one-line tool-call summaries. It goes through
// the real cursor, masker, journal, log and tombstone code. The index joins this
// test when it exists.

import {
  cpSync,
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
import { loadCursors, readNewLines, saveCursors } from '../cursors.ts';
import { eventId, type RelayEvent } from '../events.ts';
import { ensureHome, homeAt, type Home } from '../home.ts';
import { appendEvents, journalFile, listJournal, readJournalFile } from '../journal.ts';
import { Logger } from '../log.ts';
import { isOffRecord, Tombstones } from '../offrecord.ts';
import { pathKey } from '../paths.ts';
import { Masker } from './masker.ts';
import { positives } from './test-support/corpus.ts';
import { expand, seededRng } from './test-support/template.ts';

const FIXTURE = path.join(
  import.meta.dirname,
  '../../../adapters/fixtures/claude-code/2.1.318/projects/C--work-demo',
);
const MAIN_SESSION = '5959ae9d-0375-4871-b06c-8bbf10932000';
const OFF_RECORD_SESSION = '634901df-8406-4611-aacd-4d31a42d0c71';

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = path.join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

/** Turns one transcript record into events. */
function eventsOf(record: unknown, offset: number): RelayEvent[] {
  if (!isObject(record) || (record['type'] !== 'user' && record['type'] !== 'assistant')) return [];
  const session = `${String(record['sessionId'])}${typeof record['agentId'] === 'string' ? `.agent-${record['agentId']}` : ''}`;
  const message = record['message'];
  if (!isObject(message)) return [];
  const content = message['content'];
  const blocks: unknown[] =
    typeof content === 'string'
      ? [{ type: 'text', text: content }]
      : Array.isArray(content)
        ? content
        : [];
  const out: RelayEvent[] = [];
  const base = (ordinal: number) => ({
    v: 1 as const,
    id: eventId('claude-code', session, offset, ordinal),
    session,
    tool: 'claude-code' as const,
    project: null,
    at: Date.parse(String(record['timestamp'])) || 0,
    maskVersion: 0,
  });
  for (const block of blocks) {
    if (!isObject(block)) continue;
    if (block['type'] === 'text' && typeof block['text'] === 'string') {
      const kind = record['type'] === 'user' ? 'prompt' : 'reply';
      out.push({ ...base(out.length), kind, text: block['text'] });
    } else if (block['type'] === 'tool_use' && typeof block['name'] === 'string') {
      const summary = JSON.stringify(block['input']).replace(/\s+/g, ' ').slice(0, 200);
      out.push({ ...base(out.length), kind: 'tool.call', name: block['name'], summary });
    }
  }
  return out;
}

function ingest(home: Home, source: string, masker: Masker, log: Logger): void {
  const cursors = loadCursors(home.cursors);
  const tombstones = new Tombstones(home.tombstones);
  for (const file of walk(source)
    .filter((f) => f.endsWith('.jsonl'))
    .sort()) {
    const key = pathKey(file);
    const read = readNewLines(file, cursors[key]);
    const bySession = new Map<string, RelayEvent[]>();
    for (const line of read.lines) {
      let record: unknown;
      try {
        record = JSON.parse(line.text);
      } catch {
        continue;
      }
      for (const e of eventsOf(record, line.offset)) {
        const list = bySession.get(e.session) ?? [];
        list.push(e);
        bySession.set(e.session, list);
      }
    }
    for (const [session, events] of bySession) {
      if (tombstones.has('claude-code', session)) continue;
      if (events.some((e) => e.kind === 'prompt' && isOffRecord(e.text))) {
        tombstones.forget(home.journal, 'claude-code', session);
        log.info('ingest.off_record', { session });
        continue;
      }
      appendEvents(
        home.journal,
        'claude-code',
        session,
        events.map((e) => masker.maskEvent(e)),
      );
      log.info('ingest.session', { session, events: events.length });
    }
    cursors[key] = read.cursor;
  }
  saveCursors(home.cursors, cursors);
}

describe('no secret reaches disk', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'rb-disk-'));
  const source = path.join(root, 'source');
  const home = homeAt(path.join(root, 'home'));
  const rng = seededRng(42);
  const fixtureKey = expand('sk-proj-{B20}4{B60}', rng);
  const planted = positives(99);
  let sourceText = '';

  beforeAll(() => {
    cpSync(FIXTURE, source, { recursive: true });
    const main = path.join(source, `${MAIN_SESSION}.jsonl`);
    writeFileSync(
      main,
      readFileSync(main, 'utf8').replace('RB_FAKE_SECRET_PLACEHOLDER', fixtureKey),
    );

    // A synthetic session with every corpus positive as a prompt.
    const lines = planted.map((p, i) =>
      JSON.stringify({
        type: 'user',
        sessionId: 'planted-secrets',
        timestamp: new Date(Date.UTC(2026, 10, 16, 0, 0, i)).toISOString(),
        message: { role: 'user', content: p.text },
      }),
    );
    writeFileSync(path.join(source, 'planted-secrets.jsonl'), `${lines.join('\n')}\n`);
    sourceText = walk(source)
      .map((f) => readFileSync(f, 'utf8'))
      .join('\n');

    ensureHome(home);
    const masker = new Masker();
    const log = new Logger({
      dir: home.logs,
      maxBytes: 1_048_576,
      keep: 2,
      mask: (s) => masker.mask(s),
    });
    ingest(home, source, masker, log);
    // A second sync reads nothing new and must not add anything either.
    ingest(home, source, masker, log);
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('ingested the fixture and the planted session', () => {
    const main = readJournalFile(journalFile(home.journal, 'claude-code', MAIN_SESSION));
    expect(main.bad).toBe(0);
    expect(main.events.some((e) => e.kind === 'prompt')).toBe(true);
    expect(main.events.some((e) => e.kind === 'tool.call')).toBe(true);
    const plantedRead = readJournalFile(
      journalFile(home.journal, 'claude-code', 'planted-secrets'),
    );
    expect(plantedRead.events).toHaveLength(planted.length);
    expect(listJournal(home.journal).length).toBeGreaterThanOrEqual(3);
  });

  it('dropped the off-record session and tombstoned it', () => {
    const files = listJournal(home.journal).map((e) => path.basename(e.file));
    expect(files).not.toContain(`${OFF_RECORD_SESSION}.jsonl`);
    expect(new Tombstones(home.tombstones).has('claude-code', OFF_RECORD_SESSION)).toBe(true);
  });

  it('left no secret or piece of one in any file', () => {
    const secrets = [fixtureKey, ...planted.map((p) => p.secret)];
    let around = sourceText;
    for (const s of secrets) around = around.split(s).join('\n');
    const files = walk(home.root);
    expect(files.length).toBeGreaterThanOrEqual(5);
    const leaks: string[] = [];
    for (const file of files) {
      const text = readFileSync(file).toString('latin1') + readFileSync(file, 'utf8');
      for (const secret of secrets) {
        const n = Math.min(8, secret.length);
        for (let i = 0; i + n <= secret.length; i++) {
          const piece = secret.slice(i, i + n);
          if (text.includes(piece) && !around.includes(piece)) {
            leaks.push(`${path.relative(home.root, file)}: piece of a planted secret`);
            break;
          }
        }
      }
    }
    expect(leaks).toEqual([]);
  });
});
