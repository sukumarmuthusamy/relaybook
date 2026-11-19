// Counting and one-line forms of findings, shared by the MCP tools, the CLI and the
// session-start summary. Everything a line shows is sanitized again here: records are
// cleaned when written, but a log is a file anyone can edit, so output never trusts it.

import { clip, sanitizeLine } from './sanitize.ts';
import type { FindingState, Severity } from './types.ts';

export const SEVERITY_RANK: Record<Severity, number> = { high: 0, medium: 1, low: 2 };

export interface SeverityCounts {
  high: number;
  medium: number;
  low: number;
}

export function countBySeverity(findings: Iterable<{ severity: Severity }>): SeverityCounts {
  const c: SeverityCounts = { high: 0, medium: 0, low: 0 };
  for (const f of findings) c[f.severity]++;
  return c;
}

/** "2 high, 1 medium": only the severities that have findings; empty when there are none. */
export function countsText(c: SeverityCounts): string {
  return (['high', 'medium', 'low'] as const)
    .filter((s) => c[s] > 0)
    .map((s) => `${String(c[s])} ${s}`)
    .join(', ');
}

/** `src/x.ts:42`, `src/x.ts`, or `no file` for a finding about the change as a whole. */
export function placeOf(f: { file: string | null; line: number | null }, fileMax = 200): string {
  if (f.file === null) return 'no file';
  const file = clip(sanitizeLine(f.file), fileMax);
  return f.line === null ? file : `${file}:${String(f.line)}`;
}

/** What a finding's state looks like in a list: `open`, `resolved (abc1234)`, `dismissed: why`. */
export function stateText(f: FindingState): string {
  if (f.status === 'open') return 'open';
  if (f.status === 'resolved')
    return f.commit === null ? 'resolved' : `resolved (${f.commit.slice(0, 12)})`;
  return f.reason === null ? 'dismissed' : `dismissed: ${clip(sanitizeLine(f.reason), 200)}`;
}

export interface LineOptions {
  /** The most characters of the finding's text. */
  textMax: number;
  /** Show the finding id before the place. */
  id?: boolean;
  /** Show the state after the place. */
  state?: boolean;
}

/** One line: `[high] <id> <place> <state> <text>`. */
export function findingLine(f: FindingState, o: LineOptions): string {
  const parts = [`[${f.severity}]`];
  if (o.id === true) parts.push(f.fid);
  parts.push(placeOf(f));
  if (o.state === true) parts.push(`(${stateText(f)})`);
  parts.push(clip(sanitizeLine(f.text), o.textMax));
  return parts.join(' ');
}
