// Writing to the review log.
//
// Every write (a request, a submission, a resolve, a dismiss) goes through
// `appendReviewRecords`. It takes the review lock, reads the log, lets a plan check and
// dedupe against what is there, appends whole lines in one write, and lets go.
//
// What it never does: take the data folder's writer lock, open the index for writing, or
// wait for a sync, a rebuild or a hook. A reviewer filing findings never queues behind
// them, and a sync never waits for a reviewer. The lock is bounded: after two seconds the
// caller gets a "busy" error, which is safe to retry because a repeated submission is
// recognised (see `planSubmit`).

import { lstatSync, statSync } from 'node:fs';
import { appendFileSecure, endsWithNewline } from '../fsutil.ts';
import type { Home } from '../home.ts';
import type { AsyncLockOptions, Lock } from '../lock.ts';
import { acquireLockAsync, LockBusyError, LockUnsafeError } from '../lock.ts';
import type { Masker } from '../mask/masker.ts';
import { chooseFid, findingDigest, newRecordId } from './ids.ts';
import type { ReviewLog } from './log.ts';
import { readReviewLog, reviewLogFile } from './log.ts';
import { cleanText } from './sanitize.ts';
import type {
  FindingEntry,
  FindingsRecord,
  RecordBase,
  ReviewRecord,
  Submission,
} from './types.ts';
import { LIMITS, ReviewError } from './types.ts';

export interface ReviewEnv {
  home: Home;
  masker: Masker;
  /** The project id as the index stores it (masked). */
  project: string;
  now?: () => number;
  /** Replaced in tests. */
  lock?: Pick<AsyncLockOptions, 'waitMs' | 'pollMs' | 'startTimeOf'>;
}

export interface Plan<T> {
  /** Lines to append; none means nothing is written. */
  records: ReviewRecord[];
  result: T;
  /** Called when the append fails, to take back what the plan did on disk. */
  undo?: () => void;
}

const busy = (): ReviewError =>
  new ReviewError(
    'busy',
    'Another Relaybook process is writing to the review log.',
    'Call again in a moment; repeating a submission is safe.',
  );

function sizeOf(file: string): number {
  try {
    return statSync(file).size;
  } catch {
    return 0;
  }
}

/** The reviews folder must be a real folder, not a link someone put in its place. */
function checkFolder(home: Home): void {
  try {
    const st = lstatSync(home.reviews);
    if (!st.isDirectory())
      throw new ReviewError(
        'log',
        'The reviews folder is not a plain folder.',
        `Move ${home.reviews} aside; Relaybook creates a new one.`,
      );
  } catch (err) {
    if (err instanceof ReviewError) throw err;
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT')
      throw new ReviewError(
        'log',
        'The reviews folder could not be read.',
        'Run `relaybook doctor`.',
      );
  }
}

export function recordBase(env: ReviewEnv, rid: string): RecordBase {
  return {
    v: 1,
    maskVersion: env.masker.version,
    id: newRecordId(),
    rid,
    at: (env.now ?? Date.now)(),
  };
}

/**
 * The one writer of the review log. `plan` runs under the lock with the log as it stands,
 * and may throw a ReviewError to refuse. A plan with records appends them as whole lines
 * (a torn last line left by a crash is closed off first). Returns the plan's result.
 */
export async function appendReviewRecords<T>(
  env: ReviewEnv,
  plan: (log: ReviewLog) => Plan<T>,
): Promise<T> {
  checkFolder(env.home);
  const file = reviewLogFile(env.home, env.project);
  let lock: Lock;
  try {
    lock = await acquireLockAsync(env.home.reviewLock, env.lock ?? {});
  } catch (err) {
    if (err instanceof LockBusyError) throw busy();
    if (err instanceof LockUnsafeError)
      throw new ReviewError(
        'log',
        err.message,
        `Remove ${err.file} (a link or folder is in its place), then run relaybook doctor.`,
      );
    throw err;
  }
  try {
    const log = readReviewLog(file, env.project);
    const p = plan(log);
    if (p.records.length > 0) {
      try {
        const prefix = endsWithNewline(file) ? '' : '\n';
        const payload = prefix + p.records.map((r) => `${JSON.stringify(r)}\n`).join('');
        // The log is read whole, up to a limit. A write that would take it past the limit
        // would make every later read fail, so it is refused with the log as it was.
        if (sizeOf(file) + Buffer.byteLength(payload, 'utf8') > LIMITS.logBytes)
          throw new ReviewError(
            'limit',
            'The review log for this project has reached its size limit, so nothing was written.',
            `Move ${file} aside to start a new log; the old one stays readable by hand.`,
          );
        appendFileSecure(file, payload);
      } catch (err) {
        p.undo?.();
        if (err instanceof ReviewError) throw err;
        throw new ReviewError(
          'log',
          'The review log could not be written.',
          'Run `relaybook doctor`, and check that nothing else holds the file open.',
        );
      }
    }
    return p.result;
  } finally {
    lock.release();
  }
}

export type FindingOutcome = 'new' | 'existing';

export interface SubmitResult {
  rid: string;
  /** False when every finding was already on record and nothing was written. */
  wrote: boolean;
  findings: { fid: string; status: FindingOutcome }[];
  warnings: string[];
}

const sameCommit = (a: string, b: string): boolean => a.startsWith(b) || b.startsWith(a);

/**
 * Files a reviewer's findings. A finding already in the review (same reviewer, severity,
 * file, line and text, after masking), or repeated in this call, is `existing` and isn't
 * written again, so a call can be repeated without adding anything.
 */
export function planSubmit(
  env: ReviewEnv,
  log: ReviewLog,
  sub: Submission,
  client: string,
): Plan<SubmitResult> {
  const review = log.byRid.get(sub.review_id);
  if (review === undefined)
    throw new ReviewError(
      'foreign',
      `Review ${sub.review_id} is not in this project; run the reviewer in that repository.`,
      'Open the reviewer in the repository the review was requested from, or check the id with `relaybook review list`.',
    );
  const cleanClient = cleanText(env.masker, client, { max: LIMITS.client, line: true });
  const rid = review.rid;
  // What is on record, by content, and every id taken in this review.
  const byDigest = new Map<string, string>();
  const taken = new Set<string>();
  for (const f of review.findings) {
    taken.add(f.fid);
    byDigest.set(findingDigest(rid, f.reviewer, f.severity, f.file, f.line, f.text), f.fid);
  }
  const results: SubmitResult['findings'] = [];
  const fresh: FindingEntry[] = [];
  for (const [i, f] of sub.findings.entries()) {
    const file =
      f.file === null ? null : cleanText(env.masker, f.file, { max: LIMITS.file, line: true });
    const text = cleanText(env.masker, f.text, { max: LIMITS.text, line: false });
    if (text === '' || file === '')
      throw new ReviewError(
        'invalid',
        `findings[${String(i)}] has no text left once control characters are removed.`,
        'Send plain text.',
      );
    const digest = findingDigest(rid, sub.reviewer, f.severity, file, f.line, text);
    const known = byDigest.get(digest);
    if (known !== undefined) {
      results.push({ fid: known, status: 'existing' });
      continue;
    }
    const fid = chooseFid(rid, digest, taken);
    taken.add(fid);
    byDigest.set(digest, fid);
    fresh.push({ fid, severity: f.severity, file, line: f.line, text });
    results.push({ fid, status: 'new' });
  }
  if (review.findings.length + fresh.length > LIMITS.findingsPerReview)
    throw new ReviewError(
      'limit',
      `Review ${rid} would have more than ${String(LIMITS.findingsPerReview)} findings, so none of this call was filed.`,
      'File the most important findings first, or request a new review.',
    );
  const warnings: string[] = [];
  if (sub.head !== undefined && !sameCommit(sub.head, review.request.head))
    warnings.push(
      `head ${sub.head.slice(0, 12)} is not the head the review was requested at (${review.request.head.slice(0, 12)}); line numbers may point elsewhere.`,
    );
  const result: SubmitResult = { rid, wrote: fresh.length > 0, findings: results, warnings };
  if (fresh.length === 0) return { records: [], result };
  const record: FindingsRecord = {
    ...recordBase(env, rid),
    kind: 'review.findings',
    reviewer: sub.reviewer,
    client: cleanClient === '' ? 'unknown' : cleanClient,
    findings: fresh,
  };
  if (sub.head !== undefined) record.head = sub.head;
  return { records: [record], result };
}

export function submitFindings(
  env: ReviewEnv,
  sub: Submission,
  client: string,
): Promise<SubmitResult> {
  return appendReviewRecords(env, (log) => planSubmit(env, log, sub, client));
}

export interface StateChange {
  fid: string;
  /** False when the finding was in that state already and nothing was written. */
  changed: boolean;
}

function unknownFinding(fid: string): ReviewError {
  return new ReviewError(
    'unknown_finding',
    `There is no finding ${fid} in this project.`,
    'List the findings with `relaybook review show <review id>`.',
  );
}

/** Marks a finding resolved, with the commit that fixed it when one is named. */
export function resolveFinding(
  env: ReviewEnv,
  fid: string,
  commit: string | null,
): Promise<StateChange> {
  return appendReviewRecords<StateChange>(env, (log) => {
    const f = log.byFid.get(fid);
    if (f === undefined) throw unknownFinding(fid);
    // Resolving again without a commit leaves the commit that is there.
    if (f.status === 'resolved' && (commit === null || f.commit === commit))
      return { records: [], result: { fid, changed: false } };
    return {
      records: [{ ...recordBase(env, f.rid), kind: 'finding.resolve', fid, commit }],
      result: { fid, changed: true },
    };
  });
}

/** Marks a finding dismissed. The reason is required. */
export function dismissFinding(env: ReviewEnv, fid: string, reason: string): Promise<StateChange> {
  const clean = cleanText(env.masker, reason, { max: LIMITS.reason, line: true });
  if (clean === '')
    return Promise.reject(
      new ReviewError('invalid', 'A dismissal needs a reason.', 'Pass --reason "<why>".'),
    );
  return appendReviewRecords<StateChange>(env, (log) => {
    const f = log.byFid.get(fid);
    if (f === undefined) throw unknownFinding(fid);
    if (f.status === 'dismissed' && f.reason === clean)
      return { records: [], result: { fid, changed: false } };
    return {
      records: [{ ...recordBase(env, f.rid), kind: 'finding.dismiss', fid, reason: clean }],
      result: { fid, changed: true },
    };
  });
}
