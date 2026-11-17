// Off-record sessions and tombstones.
//
// A prompt that starts or ends with `[off-record]` or `[no-memory]` means the whole
// session is never kept, and neither is any session it started (a subagent). Their
// journal files are deleted, and tombstones.jsonl gets a hash of each one's tool and
// id, so a later sync never brings them back. The file holds hashes, not ids.

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { RelayEvent, Tool } from './events.ts';
import { isTool } from './events.ts';
import { appendFileSecure, endsWithNewline, errorCode } from './fsutil.ts';
import { childSessions, deleteSession } from './journal.ts';

const MARKERS = ['[off-record]', '[no-memory]'];

/** True when the prompt starts or ends with an off-record marker (any case). */
export function isOffRecord(prompt: string): boolean {
  const t = prompt.trim().toLowerCase();
  return MARKERS.some((m) => t.startsWith(m) || t.endsWith(m));
}

export interface Tombstone {
  tool: Tool;
  /** sessionKey() of the session. */
  key: string;
  at: number;
  reason: 'off-record';
}

/** What a tombstone stores for a session: a hash, so the file holds no session ids. */
export function sessionKey(tool: Tool, session: string): string {
  return createHash('sha256').update(`${tool}\u0000${session}`).digest('hex');
}

const KEY = /^[0-9a-f]{64}$/;

/**
 * What forgetting needs from the index: the sessions a session started, and a way to
 * drop a session's rows. With it, the cascade doesn't scan the journal.
 */
export interface SessionIndex {
  children(tool: Tool, parent: string): string[];
  removeSession(tool: Tool, session: string): void;
}

export class Tombstones {
  private readonly file: string;
  private readonly keys = new Set<string>();
  private readonly index: SessionIndex | null;

  /**
   * With an index, the index must hold the whole journal (the sync catches it up
   * first), because children are looked up there.
   */
  constructor(file: string, index: SessionIndex | null = null) {
    this.file = file;
    this.index = index;
    let text = '';
    try {
      text = readFileSync(file, 'utf8');
    } catch (err) {
      if (errorCode(err) !== 'ENOENT') throw err;
    }
    for (const line of text.split('\n')) {
      if (line.trim() === '') continue;
      try {
        const v: unknown = JSON.parse(line);
        if (typeof v !== 'object' || v === null) continue;
        const { tool, key } = v as Record<string, unknown>;
        if (isTool(tool) && typeof key === 'string' && KEY.test(key)) this.keys.add(key);
      } catch {
        // A torn line: the session is still listed if an earlier line had it.
      }
    }
  }

  has(tool: Tool, session: string): boolean {
    return this.keys.has(sessionKey(tool, session));
  }

  /** True when the session, or the session that started it, was forgotten. */
  covers(tool: Tool, session: string, parent: string | null): boolean {
    return this.has(tool, session) || (parent !== null && this.has(tool, parent));
  }

  get size(): number {
    return this.keys.size;
  }

  /**
   * Records the session, deletes its journal file and index rows, and does the same for
   * every session it started, as far as the index (or else the journal) knows them. The
   * caller holds the writer lock.
   */
  forget(journalDir: string, tool: Tool, session: string, now: number = Date.now()): void {
    const seen = new Set<string>();
    const queue = [session];
    for (let s = queue.shift(); s !== undefined; s = queue.shift()) {
      if (seen.has(s)) continue;
      seen.add(s);
      this.record(tool, s, now);
      const children =
        this.index === null ? childSessions(journalDir, tool, s) : this.index.children(tool, s);
      this.index?.removeSession(tool, s);
      deleteSession(journalDir, tool, s);
      queue.push(...children);
    }
  }

  /**
   * Decides whether a sync may keep a batch of a session's events. The session is
   * forgotten instead when it or its parent was forgotten, or when one of the batch's
   * prompts is off the record. The adapter passes `parent` when it knows it from where
   * the transcript lives; otherwise it's taken from a `session.start` in the batch.
   */
  admit(
    journalDir: string,
    tool: Tool,
    session: string,
    parent: string | null,
    events: readonly RelayEvent[],
    now: number = Date.now(),
  ): boolean {
    if (this.has(tool, session)) {
      // Forgotten already, children included: only a stray file can be left.
      this.index?.removeSession(tool, session);
      deleteSession(journalDir, tool, session);
      return false;
    }
    let from = parent;
    for (const e of events) if (from === null && e.kind === 'session.start') from = e.parent;
    const offRecord = events.some((e) => e.kind === 'prompt' && isOffRecord(e.text));
    if (!offRecord && !this.covers(tool, session, from)) return true;
    this.forget(journalDir, tool, session, now);
    return false;
  }

  private record(tool: Tool, session: string, now: number): void {
    const key = sessionKey(tool, session);
    if (this.keys.has(key)) return;
    const entry: Tombstone = { tool, key, at: now, reason: 'off-record' };
    const prefix = endsWithNewline(this.file) ? '' : '\n';
    appendFileSecure(this.file, `${prefix}${JSON.stringify(entry)}\n`);
    this.keys.add(key);
  }
}
