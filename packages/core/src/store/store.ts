// The index: index.db, built from the journal and nothing else.
//
// Each journal file is indexed from where the index last stopped in it, so an
// interrupted sync catches up on the next one, and a rebuild is the same work from
// byte 0. Event ids are unique, so a line written twice to the journal (a crash between
// the journal write and the cursor save) is indexed once.

import { createHash } from 'node:crypto';
import { closeSync, openSync, readSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import type { RelayEvent, Tool } from '../events.ts';
import { isTool, parseEvent } from '../events.ts';
import { createPrivateFile, errorCode, retryBusy, tightenMode } from '../fsutil.ts';
import { listJournal, sessionFileName } from '../journal.ts';
import { pathKey } from '../paths.ts';
import type { Db, Row, SqlValue } from './driver.ts';
import { openDb, StoreError } from './driver.ts';
import { migrate, schemaVersion } from './migrate.ts';
import type { PassageState } from './passage.ts';
import { fold } from './passage.ts';
import { SCHEMA_VERSION } from './schema.ts';

export interface StoreOptions {
  readOnly?: boolean;
  /** SQLite page cache in KiB. */
  cacheKiB?: number;
  /** Bytes of the file SQLite may memory-map. */
  mmapBytes?: number;
  /** Path keys are case-folded as on this platform (see paths.ts). */
  platform?: NodeJS.Platform;
}

export interface IndexResult {
  events: number;
  duplicates: number;
  bad: number;
}

export interface StoreStats {
  schema: number;
  sessions: number;
  events: number;
  passages: number;
  files: number;
  byTool: Record<string, number>;
  lastAt: number | null;
}

/**
 * The full-text token for a passage's project, so a search in one project is an FTS5
 * match. A hash, because a project id can be a path, which the tokenizer would split.
 */
export function scopeToken(project: string | null): string {
  const hash = createHash('sha256')
    .update(project ?? '\u0000')
    .digest('hex');
  return `p${hash.slice(0, 24)}`;
}

/** Journal lines indexed per transaction when catching up or rebuilding. */
export const CATCH_UP_BATCH = 50_000;

const BASE_KEYS = new Set(['v', 'id', 'kind', 'tool', 'session', 'project', 'at']);

function num(v: SqlValue | undefined): number {
  return typeof v === 'number' ? v : typeof v === 'bigint' ? Number(v) : 0;
}
function str(v: SqlValue | undefined): string {
  return typeof v === 'string' ? v : '';
}
function nstr(v: SqlValue | undefined): string | null {
  return typeof v === 'string' ? v : null;
}

/** Index files: the database and its write-ahead log. */
export function indexFiles(file: string): string[] {
  return [file, `${file}-wal`, `${file}-shm`, `${file}-journal`];
}

/** Deletes the index, for a rebuild. The caller holds the writer lock. */
export function deleteIndex(file: string): void {
  for (const f of indexFiles(file)) {
    retryBusy(() => {
      rmSync(f, { force: true });
    });
  }
}

function payloadOf(event: RelayEvent): string {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(event)) if (!BASE_KEYS.has(k)) out[k] = v;
  return JSON.stringify(out);
}

/** Rebuilds an event from an `events` row. Null if the row doesn't pass the event checks. */
export function eventFromRow(row: Row): RelayEvent | null {
  let payload: unknown;
  try {
    payload = JSON.parse(str(row['payload']));
  } catch {
    return null;
  }
  if (typeof payload !== 'object' || payload === null) return null;
  return parseEvent({
    ...payload,
    v: 1,
    id: row['id'],
    kind: row['kind'],
    tool: row['tool'],
    session: row['session'],
    project: row['project'],
    at: num(row['at']),
  });
}

function passageFromRow(row: Row): PassageState & { rowid: number } {
  return {
    rowid: num(row['rowid']),
    ref: str(row['ref']),
    tool: str(row['tool']),
    session: str(row['session']),
    project: nstr(row['project']),
    firstAt: num(row['first_at']),
    lastAt: num(row['last_at']),
    firstSeq: num(row['first_seq']),
    prompt: str(row['prompt']),
    body: str(row['body']),
    files: str(row['files']) === '' ? [] : str(row['files']).split('\n'),
    tools: num(row['tools']),
    commands: num(row['commands']),
    tests: num(row['tests']),
    failed: num(row['failed']),
  };
}

/**
 * The time of a journal file's first event, from its first line. A file whose first
 * line can't be read sorts last.
 */
function firstEventAt(file: string): number {
  let fd: number;
  try {
    fd = retryBusy(() => openSync(file, 'r'));
  } catch {
    return Number.MAX_SAFE_INTEGER;
  }
  try {
    const buf = Buffer.alloc(16_384);
    const n = readSync(fd, buf, 0, buf.length, 0);
    const end = buf.subarray(0, n).indexOf(0x0a);
    const value: unknown = JSON.parse(buf.subarray(0, end === -1 ? n : end).toString('utf8'));
    const at = typeof value === 'object' && value !== null ? (value as Row)['at'] : undefined;
    return typeof at === 'number' ? at : Number.MAX_SAFE_INTEGER;
  } catch {
    return Number.MAX_SAFE_INTEGER;
  } finally {
    closeSync(fd);
  }
}

/** Reads `file` from `offset` to its last newline. */
function readTail(file: string, offset: number): { text: string; end: number } | null {
  let fd: number;
  try {
    fd = retryBusy(() => openSync(file, 'r'));
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return null;
    throw err;
  }
  try {
    const size = statSync(file).size;
    if (size <= offset) return { text: '', end: size };
    const buf = Buffer.alloc(size - offset);
    let read = 0;
    while (read < buf.length) {
      const n = readSync(fd, buf, read, buf.length - read, offset + read);
      if (n === 0) break;
      read += n;
    }
    const last = buf.lastIndexOf(0x0a, read - 1);
    if (last === -1) return { text: '', end: offset };
    return { text: buf.subarray(0, last + 1).toString('utf8'), end: offset + last + 1 };
  } finally {
    closeSync(fd);
  }
}

export class Store {
  readonly db: Db;
  readonly file: string;
  private readonly platform: NodeJS.Platform;

  private constructor(db: Db, file: string, platform: NodeJS.Platform) {
    this.db = db;
    this.file = file;
    this.platform = platform;
  }

  /**
   * Opens the index, creating and migrating it unless read-only. A read-only open of a
   * missing index, or of one at another schema version, is an error with a fix line.
   */
  static open(file: string, options: StoreOptions = {}): Store {
    const readOnly = options.readOnly ?? false;
    if (readOnly && file !== ':memory:') {
      try {
        statSync(file);
      } catch {
        throw new StoreError(
          'index-missing',
          `There's no index at ${file}.`,
          'Run `relaybook sync` to create it.',
        );
      }
    }
    if (!readOnly && file !== ':memory:') {
      // SQLite makes a new database file with its default mode (0644 under the usual umask)
      // and gives its WAL and shared-memory files the database file's mode. So the file is
      // made 0600 before SQLite opens it, and files an earlier build left open are closed.
      createPrivateFile(file);
      for (const suffix of ['', '-wal', '-shm', '-journal']) tightenMode(`${file}${suffix}`);
    }
    const db = openDb(file, { readOnly });
    try {
      if (!readOnly && file !== ':memory:') db.prepare('PRAGMA journal_mode = WAL').get();
      db.exec('PRAGMA synchronous = NORMAL');
      db.exec('PRAGMA temp_store = MEMORY');
      db.exec(`PRAGMA cache_size = ${String(-(options.cacheKiB ?? 32_768))}`);
      db.prepare(`PRAGMA mmap_size = ${String(options.mmapBytes ?? 268_435_456)}`).get();
      if (readOnly) {
        const v = schemaVersion(db);
        if (v !== SCHEMA_VERSION) {
          throw new StoreError(
            'index-version',
            `The index has schema version ${String(v)}, and this Relaybook uses ${String(SCHEMA_VERSION)}.`,
            'Run `relaybook sync` to update it, or `relaybook rebuild`.',
          );
        }
      } else {
        migrate(db);
      }
    } catch (err) {
      db.close();
      throw err;
    }
    return new Store(db, file, options.platform ?? process.platform);
  }

  close(): void {
    this.db.close();
  }

  getMeta(key: string): string | null {
    return nstr(this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key)?.['value']);
  }

  setMeta(key: string, value: string): void {
    this.db
      .prepare(
        'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
      )
      .run(key, value);
  }

  /**
   * Indexes events in journal order. Events already in the index are skipped. All
   * events of one session must come in the order the journal has them.
   */
  indexEvents(events: readonly RelayEvent[]): IndexResult {
    const result: IndexResult = { events: 0, duplicates: 0, bad: 0 };
    if (events.length === 0) return result;
    const bySession = new Map<string, RelayEvent[]>();
    for (const e of events) {
      const k = `${e.tool}\u0000${e.session}`;
      let list = bySession.get(k);
      if (list === undefined) bySession.set(k, (list = []));
      list.push(e);
    }
    this.db.transaction(() => {
      for (const list of bySession.values()) this.indexSession(list, result);
    });
    return result;
  }

  private indexSession(events: readonly RelayEvent[], result: IndexResult): void {
    const first = events[0];
    if (first === undefined) return;
    const { tool, session } = first;
    const db = this.db;
    const insertEvent = db.prepare(
      'INSERT INTO events (id, kind, tool, session, project, at, path, payload) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING RETURNING seq',
    );
    const insertFile = db.prepare('INSERT OR IGNORE INTO file_events (key, seq) VALUES (?, ?)');
    const lastRow = db
      .prepare(
        'SELECT * FROM passages WHERE tool = ? AND session = ? ORDER BY first_seq DESC LIMIT 1',
      )
      .get(tool, session);
    let open: (PassageState & { rowid?: number }) | null =
      lastRow === undefined ? null : passageFromRow(lastRow);
    const touched: (PassageState & { rowid?: number })[] = [];
    let added = 0;
    let firstAt = Number.MAX_SAFE_INTEGER;
    let lastAt = 0;
    let start: Extract<RelayEvent, { kind: 'session.start' }> | null = null;
    let stop: { event: Extract<RelayEvent, { kind: 'stop' }>; seq: number } | null = null;
    let lastPromptSeq: number | null = null;
    let project: string | null = null;

    for (const e of events) {
      const row = insertEvent.get(
        e.id,
        e.kind,
        e.tool,
        e.session,
        e.project,
        e.at,
        e.kind === 'file.edit' ? e.path : null,
        payloadOf(e),
      );
      if (row === undefined) {
        result.duplicates++;
        continue;
      }
      const seq = num(row['seq']);
      result.events++;
      added++;
      firstAt = Math.min(firstAt, e.at);
      lastAt = Math.max(lastAt, e.at);
      project ??= e.project;
      if (e.kind === 'session.start') start = e;
      else if (e.kind === 'stop') stop = { event: e, seq };
      else if (e.kind === 'prompt') lastPromptSeq = seq;
      if (e.kind === 'file.edit') insertFile.run(pathKey(e.path, this.platform), seq);
      const next = fold(open, e, seq);
      if (next === null) continue;
      if (next !== open) {
        open = next;
        touched.push(next);
      } else if (!touched.includes(next)) {
        touched.push(next);
      }
    }
    if (added === 0) return;

    const insertPassage = db.prepare(
      'INSERT INTO passages (ref, tool, session, project, scope, first_at, last_at, first_seq, prompt, body, files, tools, commands, tests, failed) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );
    const updatePassage = db.prepare(
      'UPDATE passages SET last_at = ?, body = ?, files = ?, tools = ?, commands = ?, tests = ?, failed = ? WHERE rowid = ?',
    );
    for (const p of touched) {
      const files = p.files.join('\n');
      if (p.rowid === undefined) {
        insertPassage.run(
          p.ref,
          p.tool,
          p.session,
          p.project,
          scopeToken(p.project),
          p.firstAt,
          p.lastAt,
          p.firstSeq,
          p.prompt,
          p.body,
          files,
          p.tools,
          p.commands,
          p.tests,
          p.failed,
        );
      } else {
        updatePassage.run(p.lastAt, p.body, files, p.tools, p.commands, p.tests, p.failed, p.rowid);
      }
    }

    db.prepare(
      'INSERT INTO sessions (tool, session, project, first_at, last_at, events) VALUES (?, ?, ?, ?, ?, ?) ' +
        'ON CONFLICT (tool, session) DO UPDATE SET first_at = min(first_at, excluded.first_at), ' +
        'last_at = max(last_at, excluded.last_at), events = events + excluded.events, ' +
        'project = coalesce(project, excluded.project)',
    ).run(tool, session, project, firstAt, lastAt, added);
    if (start !== null) {
      db.prepare(
        'UPDATE sessions SET cwd = ?, model = ?, branch = ?, parent = ?, project = coalesce(?, project) WHERE tool = ? AND session = ?',
      ).run(start.cwd, start.model, start.branch, start.parent, start.project, tool, session);
    }
    if (lastPromptSeq !== null) {
      db.prepare(
        'UPDATE sessions SET last_prompt_seq = max(coalesce(last_prompt_seq, 0), ?) WHERE tool = ? AND session = ?',
      ).run(lastPromptSeq, tool, session);
    }
    if (stop !== null) {
      db.prepare(
        'UPDATE sessions SET stop_reason = ?, stop_at = ?, stop_source = ?, stop_seq = ? ' +
          'WHERE tool = ? AND session = ? AND coalesce(stop_seq, 0) < ?',
      ).run(stop.event.reason, stop.event.at, stop.event.source, stop.seq, tool, session, stop.seq);
    }
  }

  /**
   * Indexes whatever part of one journal file the index doesn't have yet. Returns null
   * when the file is gone.
   */
  indexJournalFile(tool: Tool, file: string): IndexResult | null {
    const name = path.basename(file);
    const row = this.db
      .prepare('SELECT bytes, session FROM journal_files WHERE tool = ? AND name = ?')
      .get(tool, name);
    let offset = row === undefined ? 0 : num(row['bytes']);
    let size: number;
    try {
      size = statSync(file).size;
    } catch (err) {
      if (errorCode(err) === 'ENOENT') return null;
      throw err;
    }
    if (size < offset) {
      // The journal only grows. A shorter file was replaced: index it again.
      const session = nstr(row?.['session']);
      if (session !== null) this.removeSession(tool, session);
      offset = 0;
    }
    const tail = readTail(file, offset);
    if (tail === null) return null;
    const result: IndexResult = { events: 0, duplicates: 0, bad: 0 };
    const events: RelayEvent[] = [];
    for (const line of tail.text.split('\n')) {
      if (line.trim() === '') continue;
      let value: unknown;
      try {
        value = JSON.parse(line);
      } catch {
        result.bad++;
        continue;
      }
      const e = parseEvent(value);
      if (e?.tool !== tool) result.bad++;
      else events.push(e);
    }
    this.db.transaction(() => {
      const r = this.indexEvents(events);
      result.events += r.events;
      result.duplicates += r.duplicates;
      const session = events[0]?.session ?? nstr(row?.['session']);
      if (session !== null) {
        this.db
          .prepare(
            'INSERT INTO journal_files (tool, name, session, bytes) VALUES (?, ?, ?, ?) ' +
              'ON CONFLICT (tool, name) DO UPDATE SET bytes = excluded.bytes, session = excluded.session',
          )
          .run(tool, name, session, tail.end);
      }
    });
    return result;
  }

  /** Indexes the journal file of one session, after a sync appended to it. */
  indexSessionJournal(journalDir: string, tool: Tool, session: string): IndexResult | null {
    return this.indexJournalFile(tool, path.join(journalDir, tool, sessionFileName(session)));
  }

  /**
   * Brings the index level with the whole journal: new and grown files are indexed,
   * and sessions whose journal file is gone are removed. A rebuild is this on an empty
   * index.
   */
  catchUp(journalDir: string): IndexResult {
    const total: IndexResult = { events: 0, duplicates: 0, bad: 0 };
    const seen = new Set<string>();
    // Sessions go in the order they started, so rowids follow time the way they do when
    // sessions arrive one sync at a time. Search relies on that when it ranks only the
    // newest matches of a very common word. That holds for an empty index (a rebuild)
    // and for one a rebuild left part way: it stopped after a batch, so what it holds is
    // the earliest sessions, and the rest follow in order. Files already indexed are
    // only checked, so the order costs one short read per file.
    const at = new Map(listJournal(journalDir).map((e) => [e, firstEventAt(e.file)]));
    const entries = [...at.keys()].sort(
      (a, b) => (at.get(a) ?? 0) - (at.get(b) ?? 0) || (a.file < b.file ? -1 : 1),
    );
    // Files are indexed in batches, one transaction each. A commit per file would make
    // FTS5 write and merge a new segment for every session, which made a rebuild of
    // 10,000 sessions spend most of its time committing.
    let i = 0;
    while (i < entries.length) {
      this.db.transaction(() => {
        let work = 0;
        while (i < entries.length && work < CATCH_UP_BATCH) {
          const entry = entries[i++];
          if (entry === undefined) break;
          seen.add(`${entry.tool}\u0000${path.basename(entry.file)}`);
          const r = this.indexJournalFile(entry.tool, entry.file);
          if (r === null) continue;
          work += r.events + r.duplicates + r.bad;
          total.events += r.events;
          total.duplicates += r.duplicates;
          total.bad += r.bad;
        }
      });
    }
    for (const row of this.db.prepare('SELECT tool, name, session FROM journal_files').all()) {
      const tool = row['tool'];
      if (!isTool(tool) || seen.has(`${tool}\u0000${str(row['name'])}`)) continue;
      this.removeSession(tool, str(row['session']));
    }
    return total;
  }

  /** Removes everything the index has about a session. */
  removeSession(tool: Tool, session: string): void {
    this.db.transaction(() => {
      const db = this.db;
      db.prepare('DELETE FROM passages WHERE tool = ? AND session = ?').run(tool, session);
      db.prepare('DELETE FROM events WHERE tool = ? AND session = ?').run(tool, session);
      db.prepare('DELETE FROM sessions WHERE tool = ? AND session = ?').run(tool, session);
      db.prepare('DELETE FROM journal_files WHERE tool = ? AND session = ?').run(tool, session);
    });
  }

  /** The sessions the index records as started by `parent` (subagents). */
  children(tool: Tool, parent: string): string[] {
    return this.db
      .prepare(
        'SELECT session FROM sessions WHERE tool = ? AND parent = ? AND session <> ? ORDER BY session',
      )
      .all(tool, parent, parent)
      .map((r) => str(r['session']));
  }

  /** The project the index has for a session: undefined when it doesn't know the session. */
  sessionProject(tool: Tool, session: string): string | null | undefined {
    const row = this.db
      .prepare('SELECT project FROM sessions WHERE tool = ? AND session = ?')
      .get(tool, session);
    return row === undefined ? undefined : nstr(row['project']);
  }

  hasEvent(id: string): boolean {
    return this.db.prepare('SELECT 1 AS x FROM events WHERE id = ?').get(id) !== undefined;
  }

  hasSession(tool: Tool, session: string): boolean {
    return (
      this.db
        .prepare('SELECT 1 AS x FROM sessions WHERE tool = ? AND session = ?')
        .get(tool, session) !== undefined
    );
  }

  stats(): StoreStats {
    const db = this.db;
    const count = (sql: string): number => num(db.prepare(sql).get()?.['n']);
    const byTool: Record<string, number> = {};
    for (const r of db
      .prepare('SELECT tool, count(*) AS n FROM sessions GROUP BY tool ORDER BY tool')
      .all())
      byTool[str(r['tool'])] = num(r['n']);
    const last = db.prepare('SELECT max(last_at) AS n FROM sessions').get()?.['n'];
    return {
      schema: schemaVersion(db),
      sessions: count('SELECT count(*) AS n FROM sessions'),
      events: count('SELECT count(*) AS n FROM events'),
      passages: count('SELECT count(*) AS n FROM passages'),
      files: count('SELECT count(DISTINCT key) AS n FROM file_events'),
      byTool,
      lastAt: last === null || last === undefined ? null : num(last),
    };
  }
}
