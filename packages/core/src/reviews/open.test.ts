import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { homeAt } from '../home.ts';
import { foldReviewRecords, reviewLogFile } from './log.ts';
import type { OpenReviewSummary } from './open.ts';
import {
  currentBranchOf,
  hasReviewLogs,
  OPEN_BLOCK_TOKENS,
  readOpenReviews,
  renderOpenBlock,
  summarizeOpen,
} from './open.ts';
import {
  dismiss,
  entry,
  fidOf,
  findings,
  lines,
  request,
  resolve,
  RID,
  RID2,
  T0,
} from './test-support.ts';

const log = (
  ...r: Parameters<typeof foldReviewRecords>[0] extends Iterable<infer R> ? R[] : never
) => foldReviewRecords(r, 'project-one');

describe('summarizeOpen', () => {
  it('is null when nothing is open, however much is on record', () => {
    expect(summarizeOpen(log(), null)).toBeNull();
    expect(summarizeOpen(log(request()), null)).toBeNull();
    const f = fidOf(RID, 1);
    expect(
      summarizeOpen(
        log(request(), findings([entry(1), entry(2)]), resolve(f), dismiss(fidOf(RID, 2))),
        null,
      ),
    ).toBeNull();
  });

  it('counts open findings across reviews, and the reviews that hold them', () => {
    const s = summarizeOpen(
      log(
        request({ rid: RID }),
        request({ rid: RID2, at: T0 + 10 }),
        findings([entry(1, { severity: 'high' }), entry(2, { severity: 'low' })]),
        findings([entry(1, { severity: 'medium' }, RID2)], { rid: RID2 }),
        resolve(fidOf(RID, 2)),
      ),
      'feature/x',
    );
    expect(s).toMatchObject({
      counts: { high: 1, medium: 1, low: 0 },
      total: 2,
      reviews: 2,
      currentBranch: 'feature/x',
    });
  });

  it('shows at most three, high first and then the newest', () => {
    const s = summarizeOpen(
      log(
        request(),
        findings([entry(1, { severity: 'low' }), entry(2, { severity: 'medium' })], {
          at: T0 + 100,
        }),
        findings([entry(3, { severity: 'medium' }), entry(4, { severity: 'high' })], {
          at: T0 + 200,
        }),
        findings([entry(5, { severity: 'high' })], { at: T0 + 50 }),
      ),
      null,
    );
    expect(s?.shown.map((f) => f.fid)).toEqual([fidOf(RID, 4), fidOf(RID, 5), fidOf(RID, 3)]);
  });
});

describe('renderOpenBlock', () => {
  const summary = (
    texts: string[],
    over: { branch?: string | null; current?: string | null } = {},
  ): OpenReviewSummary => {
    const s = summarizeOpen(
      log(
        request({ branch: over.branch === undefined ? 'feature/x' : over.branch }),
        findings(texts.map((t, i) => entry(i + 1, { text: t, severity: 'high' }))),
      ),
      over.current ?? null,
    );
    if (s === null) throw new Error('expected open findings');
    return s;
  };

  it('writes a count line and one line per finding', () => {
    const s = summary(['null deref', 'off by one']);
    const out = renderOpenBlock(s);
    expect(out[0]).toBe('Open review findings: 2 high');
    expect(out[1]).toBe('- [high] src/a.ts:11 (branch feature/x) null deref');
    expect(out).toHaveLength(3);
  });

  it('names the branch only when it is not the one checked out', () => {
    const same = renderOpenBlock(summary(['x'], { current: 'feature/x' }));
    expect(same[1]).not.toContain('branch');
    const other = renderOpenBlock(summary(['x'], { current: 'main' }));
    expect(other[1]).toContain('(branch feature/x)');
    const detached = renderOpenBlock(summary(['x'], { branch: null, current: 'main' }));
    expect(detached[1]).not.toContain('branch');
  });

  it('stays within 100 estimated tokens however long the texts are, shortening before dropping', () => {
    const s = summary(['y'.repeat(1_900), 'z'.repeat(1_900), 'w'.repeat(1_900)]);
    const out = renderOpenBlock(s);
    expect(Math.ceil(out.join('\n').length / 4)).toBeLessThanOrEqual(OPEN_BLOCK_TOKENS);
    expect(out.length).toBeGreaterThanOrEqual(2);
    expect(out[1]?.endsWith('…')).toBe(true);
  });

  it('keeps a long file name from taking the block: one line is at most about 120 characters of text and 60 of file', () => {
    const s = summarizeOpen(
      log(request(), findings([entry(1, { text: 'a'.repeat(110), file: 'f'.repeat(200) })])),
      null,
    );
    if (s === null) throw new Error('expected open findings');
    const out = renderOpenBlock(s);
    expect(out[1]?.length).toBeLessThanOrEqual(2 + 6 + 62 + 1 + 6 + 1 + 120 + 40);
    expect(out[1]).toContain('f'.repeat(59));
    expect(out[1]).not.toContain('f'.repeat(61));
  });

  it('cuts a text at 120 characters at most, on one line, without control characters', () => {
    const esc = String.fromCharCode(0x1b);
    const out = renderOpenBlock(summary([`a${esc}[31m\nb ${'c'.repeat(300)}`]));
    expect(out).toHaveLength(2);
    expect(out[1]).not.toContain(esc);
    expect(out[1]?.endsWith('…')).toBe(true);
  });

  it('honours a smaller limit', () => {
    const s = summary(['aaaaaaaaaa bbbbbbbbbb', 'cccccccccc dddddddddd', 'eeeeeeeeee ffffffffff']);
    const out = renderOpenBlock(s, 40);
    expect(Math.ceil(out.join('\n').length / 4)).toBeLessThanOrEqual(40);
  });
});

describe('reading the log of a project', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'rb-open-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('gives null for a missing, empty, unreadable or oversize log, and never throws', () => {
    const home = homeAt(dir);
    expect(readOpenReviews(home, 'project-one', null)).toBeNull();
    mkdirSync(home.reviews, { recursive: true });
    const file = reviewLogFile(home, 'project-one');
    writeFileSync(file, '');
    expect(readOpenReviews(home, 'project-one', null)).toBeNull();
    writeFileSync(file, Buffer.alloc(9 * 1_048_576, 0x20));
    expect(readOpenReviews(home, 'project-one', null)).toBeNull();
    rmSync(file);
    mkdirSync(file);
    expect(readOpenReviews(home, 'project-one', null)).toBeNull();
  });

  it('reads the open findings of the project it is asked about only', () => {
    const home = homeAt(dir);
    mkdirSync(home.reviews, { recursive: true });
    writeFileSync(reviewLogFile(home, 'project-one'), lines(request(), findings([entry(1)])));
    expect(readOpenReviews(home, 'project-one', null)?.total).toBe(1);
    expect(readOpenReviews(home, 'project-two', null)).toBeNull();
  });

  it('knows whether any review log exists', () => {
    const home = homeAt(dir);
    expect(hasReviewLogs(home)).toBe(false);
    mkdirSync(home.reviews, { recursive: true });
    expect(hasReviewLogs(home)).toBe(false);
    writeFileSync(path.join(home.reviews, '.lock'), '1');
    expect(hasReviewLogs(home)).toBe(false);
    writeFileSync(reviewLogFile(home, 'p'), '');
    expect(hasReviewLogs(home)).toBe(true);
  });
});

describe('currentBranchOf', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'rb-branch-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('reads the branch from .git/HEAD, from a sub-folder, without running git', () => {
    mkdirSync(path.join(dir, '.git'));
    writeFileSync(path.join(dir, '.git', 'HEAD'), 'ref: refs/heads/feature/deep\n');
    mkdirSync(path.join(dir, 'a', 'b'), { recursive: true });
    expect(currentBranchOf(dir)).toBe('feature/deep');
    expect(currentBranchOf(path.join(dir, 'a', 'b'))).toBe('feature/deep');
  });

  it('is null for a detached head, a missing repository and a missing folder', () => {
    mkdirSync(path.join(dir, '.git'));
    writeFileSync(path.join(dir, '.git', 'HEAD'), `${'a'.repeat(40)}\n`);
    expect(currentBranchOf(dir)).toBeNull();
    expect(currentBranchOf(path.join(dir, 'nowhere', 'at', 'all'))).toBeNull();
  });

  it('follows the gitdir file of a worktree', () => {
    const real = path.join(dir, 'main', '.git', 'worktrees', 'w1');
    mkdirSync(real, { recursive: true });
    writeFileSync(path.join(real, 'HEAD'), 'ref: refs/heads/wt-branch\n');
    const wt = path.join(dir, 'wt');
    mkdirSync(wt);
    writeFileSync(path.join(wt, '.git'), `gitdir: ${real}\n`);
    expect(currentBranchOf(wt)).toBe('wt-branch');
  });

  it('does not follow a link in place of HEAD or .git, and reads only the strict forms', () => {
    const git = path.join(dir, '.git');
    mkdirSync(git);
    const real = path.join(dir, 'real-head');
    writeFileSync(real, 'ref: refs/heads/secret-branch\n');
    try {
      symlinkSync(real, path.join(git, 'HEAD'), 'file');
      expect(currentBranchOf(dir)).toBeNull();
    } catch {
      // Links need a privilege some accounts don't have.
    }
    rmSync(path.join(git, 'HEAD'), { force: true });
    // More than one line, or text around the ref, is not a HEAD file.
    writeFileSync(path.join(git, 'HEAD'), 'ref: refs/heads/a\nref: refs/heads/b\n');
    expect(currentBranchOf(dir)).toBeNull();
    writeFileSync(path.join(git, 'HEAD'), 'x ref: refs/heads/a\n');
    expect(currentBranchOf(dir)).toBeNull();
    writeFileSync(path.join(git, 'HEAD'), 'ref: refs/heads/a\n');
    expect(currentBranchOf(dir)).toBe('a');
    const wt = path.join(dir, 'wt');
    mkdirSync(wt);
    writeFileSync(path.join(wt, '.git'), 'gitdir: ../.git\nsecond line\n');
    expect(currentBranchOf(wt)).toBeNull();
  });

  it('gives null, not an error, for a .git file that points nowhere or holds nonsense', () => {
    const wt = path.join(dir, 'wt');
    mkdirSync(wt);
    writeFileSync(path.join(wt, '.git'), 'gitdir: ../does-not-exist\n');
    expect(currentBranchOf(wt)).toBeNull();
    writeFileSync(path.join(wt, '.git'), 'nonsense');
    expect(currentBranchOf(wt)).toBeNull();
  });
});
