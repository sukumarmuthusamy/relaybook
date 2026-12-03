// The spool: where a hook leaves what it learned, until a sync takes it.
//
// A hook never writes the journal or the index. When a session stops or ends it appends
// one line to `spool/<tool>.jsonl` and exits. The next sync, which holds the lock, moves
// those lines into the journal as `stop` events. The line holds ids, a time and a reason
// from a short list, and a label for where the reason came from: no free text, so there
// is nothing in it to mask. The sync masks the event anyway.
//
// The sync takes a spool file by renaming it, so a hook that appends in the meantime
// starts a new file and no line is lost. A line for a session the index doesn't have
// yet waits for the next sync, up to a week.

import {
  appendFileSync,
  closeSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  renameSync,
  rmSync,
} from 'node:fs';
import path from 'node:path';
import type { RelayEvent, StopReason, Tool } from './events.ts';
import { isTool, keyedEventId, STOP_REASONS, STOP_SOURCE, TOOLS } from './events.ts';
import { errorCode, FILE_MODE, retryBusy } from './fsutil.ts';
import type { Home } from './home.ts';
import { appendEvents } from './journal.ts';
import type { Logger } from './log.ts';
import type { Masker } from './mask/masker.ts';
import type { Tombstones } from './offrecord.ts';
import type { Store } from './store/store.ts';

export const SPOOL_VERSION = 1;
/** A spool file larger than this is not ours: the hook writes lines of 1 KiB at most. */
export const SPOOL_MAX_BYTES = 16 * 1_048_576;
/** Damaged spool files kept for a look, per tool. */
export const SPOOL_QUARANTINE_KEEP = 3;
/** A longer line is not one of ours; the hook never writes one. */
export const SPOOL_MAX_LINE = 1_024;
/** A line for a session that never shows up in the index is dropped after this long. */
export const SPOOL_MAX_AGE_MS = 7 * 86_400_000;
/** A session id the spool accepts: opaque, short, no separators or spaces. */
export const SPOOL_SESSION = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** What a spool line's detail may be: a short code, never text. */
export const SPOOL_DETAIL = /^[a-z][a-z0-9_.-]{0,39}$/;

export interface SpoolLine {
  v: 1;
  tool: Tool;
  session: string;
  /** ms UTC, when the hook ran. */
  at: number;
  kind: 'stop';
  reason: StopReason;
  detail: string | null;
  source: string;
}

export function spoolFile(home: Home, tool: Tool): string {
  return path.join(home.spool, `${tool}.jsonl`);
}

/** One line of text, without the line break. */
export function formatSpoolLine(l: SpoolLine): string {
  return JSON.stringify(l);
}

/** The line as a value, or null when it isn't a valid spool line. Never throws. */
export function parseSpoolLine(text: string): SpoolLine | null {
  if (text.length === 0 || text.length > SPOOL_MAX_LINE) return null;
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const { tool, session, at, kind, reason, detail, source } = o;
  if (o['v'] !== SPOOL_VERSION || kind !== 'stop') return null;
  if (!isTool(tool)) return null;
  if (typeof session !== 'string' || !SPOOL_SESSION.test(session)) return null;
  if (typeof at !== 'number' || !Number.isSafeInteger(at) || at <= 0) return null;
  if (typeof reason !== 'string' || !(STOP_REASONS as readonly string[]).includes(reason))
    return null;
  if (detail !== null && (typeof detail !== 'string' || !SPOOL_DETAIL.test(detail))) return null;
  if (typeof source !== 'string' || !STOP_SOURCE.test(source)) return null;
  return {
    v: 1,
    tool,
    session,
    at,
    kind: 'stop',
    reason: reason as StopReason,
    detail,
    source,
  };
}

export interface SpoolReport {
  /** Valid lines read from the spool. */
  read: number;
  /** Stop events added to the journal. */
  added: number;
  /** Lines for sessions the index doesn't have yet, left for the next sync. */
  kept: number;
  /** Lines that were not valid, were too old, or were for a session that is forgotten. */
  dropped: number;
}

export interface IngestOptions {
  home: Home;
  store: Store;
  masker: Masker;
  tombstones: Tombstones;
  log: Logger;
  now: number;
}

const WORK = '.work';

type SpoolRead =
  { kind: 'missing' } | { kind: 'text'; text: string } | { kind: 'bad'; why: string };

/**
 * Reads a spool file, never more than SPOOL_MAX_BYTES, and only a plain file: a link, a
 * folder or anything else in its place is "bad", as is a file that can't be read. A file
 * another program holds for a moment (Windows) is not bad; that error is thrown, and the
 * next sync tries again.
 */
function readSpoolFile(file: string): SpoolRead {
  try {
    return retryBusy(() => {
      const st = lstatSync(file);
      if (!st.isFile()) return { kind: 'bad', why: 'not a plain file' } as const;
      if (st.size > SPOOL_MAX_BYTES) return { kind: 'bad', why: 'too large' } as const;
      const fd = openSync(file, 'r');
      try {
        const chunks: Buffer[] = [];
        const buf = Buffer.allocUnsafe(65_536);
        let total = 0;
        for (;;) {
          const n = readSync(fd, buf, 0, buf.length, null);
          if (n === 0) break;
          total += n;
          // It grew while it was being read.
          if (total > SPOOL_MAX_BYTES) return { kind: 'bad', why: 'too large' } as const;
          chunks.push(Buffer.from(buf.subarray(0, n)));
        }
        return { kind: 'text', text: Buffer.concat(chunks).toString('utf8') } as const;
      } finally {
        closeSync(fd);
      }
    });
  } catch (err) {
    const code = errorCode(err);
    if (code === 'ENOENT') return { kind: 'missing' };
    if (process.platform === 'win32' && (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES'))
      throw err;
    return { kind: 'bad', why: code ?? 'unreadable' };
  }
}

/**
 * Sets a damaged spool file aside, so one bad file can't stop the lines behind it from
 * being taken. It's renamed (a link is moved, never followed), a few are kept, and the
 * rest are removed.
 */
function quarantine(o: IngestOptions, tool: Tool, file: string, why: string): void {
  const aside = `${file}.bad-${String(o.now)}`;
  try {
    rmSync(aside, { recursive: true, force: true });
    retryBusy(() => {
      renameSync(file, aside);
    });
  } catch {
    // It can't be moved: remove it, which for a link removes the link and not its target.
    rmSync(file, { recursive: true, force: true });
  }
  o.log.warn('spool.quarantine', { tool, why });
  try {
    const base = path.basename(spoolFile(o.home, tool));
    const old = readdirSync(o.home.spool)
      .filter((n) => n.startsWith(base) && n.includes('.bad-'))
      .map((n) => ({ n, t: Number(n.slice(n.lastIndexOf('.bad-') + 5)) }))
      .sort((a, b) => b.t - a.t);
    for (const x of old.slice(SPOOL_QUARANTINE_KEEP))
      rmSync(path.join(o.home.spool, x.n), { recursive: true, force: true });
  } catch {
    // Tidying is best effort.
  }
}

/**
 * Takes the lines a tool's hooks left and, for each one whose session the index has,
 * adds a `stop` event to the journal and the index. Run under the sync lock, after the
 * transcripts were read, so a session that has any record is known by now.
 */
function ingestTool(o: IngestOptions, tool: Tool, report: SpoolReport): void {
  const file = spoolFile(o.home, tool);
  const work = `${file}${WORK}`;
  // A file taken by a sync that stopped halfway is read first; its events have stable ids,
  // and the lines hooks added since wait in the live file for the next sync.
  let got = readSpoolFile(work);
  if (got.kind === 'bad') {
    quarantine(o, tool, work, got.why);
    got = { kind: 'missing' };
  }
  if (got.kind === 'missing') {
    try {
      retryBusy(() => {
        renameSync(file, work);
      });
    } catch (err) {
      if (errorCode(err) !== 'ENOENT') throw err;
      return;
    }
    got = readSpoolFile(work);
    if (got.kind === 'bad') quarantine(o, tool, work, got.why);
    if (got.kind !== 'text') return;
  }
  const text = got.text;
  const keep: string[] = [];
  const events: RelayEvent[] = [];
  for (const raw of text.split('\n')) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (line === '') continue;
    const l = parseSpoolLine(line);
    if (l?.tool !== tool) {
      report.dropped++;
      continue;
    }
    report.read++;
    if (o.tombstones.has(tool, l.session)) {
      report.dropped++;
      continue;
    }
    const project = o.store.sessionProject(tool, l.session);
    if (project === undefined) {
      if (o.now - l.at > SPOOL_MAX_AGE_MS) report.dropped++;
      else {
        keep.push(line);
        report.kept++;
      }
      continue;
    }
    events.push({
      v: 1,
      id: keyedEventId(
        tool,
        l.session,
        `spool\u0000${String(l.at)}\u0000${l.reason}\u0000${l.source}`,
      ),
      session: l.session,
      tool,
      project,
      at: l.at,
      maskVersion: 0,
      kind: 'stop',
      reason: l.reason,
      detail: l.detail,
      resetsAt: null,
      source: l.source,
    });
  }
  // The retained lines go back first, so a crash after this point loses nothing.
  // A new spool file is the hooks' file again: 0600, as they make it.
  if (keep.length > 0) appendFileSync(file, `${keep.join('\n')}\n`, { mode: FILE_MODE });
  const bySession = new Map<string, RelayEvent[]>();
  for (const e of events) {
    let list = bySession.get(e.session);
    if (list === undefined) bySession.set(e.session, (list = []));
    list.push(e);
  }
  for (const [session, list] of bySession) {
    // The same line spooled twice has one id: it counts once.
    const seen = new Set<string>();
    const fresh = list.filter((e) => {
      if (seen.has(e.id) || o.store.hasEvent(e.id)) return false;
      seen.add(e.id);
      return true;
    });
    if (fresh.length === 0) continue;
    const masked = fresh.map((e) => o.masker.maskEvent(e));
    appendEvents(o.home.journal, tool, session, masked);
    o.store.indexSessionJournal(o.home.journal, tool, session);
    report.added += masked.length;
  }
  rmSync(work, { force: true });
}

/**
 * Moves every tool's spool lines into the journal. A failure in one tool's spool is
 * logged and doesn't stop the others, or the sync.
 */
export function ingestSpool(o: IngestOptions): SpoolReport {
  const report: SpoolReport = { read: 0, added: 0, kept: 0, dropped: 0 };
  for (const tool of TOOLS) {
    try {
      ingestTool(o, tool, report);
    } catch (err) {
      o.log.error('spool.ingest', err, { tool });
    }
  }
  if (report.read + report.dropped > 0) o.log.info('spool.done', { ...report });
  return report;
}
