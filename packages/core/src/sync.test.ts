import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { zstdCompressSync } from 'node:zlib';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Adapter, ParseContext, SourceFile } from './adapter.ts';
import type { Line } from './cursors.ts';
import { cursorKey, loadCursors } from './cursors.ts';
import type { RelayEvent } from './events.ts';
import { eventId } from './events.ts';
import type { Home } from './home.ts';
import { homeAt } from './home.ts';
import { listJournal, readJournalFile } from './journal.ts';
import { Logger } from './log.ts';
import { Masker } from './mask/masker.ts';
import { ProjectResolver } from './project.ts';
import { search } from './search/search.ts';
import { Store } from './store/store.ts';
import { META_CLEAN, rebuild, sync } from './sync.ts';

let root: string;
let home: Home;
let masker: Masker;
let log: Logger;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'rb-sync-'));
  home = homeAt(path.join(root, 'home'));
  masker = new Masker();
  log = new Logger({ dir: home.logs, maxBytes: 100_000, keep: 1, mask: (t) => masker.mask(t) });
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** Each line is `<kind> <text>`; `wait` lines hold the read until a `done` line follows. */
function lineAdapter(files: SourceFile[], calls: ParseContext[] = []): Adapter {
  return {
    tool: 'manual',
    discover: () => files,
    parse(lines: readonly Line[], ctx: ParseContext) {
      calls.push(ctx);
      const events: RelayEvent[] = [];
      let holdFrom: number | null = null;
      let bad = 0;
      for (const [i, l] of lines.entries()) {
        const [kind, ...rest] = l.text.split(' ');
        const text = rest.join(' ');
        const base = {
          v: 1 as const,
          id: eventId('manual', ctx.session, l.offset, 0),
          session: ctx.session,
          tool: 'manual' as const,
          project: ctx.project('/work/x'),
          at: 1_000 + l.offset,
          maskVersion: 0,
        };
        if (kind === 'wait' && !lines.slice(i + 1).some((x) => x.text.startsWith('done'))) {
          holdFrom = l.offset;
          break;
        }
        if (kind === 'prompt' || kind === 'wait') events.push({ ...base, kind: 'prompt', text });
        else if (kind === 'reply' || kind === 'done') events.push({ ...base, kind: 'reply', text });
        else bad++;
      }
      return { events, holdFrom, bad, skipped: 0, unknown: 0 };
    },
  };
}

const projects = new ProjectResolver(() => null);

describe('sync', () => {
  it('journals, indexes and remembers how far it read', () => {
    const file = path.join(root, 's1.txt');
    writeFileSync(file, 'prompt add a parser\nreply done that\nnonsense\n');
    const adapter = lineAdapter([{ path: file, session: 's1', parent: null }]);
    const r = sync({ home, adapters: [adapter], masker, log, projects });
    expect(r.tools['manual']).toMatchObject({ files: 1, changed: 1, lines: 3, events: 2, bad: 1 });
    // Nothing new: the file isn't read again.
    expect(
      sync({ home, adapters: [adapter], masker, log, projects }).tools['manual'],
    ).toMatchObject({
      changed: 0,
      events: 0,
    });
    appendFileSync(file, 'prompt and a lexer\n');
    expect(sync({ home, adapters: [adapter], masker, log, projects }).tools['manual']?.events).toBe(
      1,
    );
    const store = Store.open(home.index, { readOnly: true });
    expect(search(store, 'lexer', { allProjects: true }).hits).toHaveLength(1);
    expect(store.getMeta(META_CLEAN)).toBe('1');
    store.close();
  });

  it('adds nothing when it reads lines again after a crash before the cursor save', () => {
    const file = path.join(root, 's1.txt');
    writeFileSync(file, 'prompt add a parser\nreply done that\nprompt and a lexer\n');
    const adapter = lineAdapter([{ path: file, session: 's1', parent: null }]);
    sync({ home, adapters: [adapter], masker, log, projects });
    const journalBytes = (): string[] =>
      listJournal(home.journal).map((j) => readFileSync(j.file, 'utf8'));
    const indexed = (): unknown => {
      const s = Store.open(home.index, { readOnly: true });
      try {
        return s.stats();
      } finally {
        s.close();
      }
    };
    const before = { journal: journalBytes(), index: indexed() };
    // The journal and index writes happened; the cursors file didn't.
    rmSync(home.cursors);
    const r = sync({ home, adapters: [adapter], masker, log, projects });
    expect(r.tools['manual']).toMatchObject({ lines: 3, events: 0 });
    expect({ journal: journalBytes(), index: indexed() }).toEqual(before);
  });

  it('picks up a plain file that became zstd where the plain read stopped', () => {
    const plain = path.join(root, 's1.jsonl');
    writeFileSync(plain, 'prompt add a parser\nreply done that\n');
    const files: SourceFile[] = [{ path: plain, session: 's1', parent: null }];
    const adapter = lineAdapter(files);
    sync({ home, adapters: [adapter], masker, log, projects });
    // The tool compresses the file, with a line written since the last sync.
    rmSync(plain);
    const zst = `${plain}.zst`;
    writeFileSync(
      zst,
      zstdCompressSync(Buffer.from('prompt add a parser\nreply done that\nprompt and a lexer\n')),
    );
    files.splice(0, 1, { path: zst, session: 's1', parent: null, encoding: 'zstd' });
    const r = sync({ home, adapters: [adapter], masker, log, projects });
    expect(r.tools['manual']).toMatchObject({ lines: 1, events: 1 });
    expect(
      sync({ home, adapters: [adapter], masker, log, projects }).tools['manual'],
    ).toMatchObject({ changed: 0, events: 0 });
    const journaled = listJournal(home.journal).flatMap((j) => readJournalFile(j.file).events);
    expect(journaled).toHaveLength(3);
  });

  it('leaves alone a zstd file of a known session whose bytes differ', () => {
    const plain = path.join(root, 's1.jsonl');
    writeFileSync(plain, 'prompt add a parser\nreply done that\n');
    const files: SourceFile[] = [{ path: plain, session: 's1', parent: null }];
    const adapter = lineAdapter(files);
    sync({ home, adapters: [adapter], masker, log, projects });
    rmSync(plain);
    const zst = `${plain}.zst`;
    writeFileSync(zst, zstdCompressSync(Buffer.from('prompt add a parser!\nreply done that\n')));
    files.splice(0, 1, { path: zst, session: 's1', parent: null, encoding: 'zstd' });
    expect(
      sync({ home, adapters: [adapter], masker, log, projects }).tools['manual'],
    ).toMatchObject({ changed: 0, events: 0 });
    expect(
      sync({ home, adapters: [adapter], masker, log, projects }).tools['manual'],
    ).toMatchObject({ changed: 0, events: 0 });
    const journaled = listJournal(home.journal).flatMap((j) => readJournalFile(j.file).events);
    expect(journaled).toHaveLength(2);
  });

  it('reads a zstd file of a session it has not seen, and counts one it cannot read', () => {
    const zst = path.join(root, 's2.jsonl.zst');
    writeFileSync(zst, zstdCompressSync(Buffer.from('prompt old work\nreply old reply\n')));
    const bad = path.join(root, 's3.jsonl.zst');
    writeFileSync(bad, 'not zstd\n');
    const adapter = lineAdapter([
      { path: zst, session: 's2', parent: null, encoding: 'zstd' },
      { path: bad, session: 's3', parent: null, encoding: 'zstd' },
    ]);
    const r = sync({ home, adapters: [adapter], masker, log, projects });
    expect(r.tools['manual']).toMatchObject({ events: 2, errors: 1 });
  });

  it('holds a file at a line the adapter wants to see again', () => {
    const file = path.join(root, 's1.txt');
    writeFileSync(file, 'prompt start\nwait long command\n');
    const calls: ParseContext[] = [];
    const adapter = lineAdapter([{ path: file, session: 's1', parent: null }], calls);
    expect(
      sync({ home, adapters: [adapter], masker, log, projects }).tools['manual'],
    ).toMatchObject({
      events: 1,
      held: 1,
    });
    const held = loadCursors(home.cursors)[cursorKey(file)];
    expect(held?.offset).toBe('prompt start\n'.length);
    // Unchanged, the held file is still read again, from the held line.
    sync({ home, adapters: [adapter], masker, log, projects });
    expect(calls.at(-1)?.startOffset).toBe('prompt start\n'.length);
    appendFileSync(file, 'done it finished\n');
    const r = sync({ home, adapters: [adapter], masker, log, projects });
    expect(r.tools['manual']).toMatchObject({ events: 2, held: 0 });
    expect(loadCursors(home.cursors)[cursorKey(file)]?.offset).toBe(
      'prompt start\nwait long command\ndone it finished\n'.length,
    );
  });

  it('drops off-record sessions and sessions with secret-shaped ids', () => {
    const a = path.join(root, 'a.txt');
    const b = path.join(root, 'b.txt');
    writeFileSync(a, 'prompt [off-record] private\n');
    writeFileSync(b, 'prompt fine\n');
    const bad = `ghp_${'A1b2C3d4'.repeat(4)}abcd`;
    const r = sync({
      home,
      adapters: [
        lineAdapter([
          { path: a, session: 'a', parent: null },
          { path: b, session: bad, parent: null },
        ]),
      ],
      masker,
      log,
      projects,
    });
    expect(r.tools['manual']).toMatchObject({ dropped: 2, events: 0 });
    expect(listJournal(home.journal)).toEqual([]);
  });

  it('counts files it cannot read and adapters that fail, and goes on', () => {
    const ok = path.join(root, 'ok.txt');
    writeFileSync(ok, 'prompt fine\n');
    const broken: Adapter = {
      tool: 'cursor',
      discover: () => {
        throw new Error('boom');
      },
      parse: () => ({ events: [], holdFrom: null, bad: 0, skipped: 0, unknown: 0 }),
    };
    const r = sync({
      home,
      adapters: [
        broken,
        lineAdapter([
          { path: path.join(root, 'gone.txt'), session: 'g', parent: null },
          { path: ok, session: 'ok', parent: null },
        ]),
      ],
      masker,
      log,
      projects,
    });
    expect(r.tools['cursor']?.errors).toBe(1);
    expect(r.tools['manual']).toMatchObject({ errors: 1, events: 1 });
  });

  it('catches the index up when the last writer stopped early, and rebuilds the same', () => {
    const file = path.join(root, 's1.txt');
    writeFileSync(file, 'prompt one\nreply two\n');
    const adapter = lineAdapter([{ path: file, session: 's1', parent: null }]);
    sync({ home, adapters: [adapter], masker, log, projects });
    // A sync that stopped after the journal write: the index lacks the new lines.
    const store = Store.open(home.index);
    store.setMeta(META_CLEAN, '0');
    store.removeSession('manual', 's1');
    store.close();
    const r = sync({ home, adapters: [adapter], masker, log, projects });
    expect(r.caughtUp).toBe(2);
    const rb = rebuild(home, log);
    expect(rb).toMatchObject({ events: 2, duplicates: 0, bad: 0 });
    const after = Store.open(home.index, { readOnly: true });
    expect(after.stats().events).toBe(2);
    after.close();
    const journaled = listJournal(home.journal).flatMap((j) => readJournalFile(j.file).events);
    expect(journaled).toHaveLength(2);
  });
});
