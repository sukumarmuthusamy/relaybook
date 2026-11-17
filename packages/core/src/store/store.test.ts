import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { appendEvents, deleteSession, journalFile } from '../journal.ts';
import { SessionBuilder } from '../test-support/events.ts';
import {
  compareVersions,
  databaseClass,
  openDb,
  sqliteInfo,
  StoreError,
  MIN_SQLITE,
} from './driver.ts';
import { migrate, schemaVersion } from './migrate.ts';
import { didLine, fold, MAX_BODY } from './passage.ts';
import { MIGRATIONS, SCHEMA_VERSION } from './schema.ts';
import { deleteIndex, Store } from './store.ts';

let dir: string;
let journal: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'rb-store-'));
  journal = path.join(dir, 'journal');
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const indexFile = (): string => path.join(dir, 'index.db');

function write(b: SessionBuilder, from = 0): void {
  appendEvents(journal, b.tool, b.session, b.events.slice(from));
}

/** The index's content without row numbers, which depend on the order files are read. */
function snapshot(store: Store): unknown {
  const db = store.db;
  return {
    // Seqs depend on read order too, so the session row's seqs are compared as event ids.
    sessions: db
      .prepare(
        'SELECT tool, session, project, cwd, model, branch, parent, first_at, last_at, events, ' +
          'stop_reason, stop_at, stop_source, ' +
          '(SELECT id FROM events WHERE seq = s.stop_seq) AS stop_id, ' +
          '(SELECT id FROM events WHERE seq = s.last_prompt_seq) AS last_prompt_id ' +
          'FROM sessions s ORDER BY tool, session',
      )
      .all(),
    events: db
      .prepare('SELECT id, kind, tool, session, project, at, path, payload FROM events ORDER BY id')
      .all(),
    passages: db
      .prepare(
        'SELECT ref, tool, session, project, first_at, last_at, prompt, body, files, tools, commands, tests, failed FROM passages ORDER BY ref',
      )
      .all(),
    files: db
      .prepare('SELECT f.key, e.id FROM file_events f JOIN events e ON e.seq = f.seq ORDER BY 1, 2')
      .all(),
    fts: db
      .prepare(
        "SELECT p.ref FROM passages_fts JOIN passages p ON p.rowid = passages_fts.rowid WHERE passages_fts MATCH 'calc OR test OR reply' ORDER BY p.ref",
      )
      .all(),
  };
}

describe('driver', () => {
  it('picks the class this Node has', () => {
    const { name } = databaseClass();
    expect(['Database', 'DatabaseSync']).toContain(name);
    const Fake = (): number => 1;
    expect(databaseClass({ Database: Fake, DatabaseSync: Object }).name).toBe('Database');
    expect(databaseClass({ DatabaseSync: Fake }).name).toBe('DatabaseSync');
    expect(() => databaseClass({})).toThrow(StoreError);
  });

  it('reports the SQLite version and FTS5', () => {
    const info = sqliteInfo();
    expect(info.fts5).toBe(true);
    expect(compareVersions(info.version, MIN_SQLITE)).toBeGreaterThanOrEqual(0);
  });

  it('compares versions by number', () => {
    expect(compareVersions('3.45.0', '3.9.9')).toBeGreaterThan(0);
    expect(compareVersions('3.45', '3.45.0')).toBe(0);
    expect(compareVersions('3.44.9', '3.45.0')).toBeLessThan(0);
  });

  it('binds whole numbers as INTEGER, so FTS5 applies a rowid constraint', () => {
    const db = openDb(':memory:');
    db.exec(
      "CREATE VIRTUAL TABLE t USING fts5(a); INSERT INTO t (rowid, a) VALUES (1, 'x y'), (2, 'x z'), (3, 'y z')",
    );
    const rows = (sql: string, ...p: (string | number)[]): number[] =>
      db
        .prepare(sql)
        .all(...p)
        .map((r) => Number(r['rowid']));
    expect(rows('SELECT rowid FROM t WHERE t MATCH ? AND rowid = ?', 'x OR y', 2)).toEqual([2]);
    expect(rows('SELECT rowid FROM t WHERE t MATCH ? AND rowid IN (?)', 'x OR y', 3)).toEqual([3]);
    expect(db.prepare('SELECT typeof(?) AS t, typeof(?) AS u').get(2, 2.5)).toEqual({
      t: 'integer',
      u: 'real',
    });
    db.close();
  });

  it('rolls a failed transaction back', () => {
    const db = openDb(':memory:');
    db.exec('CREATE TABLE t (x INTEGER)');
    expect(() =>
      db.transaction(() => {
        db.prepare('INSERT INTO t VALUES (1)').run();
        throw new Error('stop');
      }),
    ).toThrow('stop');
    expect(db.prepare('SELECT count(*) AS n FROM t').get()?.['n']).toBe(0);
    db.transaction(() => db.transaction(() => db.prepare('INSERT INTO t VALUES (2)').run()));
    expect(db.prepare('SELECT count(*) AS n FROM t').get()?.['n']).toBe(1);
    db.close();
    db.close();
  });
});

describe('migrations', () => {
  it('applies every migration once, in order', () => {
    const db = openDb(path.join(dir, 'm.db'));
    expect(migrate(db)).toEqual(MIGRATIONS.map((m) => m.version));
    expect(schemaVersion(db)).toBe(SCHEMA_VERSION);
    expect(migrate(db)).toEqual([]);
    db.close();
  });

  it('migrates every past schema forward', () => {
    // Each prefix of the list is a past release; migrating its index must reach the latest.
    for (let v = 0; v <= MIGRATIONS.length; v++) {
      const db = openDb(':memory:');
      migrate(db, MIGRATIONS.slice(0, v));
      expect(schemaVersion(db)).toBe(v);
      migrate(db);
      expect(schemaVersion(db)).toBe(SCHEMA_VERSION);
      db.close();
    }
  });

  it('fills the version 3 session columns from a version 2 index', () => {
    const db = openDb(':memory:');
    migrate(db, MIGRATIONS.slice(0, 2));
    const ins = db.prepare(
      'INSERT INTO events (seq, id, kind, tool, session, project, at, path, payload) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)',
    );
    ins.run(1, 'a'.repeat(32), 'prompt', 'codex', 's1', 'p', 10, '{"text":"one"}');
    ins.run(
      2,
      'b'.repeat(32),
      'stop',
      'codex',
      's1',
      'p',
      20,
      '{"reason":"limit","detail":null,"resetsAt":null}',
    );
    ins.run(3, 'c'.repeat(32), 'prompt', 'codex', 's1', 'p', 30, '{"text":"two"}');
    ins.run(4, 'd'.repeat(32), 'prompt', 'codex', 's2', 'p', 40, '{"text":"three"}');
    db.prepare(
      'INSERT INTO sessions (tool, session, project, first_at, last_at, events) VALUES (?, ?, ?, ?, ?, ?)',
    ).run('codex', 's1', 'p', 10, 30, 3);
    db.prepare(
      'INSERT INTO sessions (tool, session, project, first_at, last_at, events) VALUES (?, ?, ?, ?, ?, ?)',
    ).run('codex', 's2', 'p', 40, 40, 1);
    expect(migrate(db)).toEqual([3]);
    const rows = db
      .prepare(
        'SELECT session, stop_reason, stop_at, stop_source, stop_seq, last_prompt_seq FROM sessions ORDER BY session',
      )
      .all();
    expect(rows).toEqual([
      {
        session: 's1',
        stop_reason: 'limit',
        stop_at: 20,
        stop_source: null,
        stop_seq: 2,
        last_prompt_seq: 3,
      },
      {
        session: 's2',
        stop_reason: null,
        stop_at: null,
        stop_source: null,
        stop_seq: null,
        last_prompt_seq: 4,
      },
    ]);
    db.close();
  });

  it('rolls a failed migration back to the version before it', () => {
    const file = path.join(dir, 'm.db');
    const db = openDb(file);
    const broken = [
      ...MIGRATIONS,
      { version: MIGRATIONS.length + 1, name: 'broken', sql: 'CREATE TABLE ok (x); NOT SQL' },
    ];
    expect(() => migrate(db, broken)).toThrow();
    expect(schemaVersion(db)).toBe(SCHEMA_VERSION);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'ok'").get()).toBeUndefined();
    db.close();
    const again = openDb(file);
    expect(schemaVersion(again)).toBe(SCHEMA_VERSION);
    again.close();
  });

  it('refuses an index from a newer release, and migrations out of order', () => {
    const db = openDb(':memory:');
    db.exec(`PRAGMA user_version = ${String(SCHEMA_VERSION + 1)}`);
    expect(() => migrate(db)).toThrow(/knows up to/);
    const m = MIGRATIONS[0];
    if (m === undefined) throw new Error('no migrations');
    expect(() => migrate(openDb(':memory:'), [{ ...m, version: 2 }])).toThrow(/out of order/);
    db.close();
  });
});

describe('passages', () => {
  it('starts a passage at each prompt and folds what follows into it', () => {
    const b = new SessionBuilder('s1')
      .start()
      .prompt('first question')
      .reply('first reply')
      .call('Edit', 'edited calc.js')
      .edit('/work/a/calc.js')
      .edit('/work/a/calc.js')
      .cmd('npm test', true)
      .call('Bash', 'ran npm test (failed)')
      .prompt('second question')
      .usage();
    let open: ReturnType<typeof fold> = null;
    const seen: ReturnType<typeof fold>[] = [];
    b.events.forEach((e, i) => {
      open = fold(open, e, i);
      if (!seen.includes(open)) seen.push(open);
    });
    // The session start belongs to no passage; each prompt starts one.
    expect(seen.length).toBe(3);
    const [none, first, second] = seen;
    expect(none).toBeNull();
    expect(first).toMatchObject({
      prompt: 'first question',
      files: ['/work/a/calc.js'],
      tools: 2,
      commands: 1,
      tests: 1,
      failed: 1,
    });
    expect(first?.body).toBe(
      ['first question', 'first reply', 'edited calc.js', 'npm test', 'ran npm test (failed)'].join(
        '\n',
      ),
    );
    expect(second).toMatchObject({ prompt: 'second question', body: 'second question' });
  });

  it('says what a passage did in one line', () => {
    expect(didLine({ files: [], tools: 0, commands: 0, tests: 0, failed: 0 })).toBe(
      'conversation only',
    );
    expect(didLine({ files: [], tools: 2, commands: 0, tests: 0, failed: 0 })).toBe('2 tool calls');
    expect(
      didLine({
        files: ['/a/one.ts', 'C:\\b\\two.ts', 'three.ts', 'four.ts'],
        tools: 5,
        commands: 2,
        tests: 1,
        failed: 1,
      }),
    ).toBe('edited one.ts, two.ts, three.ts and 1 more; ran 2 commands, 1 test; 1 failed');
  });

  it('keeps a command once when its tool call already holds it', () => {
    const b = new SessionBuilder('s1')
      .prompt('list files')
      .call('Bash', '$ ls -A')
      .cmd('ls -A')
      .cmd('git status');
    let open: ReturnType<typeof fold> = null;
    for (const [i, e] of b.events.entries()) open = fold(open, e, i);
    expect(open?.body).toBe('list files\n$ ls -A\ngit status');
    expect(open?.commands).toBe(2);
  });

  it('keeps the start of a very long passage', () => {
    const b = new SessionBuilder('s1').prompt('x'.repeat(MAX_BODY - 10)).reply('y'.repeat(100));
    let open: ReturnType<typeof fold> = null;
    for (const [i, e] of b.events.entries()) open = fold(open, e, i);
    expect(open?.body.length).toBe(MAX_BODY);
  });
});

describe('Store', () => {
  function sample(): SessionBuilder[] {
    const a = new SessionBuilder('sess-a')
      .start()
      .prompt('add a calc module')
      .reply('I added calc.js with an add function.')
      .call('Write', 'wrote calc.js')
      .edit('/work/a/calc.js', 'create')
      .cmd('node --test', true)
      .call('Bash', 'ran node --test (failed)')
      .prompt('fix the failing test')
      .reply('The test passes now.')
      .edit('/work/a/Calc.test.js');
    const child = new SessionBuilder('sess-a.agent-1').start('sess-a').prompt('list files');
    const other = new SessionBuilder('sess-b', { project: 'proj-b', tool: 'manual' })
      .start()
      .prompt('reply about something else')
      .stop('user', 'hook:SessionEnd');
    return [a, child, other];
  }

  it('indexes the journal, and an incremental index equals a rebuild', () => {
    const [a, child, other] = sample();
    if (a === undefined || child === undefined || other === undefined) throw new Error();
    const inc = Store.open(indexFile());
    // Write and index in small steps, the way syncs do.
    const cut = 4;
    appendEvents(journal, a.tool, a.session, a.events.slice(0, cut));
    inc.indexSessionJournal(journal, a.tool, a.session);
    write(child);
    inc.indexSessionJournal(journal, child.tool, child.session);
    write(a, cut);
    inc.indexSessionJournal(journal, a.tool, a.session);
    write(other);
    inc.indexSessionJournal(journal, other.tool, other.session);

    const full = Store.open(path.join(dir, 'rebuild.db'));
    full.catchUp(journal);
    expect(snapshot(inc)).toEqual(snapshot(full));

    const stats = inc.stats();
    expect(stats).toMatchObject({
      schema: SCHEMA_VERSION,
      sessions: 3,
      events: a.events.length + child.events.length + other.events.length,
      passages: 4,
      byTool: { 'claude-code': 2, manual: 1 },
    });
    expect(stats.files).toBe(2);
    expect(inc.children('claude-code', 'sess-a')).toEqual(['sess-a.agent-1']);
    expect(inc.hasSession('claude-code', 'sess-a')).toBe(true);
    inc.close();
    full.close();
  });

  it('keeps the newest stop and prompt on the session row', () => {
    const b = new SessionBuilder('s-stop').start().prompt('one').stop('limit', 'hook:StopFailure');
    write(b);
    const s = Store.open(indexFile());
    s.catchUp(journal);
    const row = (): unknown =>
      s.db
        .prepare(
          'SELECT stop_reason, stop_source, stop_seq, last_prompt_seq FROM sessions WHERE session = ?',
        )
        .get('s-stop');
    expect(row()).toMatchObject({ stop_reason: 'limit', stop_source: 'hook:StopFailure' });
    const before = row() as { stop_seq: number; last_prompt_seq: number };
    expect(before.stop_seq).toBeGreaterThan(before.last_prompt_seq);
    // The session went on after the stop: the newer prompt is after the stop's seq.
    const n = b.events.length;
    b.prompt('two');
    write(b, n);
    s.indexSessionJournal(journal, b.tool, b.session);
    const after = row() as { stop_seq: number; last_prompt_seq: number; stop_reason: string };
    expect(after.stop_reason).toBe('limit');
    expect(after.last_prompt_seq).toBeGreaterThan(after.stop_seq);
    s.close();
  });

  it('indexes a line written twice once', () => {
    const [a] = sample();
    if (a === undefined) throw new Error();
    write(a);
    write(a);
    const s = Store.open(indexFile());
    const r = s.catchUp(journal);
    expect(r.events).toBe(a.events.length);
    expect(r.duplicates).toBe(a.events.length);
    expect(s.stats().events).toBe(a.events.length);
    s.close();
  });

  it('rebuilds in the order sessions started, so rowids follow time', () => {
    // File names sort the other way round from start times.
    write(new SessionBuilder('a-late', { at: Date.UTC(2026, 9, 2) }).start().prompt('late'));
    write(new SessionBuilder('b-early', { at: Date.UTC(2026, 9, 1) }).start().prompt('early'));
    const s = Store.open(indexFile());
    s.catchUp(journal);
    const order = s.db
      .prepare('SELECT session FROM passages ORDER BY rowid')
      .all()
      .map((r) => r['session']);
    expect(order).toEqual(['b-early', 'a-late']);
    s.close();
  });

  it('catches up in session start order after a rebuild that stopped part way', () => {
    // File names sort differently from start times: a-late, b-early, c-mid.
    const late = new SessionBuilder('a-late', { at: Date.UTC(2026, 9, 3) }).start().prompt('late');
    const early = new SessionBuilder('b-early', { at: Date.UTC(2026, 9, 1) })
      .start()
      .prompt('early');
    const mid = new SessionBuilder('c-mid', { at: Date.UTC(2026, 9, 2) }).start().prompt('mid');
    for (const b of [late, early, mid]) write(b);
    const order = (s: Store): unknown[] =>
      s.db
        .prepare('SELECT session FROM passages ORDER BY rowid')
        .all()
        .map((r) => r['session']);

    // A rebuild that stopped after its first batch: only the earliest session is in, and
    // the index is marked unclean.
    const s = Store.open(indexFile());
    s.setMeta('clean', '0');
    s.indexSessionJournal(journal, early.tool, early.session);
    s.close();
    const resumed = Store.open(indexFile());
    resumed.catchUp(journal);
    const got = order(resumed);
    resumed.close();

    deleteIndex(indexFile());
    const clean = Store.open(indexFile());
    clean.catchUp(journal);
    expect(got).toEqual(order(clean));
    expect(got).toEqual(['b-early', 'c-mid', 'a-late']);
    clean.close();
  });

  it('drops a version 1 index on upgrade and catches up from the journal', () => {
    const [a] = sample();
    if (a === undefined) throw new Error();
    write(a);
    const old = openDb(indexFile());
    migrate(old, MIGRATIONS.slice(0, 1));
    old.exec("INSERT INTO meta (key, value) VALUES ('clean', '1')");
    old.close();
    const s = Store.open(indexFile());
    expect(schemaVersion(s.db)).toBe(SCHEMA_VERSION);
    expect(s.getMeta('clean')).toBe('0');
    expect(s.stats().events).toBe(0);
    expect(s.catchUp(journal).events).toBe(a.events.length);
    expect(s.stats().passages).toBeGreaterThan(0);
    s.close();
  });

  it('catches up after a sync stopped between the journal and the index', () => {
    const [a, child] = sample();
    if (a === undefined || child === undefined) throw new Error();
    const s = Store.open(indexFile());
    write(a);
    s.indexSessionJournal(journal, a.tool, a.session);
    write(child); // not indexed: the sync stopped here
    expect(s.hasSession(child.tool, child.session)).toBe(false);
    s.catchUp(journal);
    expect(s.hasSession(child.tool, child.session)).toBe(true);
    s.close();
  });

  it('skips bad lines and leaves a torn last line for later', () => {
    const [a] = sample();
    if (a === undefined) throw new Error();
    write(a);
    const file = journalFile(journal, a.tool, a.session);
    appendFileSync(file, 'not json\n{"v":1}\n{"half":');
    const s = Store.open(indexFile());
    const r = s.catchUp(journal);
    expect(r.bad).toBe(2);
    expect(r.events).toBe(a.events.length);
    // The torn line is completed by the next write and then counted as bad once.
    appendFileSync(file, '1}\n');
    expect(s.catchUp(journal).bad).toBe(1);
    expect(s.catchUp(journal)).toEqual({ events: 0, duplicates: 0, bad: 0 });
    s.close();
  });

  it('drops a session whose journal file is gone, and reindexes a replaced one', () => {
    const [a, child] = sample();
    if (a === undefined || child === undefined) throw new Error();
    write(a);
    write(child);
    const s = Store.open(indexFile());
    s.catchUp(journal);
    deleteSession(journal, child.tool, child.session);
    s.catchUp(journal);
    expect(s.hasSession(child.tool, child.session)).toBe(false);
    expect(s.indexSessionJournal(journal, child.tool, child.session)).toBeNull();

    // A shorter file than the index has read means it was replaced.
    const file = journalFile(journal, a.tool, a.session);
    writeFileSync(file, `${JSON.stringify(a.events[0])}\n`);
    s.catchUp(journal);
    expect(s.stats().events).toBe(1);
    s.close();
  });

  it('removes a session completely', () => {
    const [a] = sample();
    if (a === undefined) throw new Error();
    write(a);
    const s = Store.open(indexFile());
    s.catchUp(journal);
    s.removeSession(a.tool, a.session);
    const db = s.db;
    for (const t of ['events', 'passages', 'sessions', 'file_events', 'journal_files'])
      expect(db.prepare(`SELECT count(*) AS n FROM ${t}`).get()?.['n']).toBe(0);
    expect(
      db.prepare("SELECT count(*) AS n FROM passages_fts WHERE passages_fts MATCH 'calc'").get()?.[
        'n'
      ],
    ).toBe(0);
    s.close();
  });

  it('opens read-only only when the index exists at this version', () => {
    expect(() => Store.open(indexFile(), { readOnly: true })).toThrow(/no index/);
    const s = Store.open(indexFile());
    s.setMeta('k', 'v1');
    s.setMeta('k', 'v2');
    expect(s.getMeta('k')).toBe('v2');
    expect(s.getMeta('none')).toBeNull();
    s.close();
    const ro = Store.open(indexFile(), { readOnly: true });
    expect(ro.getMeta('k')).toBe('v2');
    expect(() => {
      ro.setMeta('k', 'v3');
    }).toThrow();
    ro.close();

    const db = openDb(indexFile());
    db.exec('PRAGMA user_version = 99');
    db.close();
    expect(() => Store.open(indexFile(), { readOnly: true })).toThrow(/schema version 99/);
    expect(() => Store.open(indexFile())).toThrow(`knows up to ${String(SCHEMA_VERSION)}`);
    deleteIndex(indexFile());
    Store.open(indexFile()).close();
  });
});
