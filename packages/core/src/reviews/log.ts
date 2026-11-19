// The review log: one append-only file per project, and the state folded out of it.
//
// A file holds JSON lines, one record each, in the order they were written. Nothing is
// edited or deleted. A finding is open until a later record resolves or dismisses it, and
// for each finding the last such record wins. Reading never trusts the file: lines that
// don't parse or don't validate are skipped and counted, a record that refers to
// something unknown is ignored, and the limits hold for whatever the file contains.

import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { errorCode, retryBusy } from '../fsutil.ts';
import type { Home } from '../home.ts';
import type { FindingState, ReviewRecord, ReviewState } from './types.ts';
import { LIMITS, ReviewError } from './types.ts';
import { parseReviewRecord } from './validate.ts';

/** The log file of a project: `<p>` is the first 40 hex characters of a hash of the id. */
export function reviewLogFile(home: Home, project: string): string {
  const p = createHash('sha256').update(project).digest('hex').slice(0, 40);
  return path.join(home.reviews, `${p}.jsonl`);
}

export interface ReviewLog {
  /** Newest request first. */
  reviews: ReviewState[];
  byRid: Map<string, ReviewState>;
  byFid: Map<string, FindingState>;
  /** Lines that didn't parse or didn't validate. */
  bad: number;
  /** Valid records that refer to something unknown, repeat something, or go over a limit. */
  ignored: number;
}

export function emptyLog(): ReviewLog {
  return { reviews: [], byRid: new Map(), byFid: new Map(), bad: 0, ignored: 0 };
}

/**
 * The state after these records, in this order. `project` is the project the file belongs
 * to: a request for another project is ignored. The first request for a review id wins, the
 * first record for a finding id wins, and a review keeps at most 500 findings.
 */
export function foldReviewRecords(
  records: Iterable<ReviewRecord>,
  project: string | null,
): ReviewLog {
  const log = emptyLog();
  const order: ReviewState[] = [];
  for (const r of records) {
    switch (r.kind) {
      case 'review.request': {
        if ((project !== null && r.project !== project) || log.byRid.has(r.rid)) {
          log.ignored++;
          break;
        }
        const state: ReviewState = { rid: r.rid, request: r, findings: [] };
        log.byRid.set(r.rid, state);
        order.push(state);
        break;
      }
      case 'review.findings': {
        const review = log.byRid.get(r.rid);
        if (review === undefined) {
          log.ignored++;
          break;
        }
        for (const f of r.findings) {
          if (log.byFid.has(f.fid) || review.findings.length >= LIMITS.findingsPerReview) {
            log.ignored++;
            continue;
          }
          const state: FindingState = {
            fid: f.fid,
            rid: r.rid,
            reviewer: r.reviewer,
            client: r.client,
            head: r.head ?? null,
            at: r.at,
            severity: f.severity,
            file: f.file,
            line: f.line,
            text: f.text,
            status: 'open',
            commit: null,
            reason: null,
            statedAt: null,
          };
          review.findings.push(state);
          log.byFid.set(f.fid, state);
        }
        break;
      }
      case 'finding.resolve': {
        const f = log.byFid.get(r.fid);
        if (f === undefined) {
          log.ignored++;
          break;
        }
        f.status = 'resolved';
        f.commit = r.commit;
        f.reason = null;
        f.statedAt = r.at;
        break;
      }
      case 'finding.dismiss': {
        const f = log.byFid.get(r.fid);
        if (f === undefined) {
          log.ignored++;
          break;
        }
        f.status = 'dismissed';
        f.commit = null;
        f.reason = r.reason;
        f.statedAt = r.at;
        break;
      }
    }
  }
  log.reviews = order.sort((a, b) => b.request.at - a.request.at || (a.rid < b.rid ? -1 : 1));
  return log;
}

/** Parses the text of a log: whole lines only, bad ones counted. */
export function parseReviewLog(text: string, project: string | null): ReviewLog {
  const records: ReviewRecord[] = [];
  let bad = 0;
  for (const raw of text.split('\n')) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (line.trim() === '') continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      bad++;
      continue;
    }
    const rec = parseReviewRecord(value);
    if (rec === null) bad++;
    else records.push(rec);
  }
  const log = foldReviewRecords(records, project);
  log.bad = bad;
  return log;
}

/**
 * Reads a project's log. A missing file is an empty log. Only a plain file is read, never
 * a link or a folder, and never more than 8 MiB; anything else is a ReviewError, because
 * a log that can't be read in full can't be trusted to say what is open.
 */
export function readReviewLog(file: string, project: string | null): ReviewLog {
  let text: string;
  try {
    text = retryBusy(() => {
      const st = lstatSync(file);
      if (!st.isFile())
        throw new ReviewError(
          'log',
          'The review log is not a plain file.',
          `Move ${file} aside; Relaybook starts a new log.`,
        );
      if (st.size > LIMITS.logBytes)
        throw new ReviewError(
          'log',
          'The review log is larger than Relaybook reads.',
          `Move ${file} aside, or archive it; Relaybook starts a new log.`,
        );
      return readFileSync(file, 'utf8');
    });
  } catch (err) {
    if (err instanceof ReviewError) throw err;
    if (errorCode(err) === 'ENOENT') return emptyLog();
    throw new ReviewError(
      'log',
      'The review log could not be read.',
      'Run `relaybook doctor`, and check that nothing else holds the file open.',
    );
  }
  return parseReviewLog(text, project);
}
