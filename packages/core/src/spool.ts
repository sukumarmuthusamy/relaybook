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

import { appendFileSync, readFileSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import type { RelayEvent, StopReason, Tool } from './events.ts';
import { isTool, keyedEventId, STOP_REASONS, STOP_SOURCE, TOOLS } from './events.ts';
import { errorCode, retryBusy } from './fsutil.ts';
import type { Home } from './home.ts';
import { appendEvents } from './journal.ts';
import type { Logger } from './log.ts';
import type { Masker } from './mask/masker.ts';
import type { Tombstones } from './offrecord.ts';
import type { Store } from './store/store.ts';

export const SPOOL_VERSION = 1;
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

function readIfThere(file: string): string | null {
  try {
    return retryBusy(() => readFileSync(file, 'utf8'));
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return null;
    throw err;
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
  let text = readIfThere(work);
  if (text === null) {
    try {
      retryBusy(() => {
        renameSync(file, work);
      });
    } catch (err) {
      if (errorCode(err) !== 'ENOENT') throw err;
      return;
    }
    text = readIfThere(work);
    if (text === null) return;
  }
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
  if (keep.length > 0) appendFileSync(file, `${keep.join('\n')}\n`);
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
