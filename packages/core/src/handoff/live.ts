// The live read: what a session's transcript holds past the point the last sync read,
// looked at without the lock and without writing anything. A session still running, or
// one that stopped a moment ago, has records the index doesn't have yet; a packet built
// only from the index would miss its newest prompt, edits and test run.

import { statSync } from 'node:fs';
import type { Adapter } from '../adapter.ts';
import type { CursorMap } from '../cursors.ts';
import { cursorKey, mayHaveChanged, readRecentLines } from '../cursors.ts';
import type { MaskedEvent } from '../events.ts';
import type { Masker } from '../mask/masker.ts';
import { isOffRecord } from '../offrecord.ts';
import type { Store } from '../store/store.ts';

/** The most bytes the live read takes from one file. More than this, and the newest are read. */
export const LIVE_READ_CAP = 4 * 1024 * 1024;

export interface LiveRead {
  /** Masked events the index doesn't have, in file order. */
  events: MaskedEvent[];
  /** True when there were more new bytes than the cap, so only the newest were read. */
  partial: boolean;
  /** True when a new prompt puts the session off the record: it must not be shown at all. */
  offRecord: boolean;
}

export interface LiveReadOptions {
  adapter: Adapter;
  session: string;
  cursors: CursorMap;
  store: Store;
  masker: Masker;
  /** The project id for a working folder, as the sync would store it (unmasked). */
  project: (cwd: string) => string | null;
  /** The session's project as the index has it, for a parser that needs it. */
  known: string | null;
  now: number;
  cap?: number;
}

/**
 * Reads what's new in one session's transcript. Null when there's nothing new, the file
 * can't be found or read, or it's compressed (Codex compresses only old sessions).
 * Never throws.
 */
export function liveRead(o: LiveReadOptions): LiveRead | null {
  try {
    const file = o.adapter.sessionFile?.(o.session) ?? null;
    if (file === null || file.encoding === 'zstd') return null;
    const cursor = o.cursors[cursorKey(file.path)];
    const st = statSync(file.path);
    if (cursor !== undefined && !mayHaveChanged(cursor, st.size, st.mtimeMs)) return null;
    const read = readRecentLines(file.path, cursor, o.cap ?? LIVE_READ_CAP);
    const first = read.lines[0];
    if (first === undefined) return null;
    const parsed = o.adapter.parse(read.lines, {
      tool: o.adapter.tool,
      session: o.session,
      parent: file.parent,
      startOffset: first.offset,
      project: o.project,
      mtimeMs: st.mtimeMs,
      now: o.now,
      ...(first.offset > 0 ? { known: { project: o.known } } : {}),
    });
    const fresh = parsed.events.filter(
      (e) => e.tool === o.adapter.tool && e.session === o.session && !o.store.hasEvent(e.id),
    );
    if (fresh.some((e) => e.kind === 'prompt' && isOffRecord(e.text)))
      return { events: [], partial: read.partial, offRecord: true };
    if (fresh.length === 0) return null;
    return {
      events: fresh.map((e) => o.masker.maskEvent(e)),
      partial: read.partial,
      offRecord: false,
    };
  } catch {
    return null;
  }
}
