// What a session start (and a handoff) says about review findings still open.
//
// One bounded read of the project's review log: no git process, no SQLite, no other
// process. The result is a few lines, not the findings; a block of at most 100 estimated
// tokens, so it never pushes the handoff out of its budget. The text of a finding is
// somebody else's, so it is cleaned again here and, like the rest, ends up inside the fence.

import { closeSync, lstatSync, openSync, readdirSync, readSync } from 'node:fs';
import path from 'node:path';
import type { Home } from '../home.ts';
import { readReviewLog, reviewLogFile } from './log.ts';
import type { ReviewLog } from './log.ts';
import { clip, sanitizeLine } from './sanitize.ts';
import type { SeverityCounts } from './summary.ts';
import { countBySeverity, countsText, placeOf, SEVERITY_RANK } from './summary.ts';
import type { Severity } from './types.ts';

/** Findings named in the block. */
export const OPEN_SHOWN = 3;
/** Estimated tokens of the block, at most. */
export const OPEN_BLOCK_TOKENS = 100;
const TEXT_MAX = 120;
/** The most characters of a file name in the block: it is the reviewer's text like the rest. */
const FILE_MAX = 60;

export interface OpenFindingView {
  fid: string;
  severity: Severity;
  file: string | null;
  line: number | null;
  text: string;
  /** The branch of the review the finding belongs to. */
  branch: string | null;
  /** When it was filed; the newest is shown first among equals. */
  at: number;
}

export interface OpenReviewSummary {
  counts: SeverityCounts;
  total: number;
  /** Reviews that still have an open finding. */
  reviews: number;
  /** At most three: high first, then the newest. */
  shown: OpenFindingView[];
  /** The branch checked out in the asking folder, when it could be read. */
  currentBranch: string | null;
}

/** The open findings of a project's log, or null when there are none. */
export function summarizeOpen(
  log: ReviewLog,
  currentBranch: string | null,
): OpenReviewSummary | null {
  const open: OpenFindingView[] = [];
  let reviews = 0;
  for (const r of log.reviews) {
    let any = false;
    for (const f of r.findings) {
      if (f.status !== 'open') continue;
      any = true;
      open.push({
        fid: f.fid,
        severity: f.severity,
        file: f.file,
        line: f.line,
        text: f.text,
        branch: r.request.branch,
        at: f.at,
      });
    }
    if (any) reviews++;
  }
  if (open.length === 0) return null;
  open.sort(
    (a, b) =>
      SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
      b.at - a.at ||
      (a.fid < b.fid ? -1 : 1),
  );
  return {
    counts: countBySeverity(open),
    total: open.length,
    reviews,
    shown: open.slice(0, OPEN_SHOWN),
    currentBranch,
  };
}

/**
 * The summary for a project, from one read of its log. A log that can't be read gives null,
 * never an error: a session start does not fail over a review log.
 */
export function readOpenReviews(
  home: Home,
  project: string,
  currentBranch: string | null,
): OpenReviewSummary | null {
  try {
    return summarizeOpen(readReviewLog(reviewLogFile(home, project), project), currentBranch);
  } catch {
    return null;
  }
}

/** Whether the data folder holds any review log at all; the cheap check for a fast path. */
export function hasReviewLogs(home: Home): boolean {
  try {
    return readdirSync(home.reviews).some((n) => n.endsWith('.jsonl'));
  } catch {
    return false;
  }
}

const tokens = (lines: string[]): number => Math.ceil(lines.join('\n').length / 4);

/**
 * The lines to put in a handoff: a count line and up to three findings, cut so the block
 * stays within `maxTokens`. The branch is added where the review isn't for the current one.
 */
export function renderOpenBlock(
  s: OpenReviewSummary,
  maxTokens: number = OPEN_BLOCK_TOKENS,
): string[] {
  const head = `Open review findings: ${countsText(s.counts)}`;
  const line = (f: OpenFindingView, textMax: number): string => {
    const branch =
      f.branch !== null && f.branch !== s.currentBranch
        ? ` (branch ${clip(sanitizeLine(f.branch), 30)})`
        : '';
    return `- [${f.severity}] ${placeOf(f, FILE_MAX)}${branch} ${clip(sanitizeLine(f.text), textMax)}`;
  };
  for (let keep = s.shown.length; keep >= 1; keep--) {
    for (let textMax = TEXT_MAX; textMax >= 30; textMax -= 10) {
      const lines = [head, ...s.shown.slice(0, keep).map((f) => line(f, textMax))];
      if (tokens(lines) <= maxTokens) return lines;
    }
  }
  return [clip(head, maxTokens * 4)];
}

/**
 * The branch checked out in the folder, read from `.git/HEAD` without running git: walks up
 * to the repository, follows a worktree's `gitdir:` file, and reads at most 512 bytes.
 * Null when it can't be told, including a detached HEAD.
 */
export function currentBranchOf(cwd: string): string | null {
  try {
    let dir = path.resolve(cwd);
    for (let i = 0; i < 40; i++) {
      const dot = path.join(dir, '.git');
      let st;
      try {
        // Not followed: a link in place of .git or HEAD is not read.
        st = lstatSync(dot);
      } catch {
        const up = path.dirname(dir);
        if (up === dir) return null;
        dir = up;
        continue;
      }
      if (st.isSymbolicLink()) return null;
      let gitDir = dot;
      if (st.isFile()) {
        // The same strict form as the git code reads: one line, nothing around it.
        const m = /^gitdir: ([^\r\n]+)\r?\n?$/.exec(readSmall(dot));
        if (m?.[1] === undefined) return null;
        gitDir = path.resolve(dir, m[1]);
      } else if (!st.isDirectory()) return null;
      const headFile = path.join(gitDir, 'HEAD');
      if (!lstatSync(headFile).isFile()) return null;
      const head = /^ref: refs\/heads\/([^\r\n]+)\r?\n?$/.exec(readSmall(headFile));
      return head?.[1] ?? null;
    }
    return null;
  } catch {
    return null;
  }
}

function readSmall(file: string): string {
  const fd = openSync(file, 'r');
  try {
    const buf = Buffer.alloc(512);
    const n = readSync(fd, buf, 0, buf.length, 0);
    return buf.subarray(0, n).toString('utf8');
  } finally {
    closeSync(fd);
  }
}
