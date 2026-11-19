// The handoff packet: where a session in this project left off, for the next session
// (in the same tool or another one) to pick up from.
//
// Everything in it is masked. Nothing is guessed: a field the records don't hold is
// null, a stop reason without a verified source is `unknown`, and git that isn't there
// or fails is "not available".

import type { StopReason, Tool } from '../events.ts';
import type { CommitLine, Uncommitted } from './git.ts';

export const PACKET_VERSION = 1;

/**
 * `stopped`: the newest record is a stop record. `may-be-active`: activity in the last
 * few minutes and no stop record after it. `idle`: neither.
 */
export type HandoffState = 'stopped' | 'may-be-active' | 'idle';

export interface HandoffCandidate {
  tool: Tool;
  session: string;
  /** The newer of the index's last record and what the live read found, ms UTC. */
  lastAt: number;
  state: HandoffState;
  /** The session's first prompt, trimmed to one line. */
  firstAsk: string | null;
}

export interface StopInfo {
  reason: StopReason;
  detail: string | null;
  resetsAt: number | null;
  /** Where the reason came from, such as `hook:SessionEnd`. Null when nothing said. */
  source: string | null;
  at: number;
  /**
   * Set only when this is a SessionEnd with reason `other` and the stop before it, after the
   * newest prompt, was a normal end of a turn (Stop `done`). It never names a cause: a
   * SessionEnd `other` says nothing about why the session ended.
   */
  afterNormalTurn?: true;
}

export interface FileTouched {
  path: string;
  edits: number;
  lastOp: 'create' | 'edit' | 'delete';
  lastAt: number;
}

export interface LastTest {
  cmd: string;
  /** Null when the tool didn't record an exit code. */
  exit: number | null;
  at: number;
}

export interface HandoffPacket {
  v: 1;
  from: {
    tool: Tool;
    session: string;
    project: string | null;
    cwd: string | null;
    branch: string | null;
  };
  firstAt: number;
  lastAt: number;
  state: HandoffState;
  chosen: {
    by: 'explicit' | 'newest';
    /** The last activity of the next candidate, when there is one. */
    nextAt: number | null;
    /** Sessions left out of the choice because they may still be active (see skipActive). */
    skippedActive: number;
  };
  /** The newest stop record, or null when there isn't one. */
  stop: StopInfo | null;
  firstAsk: string | null;
  latestAsk: string | null;
  /** Files edited, most recently edited first. */
  files: FileTouched[];
  /** Commits made while the session ran, newest first. Null: git not available. */
  commits: CommitLine[] | null;
  lastTest: LastTest | null;
  /** Uncommitted files in the session's folder now. Null: git not available. */
  uncommitted: Uncommitted[] | null;
  coverage: {
    /** True when lines a sync hasn't read yet were looked at. */
    liveRead: boolean;
    /** True when there were more unread bytes than the live read takes. */
    partial: boolean;
  };
}

export type HandoffResult =
  | { status: 'chosen'; packet: HandoffPacket; candidates: HandoffCandidate[] }
  | { status: 'ambiguous'; candidates: HandoffCandidate[] }
  | { status: 'none'; candidates: [] };
