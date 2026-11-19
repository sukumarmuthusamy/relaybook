import fc from 'fast-check';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { homeAt } from '../home.ts';
import { foldReviewRecords, parseReviewLog, readReviewLog, reviewLogFile } from './log.ts';
import {
  dismiss,
  entry,
  fidOf,
  findings,
  lines,
  request,
  RID,
  RID2,
  resolve,
  T0,
} from './test-support.ts';
import type { ReviewRecord } from './types.ts';
import { LIMITS, ReviewError } from './types.ts';

describe('folding records into state', () => {
  it('opens a finding, and the last resolve or dismiss decides its state', () => {
    const f = fidOf(RID, 1);
    const log = foldReviewRecords(
      [request(), findings([entry(1), entry(2)]), resolve(f, 'c'.repeat(40)), dismiss(f, 'wrong')],
      'project-one',
    );
    const found = log.byFid.get(f);
    expect(found).toMatchObject({ status: 'dismissed', reason: 'wrong', commit: null });
    expect(log.byFid.get(fidOf(RID, 2))).toMatchObject({ status: 'open' });
    // The other way round: resolved last.
    const back = foldReviewRecords(
      [request(), findings([entry(1)]), dismiss(f, 'wrong'), resolve(f, 'c'.repeat(40))],
      'project-one',
    );
    expect(back.byFid.get(f)).toMatchObject({
      status: 'resolved',
      commit: 'c'.repeat(40),
      reason: null,
    });
  });

  it('orders reviews newest first, and a review keeps its findings in file order', () => {
    const log = foldReviewRecords(
      [
        request({ rid: RID, at: T0 }),
        request({ rid: RID2, at: T0 + 5_000 }),
        findings([entry(2), entry(1)]),
      ],
      null,
    );
    expect(log.reviews.map((r) => r.rid)).toEqual([RID2, RID]);
    expect(log.byRid.get(RID)?.findings.map((f) => f.fid)).toEqual([fidOf(RID, 2), fidOf(RID, 1)]);
  });

  it('ignores what refers to something unknown, and what repeats', () => {
    const log = foldReviewRecords(
      [
        findings([entry(1)]), // no request yet
        request(),
        request({ at: T0 + 10 }), // the same review again
        findings([entry(1)]),
        findings([entry(1, { text: 'a different text under the same id' })]),
        resolve(fidOf(RID, 9)), // no such finding
        dismiss(fidOf(RID2, 1)), // no such review
        request({ rid: RID2, project: 'another-project' }),
      ],
      'project-one',
    );
    expect(log.reviews.map((r) => r.rid)).toEqual([RID]);
    expect(log.byFid.size).toBe(1);
    expect(log.byFid.get(fidOf(RID, 1))?.text).toBe('problem 1');
    expect(log.ignored).toBe(6);
  });

  it('keeps 500 findings in a review, whatever the file holds', () => {
    const recs: ReviewRecord[] = [request()];
    for (let i = 0; i < 11; i++)
      recs.push(findings(Array.from({ length: 50 }, (_, j) => entry(i * 50 + j + 1))));
    const log = foldReviewRecords(recs, null);
    expect(log.byRid.get(RID)?.findings).toHaveLength(LIMITS.findingsPerReview);
    expect(log.ignored).toBe(50);
  });

  // The reference: for each finding, the first record that files it (after a request), and
  // then the last resolve or dismiss for it that comes after, found by scanning backwards.
  type Op =
    | { t: 'req'; r: number }
    | { t: 'find'; r: number; ids: number[] }
    | { t: 'res'; r: number; i: number; commit: boolean }
    | { t: 'dis'; r: number; i: number };
  const op = fc.oneof(
    fc.record({ t: fc.constant('req' as const), r: fc.nat(1) }),
    fc.record({
      t: fc.constant('find' as const),
      r: fc.nat(1),
      ids: fc.array(fc.nat(5), { minLength: 1, maxLength: 4 }),
    }),
    fc.record({ t: fc.constant('res' as const), r: fc.nat(1), i: fc.nat(5), commit: fc.boolean() }),
    fc.record({ t: fc.constant('dis' as const), r: fc.nat(1), i: fc.nat(5) }),
  );

  function build(ops: Op[]): ReviewRecord[] {
    return ops.map((o, k) => {
      const rid = o.r === 0 ? RID : RID2;
      const at = T0 + k * 10;
      switch (o.t) {
        case 'req':
          return request({ rid, at });
        case 'find': {
          // One finding id per distinct index in the call.
          const ids = [...new Set(o.ids)];
          return findings(
            ids.map((i) => entry(i, { text: `text ${String(i)}` }, rid)),
            { rid, at },
          );
        }
        case 'res':
          return resolve(fidOf(rid, o.i), o.commit ? 'c'.repeat(40) : null, at);
        case 'dis':
          return dismiss(fidOf(rid, o.i), `reason ${String(k)}`, at);
      }
    });
  }

  function reference(records: ReviewRecord[]): Map<string, string> {
    const out = new Map<string, string>();
    const firstRequest = (rid: string): number =>
      records.findIndex((r) => r.kind === 'review.request' && r.rid === rid);
    const filedAt = (fid: string): number =>
      records.findIndex(
        (r, i) =>
          r.kind === 'review.findings' &&
          r.findings.some((f) => f.fid === fid) &&
          firstRequest(r.rid) !== -1 &&
          firstRequest(r.rid) < i,
      );
    const fids = new Set<string>();
    for (const r of records)
      if (r.kind === 'review.findings') for (const f of r.findings) fids.add(f.fid);
    for (const fid of fids) {
      const at = filedAt(fid);
      if (at === -1) continue;
      let state = 'open';
      for (let i = records.length - 1; i > at; i--) {
        const r = records[i];
        if (r?.kind === 'finding.resolve' && r.fid === fid) {
          state = `resolved:${r.commit ?? ''}`;
          break;
        }
        if (r?.kind === 'finding.dismiss' && r.fid === fid) {
          state = `dismissed:${r.reason}`;
          break;
        }
      }
      out.set(fid, state);
    }
    return out;
  }

  it('equals a reference model for any sequence of records (property)', () => {
    fc.assert(
      fc.property(fc.array(op, { maxLength: 40 }), (ops) => {
        const records = build(ops);
        const log = foldReviewRecords(records, null);
        const got = new Map<string, string>();
        for (const f of log.byFid.values())
          got.set(
            f.fid,
            f.status === 'open'
              ? 'open'
              : f.status === 'resolved'
                ? `resolved:${f.commit ?? ''}`
                : `dismissed:${f.reason ?? ''}`,
          );
        expect(got).toEqual(reference(records));
        // The same records through the text form give the same state.
        const again = parseReviewLog(lines(...records), null);
        expect(again.bad).toBe(0);
        expect([...again.byFid.entries()]).toEqual([...log.byFid.entries()]);
      }),
      { numRuns: 300, seed: 20261118 },
    );
  });
});

describe('reading a log file', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'rb-revlog-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const file = (): string => path.join(dir, 'log.jsonl');

  it('reads a missing file as an empty log', () => {
    const log = readReviewLog(file(), 'project-one');
    expect(log.reviews).toEqual([]);
    expect(log.bad).toBe(0);
  });

  it('skips and counts lines that do not parse or do not validate, a torn last line included', () => {
    const good = lines(request(), findings([entry(1)]));
    writeFileSync(
      file(),
      `${good}not json\n{"v":1}\n[]\n${JSON.stringify({ ...request(), extra: 1 })}\n${JSON.stringify(resolve(fidOf(RID, 1))).slice(0, 40)}`,
    );
    const log = readReviewLog(file(), 'project-one');
    expect(log.bad).toBe(5);
    expect(log.byFid.get(fidOf(RID, 1))).toMatchObject({ status: 'open' });
  });

  it('reads lines that end in CRLF, and blank lines', () => {
    writeFileSync(
      file(),
      `${lines(request(), findings([entry(1)])).replace(/\n/g, '\r\n')}\r\n\r\n`,
    );
    const log = readReviewLog(file(), 'project-one');
    expect(log.bad).toBe(0);
    expect(log.byFid.size).toBe(1);
  });

  it('refuses a folder in the log path, and a link', () => {
    mkdirSync(file());
    expect(() => readReviewLog(file(), null)).toThrow(ReviewError);
    rmSync(file(), { recursive: true });
    writeFileSync(path.join(dir, 'real.jsonl'), lines(request()));
    try {
      symlinkSync(path.join(dir, 'real.jsonl'), file());
    } catch {
      return; // Links need a privilege some Windows accounts don't have.
    }
    expect(() => readReviewLog(file(), null)).toThrow(/not a plain file/);
  });

  it('refuses a file over 8 MiB instead of reading part of it', () => {
    writeFileSync(file(), Buffer.alloc(LIMITS.logBytes + 1, 0x20));
    expect(() => readReviewLog(file(), null)).toThrow(/larger than/);
    writeFileSync(file(), Buffer.alloc(LIMITS.logBytes, 0x20));
    expect(readReviewLog(file(), null).bad).toBe(0);
  });

  it('never throws on arbitrary content (fuzz)', () => {
    fc.assert(
      fc.property(
        fc.string({ maxLength: 400 }),
        fc.array(fc.string({ maxLength: 80 }), { maxLength: 8 }),
        (a, b) => {
          const text = [
            a,
            ...b,
            JSON.stringify(request()),
            JSON.stringify({ ...request(), kind: a }),
          ].join('\n');
          const log = parseReviewLog(text, 'project-one');
          expect(log.bad).toBeGreaterThanOrEqual(0);
          expect(log.byRid.has(RID)).toBe(true);
        },
      ),
      { numRuns: 200 },
    );
  });

  it('keeps one file per project, named by a hash of the project id', () => {
    const home = homeAt(dir);
    const a = reviewLogFile(home, 'project-one');
    const b = reviewLogFile(home, 'project-two');
    expect(a).not.toBe(b);
    expect(path.basename(a)).toMatch(/^[0-9a-f]{40}\.jsonl$/);
    expect(path.dirname(a)).toBe(home.reviews);
    expect(reviewLogFile(home, 'project-one')).toBe(a);
  });
});
