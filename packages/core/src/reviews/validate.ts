// Strict validators for everything that crosses a boundary: a log line read back from disk,
// a reviewer's submission over MCP, and a file given to `review import`. Unknown fields are
// refused, every string and number has a limit, and nothing is trusted because it was
// written by us once.

import type { Tool } from '../events.ts';
import { isTool } from '../events.ts';
import { isFid, isRid, ridOf } from './ids.ts';
import type {
  DismissRecord,
  FindingEntry,
  FindingsRecord,
  RequestRecord,
  ResolveRecord,
  ReviewRecord,
  Severity,
  Submission,
} from './types.ts';
import { LIMITS, SEVERITIES, SHA } from './types.ts';

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

/** True when `o` has every required key, no key outside required and optional. */
function keys(o: Obj, required: readonly string[], optional: readonly string[] = []): boolean {
  const own = Object.keys(o);
  if (!required.every((k) => own.includes(k))) return false;
  return own.every((k) => required.includes(k) || optional.includes(k));
}

const str = (v: unknown, max: number, min = 0): v is string =>
  typeof v === 'string' && v.length >= min && v.length <= max;
const strOrNull = (v: unknown, max: number): v is string | null => v === null || str(v, max);
const count = (v: unknown, min: number, max: number): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= min && v <= max;
const sha = (v: unknown): v is string => typeof v === 'string' && SHA.test(v);
const isSeverity = (v: unknown): v is Severity =>
  typeof v === 'string' && (SEVERITIES as readonly string[]).includes(v);

function findingEntry(v: unknown, rid: string): FindingEntry | null {
  if (!isObj(v) || !keys(v, ['fid', 'severity', 'file', 'line', 'text'])) return null;
  const { fid, severity, file, line, text } = v;
  if (!isFid(fid) || ridOf(fid) !== rid || !isSeverity(severity)) return null;
  if (!strOrNull(file, LIMITS.file) || (file !== null && file.length === 0)) return null;
  if (line !== null && !count(line, 1, LIMITS.lineMax)) return null;
  if (line !== null && file === null) return null;
  if (!str(text, LIMITS.text, 1)) return null;
  return { fid, severity, file, line: line, text };
}

function request(o: Obj, base: RecordBaseFields): RequestRecord | null {
  if (
    !keys(o, [
      'v',
      'maskVersion',
      'id',
      'rid',
      'at',
      'kind',
      'project',
      'branch',
      'base',
      'head',
      'dirty',
      'from',
      'toTool',
      'briefPath',
      'brief',
    ])
  )
    return null;
  const { project, branch, base: b, head, dirty, from, toTool, briefPath, brief } = o;
  if (!str(project, LIMITS.short, 1) || !strOrNull(branch, LIMITS.short)) return null;
  if (!isObj(b) || !keys(b, ['ref', 'sha']) || !str(b['ref'], LIMITS.short, 1) || !sha(b['sha']))
    return null;
  if (!sha(head) || typeof dirty !== 'boolean') return null;
  let fromValue: RequestRecord['from'] = null;
  if (from !== null) {
    if (!isObj(from) || !keys(from, ['tool', 'session'])) return null;
    const { tool, session } = from;
    if (!isTool(tool) || !str(session, 200, 1)) return null;
    fromValue = { tool, session };
  }
  if (toTool !== null && !isTool(toTool)) return null;
  if (!str(briefPath, LIMITS.short, 1) || !str(brief, LIMITS.brief)) return null;
  return {
    ...base,
    kind: 'review.request',
    project,
    branch,
    base: { ref: b['ref'], sha: b['sha'] },
    head,
    dirty,
    from: fromValue,
    toTool,
    briefPath,
    brief,
  };
}

function findings(o: Obj, base: RecordBaseFields): FindingsRecord | null {
  if (
    !keys(
      o,
      ['v', 'maskVersion', 'id', 'rid', 'at', 'kind', 'reviewer', 'client', 'findings'],
      ['head'],
    )
  )
    return null;
  const { reviewer, client, head, findings: list } = o;
  if (!isTool(reviewer) || !str(client, LIMITS.client)) return null;
  if (head !== undefined && !sha(head)) return null;
  if (!Array.isArray(list) || list.length < 1 || list.length > LIMITS.findingsPerCall) return null;
  const entries: FindingEntry[] = [];
  for (const item of list) {
    const e = findingEntry(item, base.rid);
    if (e === null) return null;
    entries.push(e);
  }
  const rec: FindingsRecord = {
    ...base,
    kind: 'review.findings',
    reviewer,
    client,
    findings: entries,
  };
  if (head !== undefined) rec.head = head;
  return rec;
}

function resolve(o: Obj, base: RecordBaseFields): ResolveRecord | null {
  if (!keys(o, ['v', 'maskVersion', 'id', 'rid', 'at', 'kind', 'fid', 'commit'])) return null;
  const { fid, commit } = o;
  if (!isFid(fid) || ridOf(fid) !== base.rid) return null;
  if (commit !== null && !sha(commit)) return null;
  return { ...base, kind: 'finding.resolve', fid, commit };
}

function dismiss(o: Obj, base: RecordBaseFields): DismissRecord | null {
  if (!keys(o, ['v', 'maskVersion', 'id', 'rid', 'at', 'kind', 'fid', 'reason'])) return null;
  const { fid, reason } = o;
  if (!isFid(fid) || ridOf(fid) !== base.rid) return null;
  if (!str(reason, LIMITS.reason, 1)) return null;
  return { ...base, kind: 'finding.dismiss', fid, reason };
}

interface RecordBaseFields {
  v: 1;
  maskVersion: number;
  id: string;
  rid: string;
  at: number;
}

/** The record a parsed log line holds, or null when it isn't a valid one. Never throws. */
export function parseReviewRecord(value: unknown): ReviewRecord | null {
  if (!isObj(value)) return null;
  const { v, maskVersion, id, rid, at, kind } = value;
  if (v !== 1 || !count(maskVersion, 0, 1_000_000)) return null;
  if (typeof id !== 'string' || !/^[0-9a-f]{8,64}$/.test(id)) return null;
  if (!isRid(rid) || !count(at, 1, Number.MAX_SAFE_INTEGER)) return null;
  const base: RecordBaseFields = { v: 1, maskVersion, id, rid, at };
  switch (kind) {
    case 'review.request':
      return request(value, base);
    case 'review.findings':
      return findings(value, base);
    case 'finding.resolve':
      return resolve(value, base);
    case 'finding.dismiss':
      return dismiss(value, base);
    default:
      return null;
  }
}

export type SubmissionResult = { ok: true; value: Submission } | { ok: false; error: string };

export interface SubmissionOptions {
  /**
   * The review the caller already settled on (the id given to `review import`). The input
   * may leave `review_id` out; if it names one, it must be this one.
   */
  reviewId?: string;
  /** Used when the input has no `reviewer`. */
  defaultReviewer?: Tool;
}

const fail = (error: string): SubmissionResult => ({ ok: false, error });

/**
 * A reviewer's submission, checked field by field. The error names the field, never quotes
 * its value. `file` and `line` may be left out or null; `line` needs `file`.
 */
export function parseSubmission(value: unknown, o: SubmissionOptions = {}): SubmissionResult {
  if (!isObj(value)) return fail('The submission must be a JSON object.');
  const { review_id, reviewer, head, findings: list } = value;
  if (!keys(value, ['findings'], ['review_id', 'reviewer', 'head']))
    return fail(
      'The submission has a field that is not allowed. The fields are review_id, reviewer, head and findings.',
    );
  let rid: string;
  if (review_id === undefined) {
    if (o.reviewId === undefined) return fail('review_id is required.');
    rid = o.reviewId;
  } else {
    if (!isRid(review_id)) return fail('review_id is not a review id such as r4K7Q2XM.');
    if (o.reviewId !== undefined && review_id !== o.reviewId)
      return fail(`review_id does not match the review ${o.reviewId}.`);
    rid = review_id;
  }
  let who: Tool;
  if (reviewer === undefined) {
    if (o.defaultReviewer === undefined) return fail('reviewer is required.');
    who = o.defaultReviewer;
  } else if (isTool(reviewer)) {
    who = reviewer;
  } else {
    return fail('reviewer must be a tool name such as codex, or manual.');
  }
  if (head !== undefined && !sha(head))
    return fail('head must be a git commit id of 7 to 64 hex characters.');
  if (!Array.isArray(list) || list.length < 1)
    return fail('findings must be a list with at least one finding.');
  if (list.length > LIMITS.findingsPerCall)
    return fail(
      `findings has more than ${String(LIMITS.findingsPerCall)} findings; send them in several calls.`,
    );
  const out: Submission['findings'] = [];
  for (const [i, item] of list.entries()) {
    const at = `findings[${String(i)}]`;
    if (!isObj(item)) return fail(`${at} must be an object.`);
    if (!keys(item, ['severity', 'text'], ['file', 'line']))
      return fail(
        `${at} has a field that is not allowed. The fields are severity, file, line and text.`,
      );
    const { severity, file, line, text } = item;
    if (!isSeverity(severity)) return fail(`${at}.severity must be high, medium or low.`);
    if (!str(text, LIMITS.text, 1) || text.trim() === '')
      return fail(`${at}.text must be 1 to ${String(LIMITS.text)} characters.`);
    if (file !== undefined && file !== null && !str(file, LIMITS.file, 1))
      return fail(`${at}.file must be 1 to ${String(LIMITS.file)} characters.`);
    if (line !== undefined && line !== null && !count(line, 1, LIMITS.lineMax))
      return fail(`${at}.line must be a whole number from 1 to ${String(LIMITS.lineMax)}.`);
    const f = file ?? null;
    const l = line ?? null;
    if (l !== null && f === null) return fail(`${at}.line needs ${at}.file.`);
    out.push({ severity, file: f, line: l, text });
  }
  const sub: Submission = { review_id: rid, reviewer: who, findings: out };
  if (head !== undefined) sub.head = head;
  return { ok: true, value: sub };
}
