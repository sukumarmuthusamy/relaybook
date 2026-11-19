// Builders for review records in tests.

import type {
  DismissRecord,
  FindingEntry,
  FindingsRecord,
  RequestRecord,
  ResolveRecord,
} from './types.ts';

export const RID = 'rABCDEFGH';
export const RID2 = 'rJKMNPQRS';
export const T0 = Date.UTC(2026, 10, 18, 12);

let n = 0;
const rid16 = (): string => (n++).toString(16).padStart(16, '0');

export const fidOf = (rid: string, i: number): string =>
  `${rid}-${i.toString(16).padStart(10, '0')}`;

export function request(over: Partial<RequestRecord> = {}): RequestRecord {
  return {
    v: 1,
    maskVersion: 1,
    id: rid16(),
    rid: RID,
    at: T0,
    kind: 'review.request',
    project: 'project-one',
    branch: 'feature/x',
    base: { ref: 'main', sha: 'a'.repeat(40) },
    head: 'b'.repeat(40),
    dirty: false,
    from: { tool: 'claude-code', session: 'session-1' },
    toTool: 'codex',
    briefPath: '/work/.relaybook/local/REVIEW-rABCDEFGH.md',
    brief: '# Review request rABCDEFGH',
    ...over,
  };
}

export function entry(i: number, over: Partial<FindingEntry> = {}, rid = RID): FindingEntry {
  return {
    fid: fidOf(rid, i),
    severity: 'medium',
    file: 'src/a.ts',
    line: 10 + i,
    text: `problem ${String(i)}`,
    ...over,
  };
}

export function findings(
  entries: FindingEntry[],
  over: Partial<FindingsRecord> = {},
): FindingsRecord {
  return {
    v: 1,
    maskVersion: 1,
    id: rid16(),
    rid: RID,
    at: T0 + 1_000,
    kind: 'review.findings',
    reviewer: 'codex',
    client: 'codex-mcp-client',
    findings: entries,
    ...over,
  };
}

export function resolve(fid: string, commit: string | null = null, at = T0 + 2_000): ResolveRecord {
  return {
    v: 1,
    maskVersion: 1,
    id: rid16(),
    rid: fid.slice(0, 9),
    at,
    kind: 'finding.resolve',
    fid,
    commit,
  };
}

export function dismiss(fid: string, reason = 'not a bug', at = T0 + 3_000): DismissRecord {
  return {
    v: 1,
    maskVersion: 1,
    id: rid16(),
    rid: fid.slice(0, 9),
    at,
    kind: 'finding.dismiss',
    fid,
    reason,
  };
}

export const lines = (...records: unknown[]): string =>
  `${records.map((r) => JSON.stringify(r)).join('\n')}\n`;
