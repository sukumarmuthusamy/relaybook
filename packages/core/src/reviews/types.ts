// The review log's records and limits.
//
// A review is a request from a builder session, answered by findings from a reviewer. The
// log is append-only: every change is a new record, and the current state is a fold over
// the records in file order (see log.ts). Records are masked before they're written.

import type { Tool } from '../events.ts';

export const REVIEW_VERSION = 1;

export const SEVERITIES = ['high', 'medium', 'low'] as const;
export type Severity = (typeof SEVERITIES)[number];

/** Limits that hold on every write and on every read. */
export const LIMITS = {
  /** Findings in one submit call. */
  findingsPerCall: 50,
  /** Findings in one review; a call that would go over is refused whole. */
  findingsPerReview: 500,
  text: 2_000,
  file: 1_000,
  reason: 500,
  client: 64,
  /** The masked brief text kept in the request record. */
  brief: 32 * 1_024,
  /** Branch, ref and path fields. */
  short: 1_000,
  lineMax: 10_000_000,
  /** The most a reader takes from one log file. */
  logBytes: 8 * 1_048_576,
  /** The most a `review import` reads. */
  importBytes: 1_048_576,
} as const;

/** Crockford base32: no I, L, O or U. */
export const RID = /^r[0-9A-HJKMNP-TV-Z]{8}$/;
/** A review id, then the first 10 or more hex characters of a content hash. */
export const FID = /^r[0-9A-HJKMNP-TV-Z]{8}-[0-9a-f]{10,64}$/;
/** A git object name, short or full (SHA-1 or SHA-256). */
export const SHA = /^[0-9a-f]{7,64}$/;

export interface RecordBase {
  v: 1;
  maskVersion: number;
  /** Unique per record. */
  id: string;
  rid: string;
  /** ms UTC. */
  at: number;
}

export interface RequestRecord extends RecordBase {
  kind: 'review.request';
  /** The project id as the index stores it (masked). */
  project: string;
  /** Null on a detached HEAD. */
  branch: string | null;
  base: { ref: string; sha: string };
  head: string;
  dirty: boolean;
  from: { tool: Tool; session: string } | null;
  toTool: Tool | null;
  briefPath: string;
  brief: string;
}

export interface FindingEntry {
  fid: string;
  severity: Severity;
  file: string | null;
  line: number | null;
  text: string;
}

export interface FindingsRecord extends RecordBase {
  kind: 'review.findings';
  /** Self-reported by the reviewer; untrusted. */
  reviewer: Tool;
  /** The MCP client's own name, or `cli-import`; untrusted. */
  client: string;
  head?: string;
  findings: FindingEntry[];
}

export interface ResolveRecord extends RecordBase {
  kind: 'finding.resolve';
  fid: string;
  commit: string | null;
}

export interface DismissRecord extends RecordBase {
  kind: 'finding.dismiss';
  fid: string;
  reason: string;
}

export type ReviewRecord = RequestRecord | FindingsRecord | ResolveRecord | DismissRecord;

/** What a reviewer sends: the same shape for the MCP tool and `review import`. */
export interface Submission {
  review_id: string;
  reviewer: Tool;
  head?: string;
  findings: {
    severity: Severity;
    file: string | null;
    line: number | null;
    text: string;
  }[];
}

export type FindingStatus = 'open' | 'resolved' | 'dismissed';

export interface FindingState {
  fid: string;
  rid: string;
  reviewer: Tool;
  client: string;
  /** The reviewer's own head, when it gave one. */
  head: string | null;
  /** When the finding was filed. */
  at: number;
  severity: Severity;
  file: string | null;
  line: number | null;
  text: string;
  status: FindingStatus;
  /** For a resolved finding: the commit, when one was named. */
  commit: string | null;
  /** For a dismissed finding. */
  reason: string | null;
  /** When it was last resolved or dismissed. */
  statedAt: number | null;
}

export interface ReviewState {
  rid: string;
  request: RequestRecord;
  findings: FindingState[];
}

export type ReviewErrorCode =
  'busy' | 'unknown_review' | 'unknown_finding' | 'limit' | 'invalid' | 'log' | 'foreign';

export class ReviewError extends Error {
  readonly code: ReviewErrorCode;
  readonly fix: string;
  constructor(code: ReviewErrorCode, message: string, fix: string) {
    super(message);
    this.name = 'ReviewError';
    this.code = code;
    this.fix = fix;
  }
}
