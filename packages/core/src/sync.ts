// Sync and rebuild.
//
// sync: for each adapter's transcript files, read the new complete lines, parse them,
// check them against the off-record rules, mask them, append them to the journal and
// index them. One writer at a time, under the lock. Cursors are saved at the end, so
// a sync that stops early reads the same lines again next time; event ids are stable
// and the index skips ids it has, so that costs time and nothing else.
//
// rebuild: delete the index and index the whole journal again.

import { statSync } from 'node:fs';
import type { Adapter, SourceFile } from './adapter.ts';
import type { CursorMap } from './cursors.ts';
import type { ReadResult } from './cursors.ts';
import {
  cursorKey,
  loadCursors,
  mayHaveChanged,
  readNewLines,
  readNewLinesZstd,
  saveCursors,
} from './cursors.ts';
import type { MaskedEvent, RelayEvent } from './events.ts';
import { errorCode, tightenTree } from './fsutil.ts';
import type { Home } from './home.ts';
import { ensureHome } from './home.ts';
import { appendEvents } from './journal.ts';
import { withLock } from './lock.ts';
import type { Logger } from './log.ts';
import type { Masker } from './mask/masker.ts';
import { Tombstones } from './offrecord.ts';
import { ProjectResolver } from './project.ts';
import type { SpoolReport } from './spool.ts';
import { ingestSpool } from './spool.ts';
import { deleteIndex, Store } from './store/store.ts';

export interface ToolReport {
  files: number;
  /** Files with new lines since the last sync. */
  changed: number;
  lines: number;
  events: number;
  /** Sessions dropped: off the record, or an id the masker refused. */
  dropped: number;
  bad: number;
  skipped: number;
  unknown: number;
  /** Files with a tool call still waiting for its result. */
  held: number;
  /** Files that couldn't be read (gone, locked). */
  errors: number;
}

export interface SyncReport {
  tools: Record<string, ToolReport>;
  /** What hooks left in the spool, and what became of it. */
  spool: SpoolReport;
  /** Events the index took from the journal before the sync, after one that stopped early. */
  caughtUp: number;
  ms: number;
}

export interface SyncOptions {
  home: Home;
  adapters: readonly Adapter[];
  masker: Masker;
  log: Logger;
  projects?: ProjectResolver;
  now?: () => number;
}

const emptyReport = (): ToolReport => ({
  files: 0,
  changed: 0,
  lines: 0,
  events: 0,
  dropped: 0,
  bad: 0,
  skipped: 0,
  unknown: 0,
  held: 0,
  errors: 0,
});

/** Index meta key: '1' when the last writer finished, so the index matches the journal. */
export const META_CLEAN = 'clean';
/** Page cache for a rebuild, in KiB. */
export const REBUILD_CACHE_KIB = 262_144;
export const META_LAST_SYNC = 'last_sync';

/**
 * Opens the index for writing and makes sure it holds the whole journal. Returns how
 * many events had to be caught up.
 */
function openForWrite(home: Home): { store: Store; caughtUp: number } {
  const store = Store.open(home.index);
  let caughtUp = 0;
  if (store.getMeta(META_CLEAN) !== '1') caughtUp = store.catchUp(home.journal).events;
  store.setMeta(META_CLEAN, '0');
  return { store, caughtUp };
}

function syncFile(
  o: SyncOptions,
  adapter: Adapter,
  src: SourceFile,
  cursors: CursorMap,
  ctx: { store: Store; tombstones: Tombstones; projects: ProjectResolver; report: ToolReport },
): void {
  const { store, tombstones, report } = ctx;
  const key = cursorKey(src.path);
  const prev = cursors[key];
  let mtimeMs: number;
  try {
    const st = statSync(src.path);
    if (!mayHaveChanged(prev, st.size, st.mtimeMs)) return;
    mtimeMs = st.mtimeMs;
  } catch (err) {
    report.errors++;
    o.log.warn('sync.stat', { tool: adapter.tool, err: errorCode(err) ?? 'unknown' });
    return;
  }
  let read: ReadResult;
  if (src.encoding === 'zstd') {
    const r = readZstd(src, prev, cursors, store, adapter);
    if (r === null) {
      o.log.info('sync.zstd-known', { tool: adapter.tool });
      return;
    }
    read = r;
  } else {
    read = readNewLines(src.path, prev);
  }
  report.changed++;
  report.lines += read.lines.length;
  const startOffset = read.reset || prev === undefined ? 0 : prev.offset;
  const now = (o.now ?? Date.now)();
  const known = startOffset > 0 ? store.sessionProject(adapter.tool, src.session) : undefined;
  const parsed = adapter.parse(read.lines, {
    tool: adapter.tool,
    session: src.session,
    parent: src.parent,
    startOffset,
    project: (cwd) => ctx.projects.resolve(cwd).id,
    mtimeMs,
    now,
    ...(known === undefined ? {} : { known: { project: known } }),
  });
  report.bad += parsed.bad;
  report.skipped += parsed.skipped;
  report.unknown += parsed.unknown;

  // An adapter reads one session per file, but nothing below depends on that.
  const bySession = new Map<string, RelayEvent[]>();
  for (const e of parsed.events) {
    if (e.tool !== adapter.tool) continue;
    let list = bySession.get(e.session);
    if (list === undefined) bySession.set(e.session, (list = []));
    list.push(e);
  }
  for (const [session, events] of bySession) {
    const parent = session === src.session ? src.parent : null;
    if (!tombstones.admit(o.home.journal, adapter.tool, session, parent, events, now)) {
      report.dropped++;
      o.log.info('sync.dropped', { tool: adapter.tool, reason: 'off-record' });
      continue;
    }
    const fresh = events.filter((e) => !store.hasEvent(e.id));
    let masked: MaskedEvent[];
    try {
      masked = fresh.map((e) => o.masker.maskEvent(e));
    } catch {
      report.dropped++;
      o.log.warn('sync.dropped', { tool: adapter.tool, reason: 'session-id' });
      continue;
    }
    appendEvents(o.home.journal, adapter.tool, session, masked);
    store.indexSessionJournal(o.home.journal, adapter.tool, session);
    report.events += masked.length;
  }

  if (parsed.holdFrom !== null && parsed.holdFrom < read.cursor.offset) {
    report.held++;
    // Read again from the held line. A size that can't match makes the next sync look.
    cursors[key] = { ...read.cursor, offset: Math.max(parsed.holdFrom, 0), size: 0 };
  } else {
    cursors[key] = read.cursor;
  }
}

/**
 * Reads a zstd file. A tool may compress a session's file after it was read plain, so a
 * compressed file without a cursor of its own picks up the plain file's cursor: if the
 * decompressed bytes start the same, only what follows is read. A session the index
 * already has whose compressed bytes don't match is left alone, because its event ids
 * come from byte offsets, and different bytes would index its events twice. Returns null
 * in that case, after saving a cursor so the file isn't checked again until it changes.
 */
function readZstd(
  src: SourceFile,
  prev: CursorMap[string] | undefined,
  cursors: CursorMap,
  store: Store,
  adapter: Adapter,
): ReadResult | null {
  if (prev !== undefined) return readNewLinesZstd(src.path, prev);
  const plainKey = src.path.endsWith('.zst') ? cursorKey(src.path.slice(0, -4)) : null;
  const plain = plainKey === null ? undefined : cursors[plainKey];
  const read = readNewLinesZstd(src.path, plain);
  if (plainKey !== null && plain !== undefined) Reflect.deleteProperty(cursors, plainKey);
  const known = store.hasSession(adapter.tool, src.session);
  if (known && (plain === undefined || read.reset)) {
    cursors[cursorKey(src.path)] = read.cursor;
    return null;
  }
  return read;
}

/** Reads every adapter's new lines into the journal and the index. */
export function sync(o: SyncOptions): SyncReport {
  const started = performance.now();
  ensureHome(o.home);
  return withLock(o.home.lock, () => {
    // Earlier builds left connect's records and backups, and the spool files a sync wrote,
    // readable by others on POSIX. Close them; links are never followed. Store.open does the
    // same for the index files.
    const tightened = tightenTree(o.home.spool) + tightenTree(o.home.connect);
    if (tightened > 0) o.log.info('sync.modes', { tightened });
    const { store, caughtUp } = openForWrite(o.home);
    try {
      const tombstones = new Tombstones(o.home.tombstones, store);
      const projects = o.projects ?? new ProjectResolver();
      const cursors = loadCursors(o.home.cursors);
      const tools: Record<string, ToolReport> = {};
      for (const adapter of o.adapters) {
        const report = (tools[adapter.tool] ??= emptyReport());
        let files: SourceFile[];
        try {
          files = adapter.discover();
        } catch (err) {
          report.errors++;
          o.log.error('sync.discover', err, { tool: adapter.tool });
          continue;
        }
        report.files += files.length;
        for (const src of files) {
          try {
            syncFile(o, adapter, src, cursors, { store, tombstones, projects, report });
          } catch (err) {
            // One unreadable file (locked, gone mid-read) doesn't stop the others.
            report.errors++;
            o.log.error('sync.file', err, { tool: adapter.tool });
          }
        }
      }
      // After the transcripts, so the session a stop line names is in the index by now.
      const spool = ingestSpool({
        home: o.home,
        store,
        masker: o.masker,
        tombstones,
        log: o.log,
        now: (o.now ?? Date.now)(),
      });
      saveCursors(o.home.cursors, cursors);
      store.setMeta(META_LAST_SYNC, String((o.now ?? Date.now)()));
      store.setMeta(META_CLEAN, '1');
      const ms = Math.round(performance.now() - started);
      o.log.info('sync.done', { ms, caughtUp });
      return { tools, spool, caughtUp, ms };
    } finally {
      store.close();
    }
  });
}

export interface RebuildReport {
  events: number;
  duplicates: number;
  bad: number;
  ms: number;
}

/** Deletes the index and builds it again from the journal. */
export function rebuild(home: Home, log: Logger): RebuildReport {
  const started = performance.now();
  ensureHome(home);
  return withLock(home.lock, () => {
    deleteIndex(home.index);
    // A larger page cache for the one big write; the event id index takes random inserts.
    const store = Store.open(home.index, { cacheKiB: REBUILD_CACHE_KIB });
    try {
      store.setMeta(META_CLEAN, '0');
      const r = store.catchUp(home.journal);
      store.setMeta(META_CLEAN, '1');
      const ms = Math.round(performance.now() - started);
      log.info('rebuild.done', { ms, events: r.events, bad: r.bad });
      return { ...r, ms };
    } finally {
      store.close();
    }
  });
}
