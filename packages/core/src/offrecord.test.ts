import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eventId, type MaskedEvent } from './events.ts';
import { appendEvents, journalFile } from './journal.ts';
import { isOffRecord, sessionKey, Tombstones } from './offrecord.ts';
import { Store } from './store/store.ts';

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

  it('stores hashes, not session ids', () => {
    new Tombstones(file()).forget(journal(), 'claude-code', 'session-id-to-hide', 1);
    const text = readFileSync(file(), 'utf8');
    expect(text).not.toContain('session-id-to-hide');
    expect(text).toContain(sessionKey('claude-code', 'session-id-to-hide'));
  });
});

describe('sessions started by a forgotten session', () => {
  const file = (): string => path.join(dir, 'tombstones.jsonl');
  const journal = (): string => path.join(dir, 'journal');
  const exists = (session: string): boolean =>
    existsSync(journalFile(journal(), 'claude-code', session));

  function start(session: string, parent: string | null): MaskedEvent {
    return {
      v: 1,
      id: eventId('claude-code', session, 0, 0),
      session,
      tool: 'claude-code',
      project: null,
      at: 1,
      maskVersion: 1,
      kind: 'session.start',
      cwd: null,
      model: null,
      branch: null,
      parent,
    } as MaskedEvent;
  }
  function prompt(session: string, text: string): MaskedEvent {
    return {
      v: 1,
      id: eventId('claude-code', session, 1, 0),
      session,
      tool: 'claude-code',
      project: null,
      at: 2,
      maskVersion: 1,
      kind: 'prompt',
      text,
    } as MaskedEvent;
  }
  function write(session: string, parent: string | null): void {
    appendEvents(journal(), 'claude-code', session, [start(session, parent), prompt(session, 'x')]);
  }

  it('forgets children and grandchildren with the parent, and nothing else', () => {
    write('p', null);
    write('p.agent-1', 'p');
    write('p.agent-1.agent-2', 'p.agent-1');
    write('other', null);
    write('other.agent-1', 'other');
    const t = new Tombstones(file());
    t.forget(journal(), 'claude-code', 'p', 1);
    for (const s of ['p', 'p.agent-1', 'p.agent-1.agent-2']) {
      expect(exists(s), s).toBe(false);
      expect(new Tombstones(file()).has('claude-code', s), s).toBe(true);
    }
    expect(exists('other')).toBe(true);
    expect(exists('other.agent-1')).toBe(true);
    expect(t.size).toBe(3);
  });

  it('drops a child that was kept before its parent went off the record', () => {
    const t = new Tombstones(file());
    const child = [start('p.agent-1', 'p'), prompt('p.agent-1', 'look around')];
    expect(t.admit(journal(), 'claude-code', 'p.agent-1', 'p', child)).toBe(true);
    appendEvents(journal(), 'claude-code', 'p.agent-1', child);
    const parent = [start('p', null), prompt('p', 'fix it [off-record]')];
    expect(t.admit(journal(), 'claude-code', 'p', null, parent)).toBe(false);
    expect(exists('p.agent-1')).toBe(false);
    expect(t.has('claude-code', 'p.agent-1')).toBe(true);
  });

  it("drops a child's later events, with the parent from the adapter or the batch", () => {
    const t = new Tombstones(file());
    t.forget(journal(), 'claude-code', 'p', 1);
    // The adapter knows the parent from where the transcript lives.
    expect(t.admit(journal(), 'claude-code', 'p.agent-1', 'p', [prompt('p.agent-1', 'x')])).toBe(
      false,
    );
    // Or the batch starts the session.
    expect(t.admit(journal(), 'claude-code', 'p.agent-2', null, [start('p.agent-2', 'p')])).toBe(
      false,
    );
    // Once forgotten, a child stays forgotten even without the parent link.
    expect(t.admit(journal(), 'claude-code', 'p.agent-1', null, [prompt('p.agent-1', 'y')])).toBe(
      false,
    );
    expect(new Tombstones(file()).has('claude-code', 'p.agent-2')).toBe(true);
    // A child of a kept session is kept.
    expect(t.admit(journal(), 'claude-code', 'q.agent-1', 'q', [prompt('q.agent-1', 'x')])).toBe(
      true,
    );
  });

  it("doesn't drop the parent when only a child's prompt carries the marker", () => {
    const t = new Tombstones(file());
    write('p', null);
    const child = [start('p.agent-1', 'p'), prompt('p.agent-1', '[no-memory] summarize')];
    expect(t.admit(journal(), 'claude-code', 'p.agent-1', 'p', child)).toBe(false);
    expect(exists('p')).toBe(true);
    expect(t.has('claude-code', 'p')).toBe(false);
  });

  it('cascades through the index and removes the index rows', () => {
    write('p', null);
    write('p.agent-1', 'p');
    write('p.agent-1.agent-2', 'p.agent-1');
    write('other', null);
    const store = Store.open(path.join(dir, 'index.db'));
    store.catchUp(journal());
    const t = new Tombstones(file(), store);
    t.forget(journal(), 'claude-code', 'p', 1);
    for (const s of ['p', 'p.agent-1', 'p.agent-1.agent-2']) {
      expect(exists(s), s).toBe(false);
      expect(store.hasSession('claude-code', s), s).toBe(false);
    }
    expect(store.hasSession('claude-code', 'other')).toBe(true);
    // A stray file of a forgotten session leaves the index on the next admit too.
    write('p', null);
    store.indexSessionJournal(journal(), 'claude-code', 'p');
    expect(t.admit(journal(), 'claude-code', 'p', null, [prompt('p', 'x')])).toBe(false);
    expect(store.hasSession('claude-code', 'p')).toBe(false);
    store.close();
  });

  it('takes children from the index, not the journal, when it has one', () => {
    write('p', null);
    const asked: string[] = [];
    const removed: string[] = [];
    const index = {
      children: (_tool: string, parent: string): string[] => {
        asked.push(parent);
        return parent === 'p' ? ['known-only-to-the-index'] : [];
      },
      removeSession: (_tool: string, session: string): void => {
        removed.push(session);
      },
    };
    new Tombstones(file(), index).forget(journal(), 'claude-code', 'p', 1);
    expect(asked).toEqual(['p', 'known-only-to-the-index']);
    expect(removed).toEqual(['p', 'known-only-to-the-index']);
    expect(exists('p')).toBe(false);
  });
});
