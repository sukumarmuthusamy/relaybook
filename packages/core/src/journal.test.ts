import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eventId, type MaskedEvent, type RelayEvent } from './events.ts';
import {
  appendEvents,
  deleteSession,
  journalFile,
  listJournal,
  readJournalFile,
  sessionFileName,
} from './journal.ts';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'rb-journal-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function prompt(session: string, n: number, text = `prompt ${String(n)}`): MaskedEvent {
  const e: RelayEvent = {
    v: 1,
    id: eventId('claude-code', session, n, 0),
    session,
    tool: 'claude-code',
    project: null,
    at: 1_000 + n,
    maskVersion: 1,
    kind: 'prompt',
    text,
  };
  // Tests stand in for the masker here.
  return e as MaskedEvent;
}

describe('sessionFileName', () => {
  it('keeps safe ids', () => {
    expect(sessionFileName('5959ae9d-0375-4871-b06c-8bbf10932000')).toBe(
      '5959ae9d-0375-4871-b06c-8bbf10932000.jsonl',
    );
    expect(sessionFileName('abc.agent-1')).toBe('abc.agent-1.jsonl');
  });

  it.each([
    '../escape',
    'a/b',
    'a\\b',
    'CON',
    'nul.txt',
    'trailing.',
    '',
    'x'.repeat(200),
    'C:evil',
  ])('hashes %j', (id) => {
    const name = sessionFileName(id);
    expect(name).toMatch(/^h-[0-9a-f]{40}\.jsonl$/);
  });
});

describe('journal', () => {
  it('appends and reads back events in order', () => {
    appendEvents(dir, 'claude-code', 's1', [prompt('s1', 1), prompt('s1', 2)]);
    appendEvents(dir, 'claude-code', 's1', [prompt('s1', 3)]);
    const read = readJournalFile(journalFile(dir, 'claude-code', 's1'));
    expect(read.bad).toBe(0);
    expect(read.events.map((e) => e.at)).toEqual([1001, 1002, 1003]);
  });

  it('creates files private to the user on POSIX', () => {
    appendEvents(dir, 'claude-code', 's1', [prompt('s1', 1)]);
    if (process.platform !== 'win32') {
      expect(statSync(journalFile(dir, 'claude-code', 's1')).mode & 0o777).toBe(0o600);
    }
  });

  it('refuses events from another session', () => {
    expect(() => {
      appendEvents(dir, 'claude-code', 's1', [prompt('s2', 1)]);
    }).toThrow();
  });

  it('skips and counts a torn last line, and the next append starts a new line', () => {
    const file = journalFile(dir, 'claude-code', 's1');
    appendEvents(dir, 'claude-code', 's1', [prompt('s1', 1)]);
    appendFileSync(file, '{"v":1,"id":"to');
    expect(readJournalFile(file)).toMatchObject({ bad: 1 });
    appendEvents(dir, 'claude-code', 's1', [prompt('s1', 2)]);
    const read = readJournalFile(file);
    expect(read.bad).toBe(1);
    expect(read.events.map((e) => e.at)).toEqual([1001, 1002]);
    expect(readFileSync(file, 'utf8').endsWith('\n')).toBe(true);
  });

  it('counts lines that parse but are not events', () => {
    const file = journalFile(dir, 'claude-code', 's1');
    appendEvents(dir, 'claude-code', 's1', [prompt('s1', 1)]);
    appendFileSync(file, '{"v":2}\n[]\n\n');
    expect(readJournalFile(file)).toMatchObject({ bad: 2 });
  });

  it('reads a missing file as empty', () => {
    expect(readJournalFile(path.join(dir, 'none.jsonl'))).toEqual({ events: [], bad: 0 });
  });

  it('lists files by tool and name, ignoring unknown folders', () => {
    appendEvents(dir, 'claude-code', 'b', [prompt('b', 1)]);
    appendEvents(dir, 'claude-code', 'a', [prompt('a', 1)]);
    appendFileSync(path.join(dir, 'README'), '');
    expect(listJournal(dir).map((e) => path.basename(e.file))).toEqual(['a.jsonl', 'b.jsonl']);
    expect(listJournal(path.join(dir, 'none'))).toEqual([]);
  });

  it('deletes one session', () => {
    appendEvents(dir, 'claude-code', 's1', [prompt('s1', 1)]);
    deleteSession(dir, 'claude-code', 's1');
    expect(existsSync(journalFile(dir, 'claude-code', 's1'))).toBe(false);
    deleteSession(dir, 'claude-code', 's1');
  });
});
