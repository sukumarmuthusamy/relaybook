// The journal: journal/<tool>/<session>.jsonl, append-only, masked events only.
//
// The journal is the source of truth; the index is rebuilt from it. An append is one
// write of whole lines. A crash can still leave a torn last line, so readers skip and
// count lines that don't parse, and the next append starts on a fresh line.

import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import type { MaskedEvent, RelayEvent, Tool } from './events.ts';
import { isTool, parseEvent } from './events.ts';
import { appendFileSecure, endsWithNewline, errorCode, retryBusy } from './fsutil.ts';

const SAFE_SESSION = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/**
 * The journal file name for a session. Ids that aren't safe as a file name on every OS
 * (or that could be reserved names on Windows) are replaced by a hash.
 */
export function sessionFileName(session: string): string {
  if (
    SAFE_SESSION.test(session) &&
    !/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(session) &&
    !session.endsWith('.')
  ) {
    return `${session}.jsonl`;
  }
  return `h-${createHash('sha256').update(session).digest('hex').slice(0, 40)}.jsonl`;
}

export function journalFile(journalDir: string, tool: Tool, session: string): string {
  return path.join(journalDir, tool, sessionFileName(session));
}

/**
 * Appends masked events for one session. The caller holds the writer lock. All events
 * must belong to the given tool and session.
 */
export function appendEvents(
  journalDir: string,
  tool: Tool,
  session: string,
  events: readonly MaskedEvent[],
): void {
  if (events.length === 0) return;
  for (const e of events) {
    if (e.tool !== tool || e.session !== session) {
      throw new Error('appendEvents: an event belongs to another tool or session');
    }
  }
  const file = journalFile(journalDir, tool, session);
  const prefix = endsWithNewline(file) ? '' : '\n';
  appendFileSecure(file, prefix + events.map((e) => `${JSON.stringify(e)}\n`).join(''));
}

export interface JournalRead {
  events: RelayEvent[];
  /** Lines that didn't parse or didn't pass the event checks. */
  bad: number;
}

/** Reads one journal file. A missing file reads as empty. */
export function readJournalFile(file: string): JournalRead {
  let text: string;
  try {
    text = retryBusy(() => readFileSync(file, 'utf8'));
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return { events: [], bad: 0 };
    throw err;
  }
  const events: RelayEvent[] = [];
  let bad = 0;
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      bad++;
      continue;
    }
    const event = parseEvent(value);
    if (event === null) bad++;
    else events.push(event);
  }
  return { events, bad };
}

export interface JournalEntry {
  tool: Tool;
  file: string;
}

/** Every journal file, sorted, so a rebuild reads them in the same order every time. */
export function listJournal(journalDir: string): JournalEntry[] {
  const out: JournalEntry[] = [];
  let tools: string[];
  try {
    tools = readdirSync(journalDir);
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return out;
    throw err;
  }
  for (const tool of tools.sort()) {
    if (!isTool(tool)) continue;
    const dir = path.join(journalDir, tool);
    let files: string[];
    try {
      files = readdirSync(dir);
    } catch {
      continue;
    }
    for (const f of files.sort())
      if (f.endsWith('.jsonl')) out.push({ tool, file: path.join(dir, f) });
  }
  return out;
}

/**
 * The sessions whose `session.start` names `parent` as the session that started them.
 * Reads every journal file of the tool, so it's for rare operations such as forgetting
 * a session.
 */
export function childSessions(journalDir: string, tool: Tool, parent: string): string[] {
  const out = new Set<string>();
  for (const entry of listJournal(journalDir)) {
    if (entry.tool !== tool) continue;
    for (const e of readJournalFile(entry.file).events) {
      if (e.kind === 'session.start' && e.parent === parent && e.session !== parent) {
        out.add(e.session);
      }
    }
  }
  return [...out].sort();
}

/** Deletes a session's journal file, for off-record sessions. */
export function deleteSession(journalDir: string, tool: Tool, session: string): void {
  retryBusy(() => {
    rmSync(journalFile(journalDir, tool, session), { force: true });
  });
}
