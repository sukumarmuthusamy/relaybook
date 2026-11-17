import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eventId, type MaskedEvent } from './events.ts';
import { appendEvents, journalFile } from './journal.ts';
import { isOffRecord, Tombstones } from './offrecord.ts';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'rb-offrecord-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('isOffRecord', () => {
  it.each([
    '[off-record] fix the login bug',
    'fix the login bug [off-record]',
    '  [OFF-RECORD]\nanything',
    '[no-memory] what is this',
    'what is this [No-Memory]  ',
  ])('treats %j as off the record', (prompt) => {
    expect(isOffRecord(prompt)).toBe(true);
  });

  it.each([
    'fix the login bug',
    'how does [off-record] work?',
    'off-record',
    '[offrecord] typo',
    '',
  ])('keeps %j', (prompt) => {
    expect(isOffRecord(prompt)).toBe(false);
  });
});

describe('Tombstones', () => {
  const file = (): string => path.join(dir, 'tombstones.jsonl');
  const journal = (): string => path.join(dir, 'journal');

  it('deletes the session journal and remembers the session across loads', () => {
    const event = {
      v: 1,
      id: eventId('claude-code', 's1', 0, 0),
      session: 's1',
      tool: 'claude-code',
      project: null,
      at: 1,
      maskVersion: 1,
      kind: 'prompt',
      text: 'hello',
    } as MaskedEvent;
    appendEvents(journal(), 'claude-code', 's1', [event]);
    const t = new Tombstones(file());
    t.forget(journal(), 'claude-code', 's1', 5);
    expect(existsSync(journalFile(journal(), 'claude-code', 's1'))).toBe(false);
    expect(t.has('claude-code', 's1')).toBe(true);
    expect(new Tombstones(file()).has('claude-code', 's1')).toBe(true);
    expect(new Tombstones(file()).has('codex', 's1')).toBe(false);
  });

  it('writes one line per session, however often it is forgotten', () => {
    const t = new Tombstones(file());
    t.forget(journal(), 'claude-code', 's1', 1);
    t.forget(journal(), 'claude-code', 's1', 2);
    t.forget(journal(), 'claude-code', 's2', 3);
    expect(readFileSync(file(), 'utf8').trim().split('\n')).toHaveLength(2);
    expect(new Tombstones(file()).size).toBe(2);
  });

  it('reads past a torn line and starts the next entry on a new line', () => {
    new Tombstones(file()).forget(journal(), 'claude-code', 's1', 1);
    appendFileSync(file(), '{"tool":"claude-code","sess');
    const t = new Tombstones(file());
    expect(t.size).toBe(1);
    t.forget(journal(), 'claude-code', 's2', 2);
    expect(new Tombstones(file()).has('claude-code', 's2')).toBe(true);
  });

  it('starts empty without a file', () => {
    expect(new Tombstones(file()).size).toBe(0);
  });
});
