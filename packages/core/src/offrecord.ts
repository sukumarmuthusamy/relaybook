// Off-record sessions and tombstones.
//
// A prompt that starts or ends with `[off-record]` or `[no-memory]` means the whole
// session is never kept. Its journal file is deleted, and its id goes into
// tombstones.jsonl, so a later sync never brings it back.

import { readFileSync } from 'node:fs';
import type { Tool } from './events.ts';
import { isTool } from './events.ts';
import { appendFileSecure, endsWithNewline, errorCode } from './fsutil.ts';
import { deleteSession } from './journal.ts';

const MARKERS = ['[off-record]', '[no-memory]'];

/** True when the prompt starts or ends with an off-record marker (any case). */
export function isOffRecord(prompt: string): boolean {
  const t = prompt.trim().toLowerCase();
  return MARKERS.some((m) => t.startsWith(m) || t.endsWith(m));
}

export interface Tombstone {
  tool: Tool;
  session: string;
  at: number;
  reason: 'off-record';
}

const key = (tool: Tool, session: string): string => `${tool}\u0000${session}`;

export class Tombstones {
  private readonly file: string;
  private readonly keys = new Set<string>();

  constructor(file: string) {
    this.file = file;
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
        const { tool, session } = v as Record<string, unknown>;
        if (isTool(tool) && typeof session === 'string') this.keys.add(key(tool, session));
      } catch {
        // A torn line: the session is still listed if an earlier line had it.
      }
    }
  }

  has(tool: Tool, session: string): boolean {
    return this.keys.has(key(tool, session));
  }

  get size(): number {
    return this.keys.size;
  }

  /** Records the session and deletes its journal file. The caller holds the writer lock. */
  forget(journalDir: string, tool: Tool, session: string, now: number = Date.now()): void {
    if (!this.has(tool, session)) {
      const entry: Tombstone = { tool, session, at: now, reason: 'off-record' };
      const prefix = endsWithNewline(this.file) ? '' : '\n';
      appendFileSecure(this.file, `${prefix}${JSON.stringify(entry)}\n`);
      this.keys.add(key(tool, session));
    }
    deleteSession(journalDir, tool, session);
  }
}
