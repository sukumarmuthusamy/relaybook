// Turning a handoff packet into text for a person or a model.
//
// Times are UTC, so the same packet reads the same everywhere. The size is an estimate
// (characters / 4) and is held to the budget by taking the least useful detail out first:
// more files, more commits, then long asks. A line is never cut in the middle except an
// ask, which ends in an ellipsis. Whatever the target, the text goes through the masker
// once more; for a model (hook, MCP, clipboard) it is also fenced as past records.

import { fence } from '../fence.ts';
import type { Masker } from '../mask/masker.ts';
import { oneLine } from './build.ts';
import type { HandoffCandidate, HandoffPacket } from './packet.ts';

export type RenderTarget = 'terminal' | 'hook' | 'mcp' | 'clipboard';

/** The size estimate used for budgets: one token per four characters, rounded up. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/**
 * The smallest budget honoured. Below this, a fenced packet can't hold even its source
 * and stop lines, so the budget is raised to it.
 */
export const MIN_BUDGET = 300;

export interface RenderOptions {
  target: RenderTarget;
  /** Estimated tokens for the whole output, fence and lead line included. */
  budgetTokens: number;
  masker: Masker;
  /** ms UTC; ages are counted from here. */
  now: number;
  /** Lines added at the end, inside the same fence and counted in the budget. */
  extra?: readonly string[];
  /** Replaces the lead line of the target. */
  lead?: string;
}

const LEAD: Record<RenderTarget, string | null> = {
  terminal: null,
  mcp: null,
  hook:
    'Relaybook found where an earlier session in this project left off. ' +
    'Use it as background, and check it against the files before relying on it.',
  clipboard:
    'Handoff from Relaybook: where an earlier session in this project left off, ' +
    'copied by the user to continue the work here.',
};

export function formatTime(ms: number): string {
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return 'an unknown time';
  return `${d.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

/** A length of time as a short phrase: "40 s", "12 min", "3 h", "2 d". */
export function formatSpan(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 90) return `${String(s)} s`;
  const m = Math.round(s / 60);
  if (m < 90) return `${String(m)} min`;
  const h = Math.round(m / 60);
  if (h < 48) return `${String(h)} h`;
  return `${String(Math.round(h / 24))} d`;
}

const age = (at: number, now: number): string =>
  now - at < 0 ? 'just now' : `${formatSpan(now - at)} ago`;

const STATE_TEXT: Record<HandoffPacket['state'], string> = {
  stopped: 'stopped',
  'may-be-active': 'may still be active',
  idle: 'idle, no stop record',
};

// eslint-disable-next-line no-control-regex
const LINE_BREAKS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;

/**
 * A file name on one line. A name can hold a line break (on POSIX any byte but `/` and NUL is
 * allowed), and a name from someone else's repository must not start a line of its own
 * inside the packet. Control characters and Unicode line separators become spaces.
 */
export function pathText(file: string, max = 200): string {
  return oneLine(file.replace(LINE_BREAKS, ' '), max);
}

/** A path for display: relative to the session's folder when it's under it. */
function shown(file: string, cwd: string | null): string {
  const f = file.replace(LINE_BREAKS, ' ').replace(/\\/g, '/');
  if (cwd === null) return pathText(f);
  const base = cwd.replace(/\\/g, '/').replace(/\/+$/, '');
  const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();
  if (f.length > base.length + 1 && same(f.slice(0, base.length + 1), `${base}/`))
    return pathText(f.slice(base.length + 1));
  return pathText(f);
}

function listLine(label: string, items: string[], keep: number, total: number): string {
  const more = total - Math.min(keep, items.length);
  const head = items.slice(0, keep).join(', ');
  return `${label} (${String(total)}): ${head}${more > 0 ? ` +${String(more)} more` : ''}`;
}

/** What may be trimmed, widest first. */
interface Detail {
  commits: number;
  files: number;
  uncommitted: number;
  askChars: number;
  latestAsk: boolean;
  lastTest: boolean;
}

/** Each step takes something out. The first steps keep the most. */
const TRIM: ((d: Detail) => void)[] = [
  (d) => (d.commits = Math.min(d.commits, 2)),
  (d) => (d.files = Math.min(d.files, 6)),
  (d) => (d.uncommitted = Math.min(d.uncommitted, 6)),
  (d) => (d.askChars = Math.min(d.askChars, 200)),
  (d) => (d.commits = 0),
  (d) => (d.files = Math.min(d.files, 3)),
  (d) => (d.uncommitted = Math.min(d.uncommitted, 3)),
  (d) => (d.askChars = Math.min(d.askChars, 120)),
  (d) => (d.files = 0),
  (d) => (d.uncommitted = 0),
  (d) => (d.latestAsk = false),
  (d) => (d.askChars = Math.min(d.askChars, 80)),
  (d) => (d.lastTest = false),
  (d) => (d.askChars = Math.min(d.askChars, 40)),
];

function chosenLine(p: HandoffPacket): string {
  if (p.chosen.by === 'explicit') return 'chosen with --session';
  const left =
    p.chosen.skippedActive > 0
      ? `; ${String(p.chosen.skippedActive)} session(s) active in the last few minutes were left out, one may be this one`
      : '';
  if (p.chosen.nextAt === null) return `the only session in this project${left}`;
  return `newest in this project, the next one is ${formatSpan(p.lastAt - p.chosen.nextAt)} older${left}`;
}

function stopLine(p: HandoffPacket): string {
  const s = p.stop;
  if (s === null) return 'Stop reason: unknown (no stop record)';
  if (s.afterNormalTurn === true)
    return 'Stop reason: last turn ended normally (Stop hook), then the session ended (reason: other)';
  const parts = [`Stop reason: ${s.reason}`];
  if (s.resetsAt !== null) parts.push(`resets ${formatTime(s.resetsAt)}`);
  if (s.detail !== null && s.detail !== '') parts.push(oneLine(s.detail, 80));
  if (s.source !== null) parts.push(`from ${s.source}`);
  return parts.join(', ');
}

function body(p: HandoffPacket, now: number, d: Detail): string {
  const lines: string[] = [];
  const { from } = p;
  lines.push(
    `Source: ${from.tool} session ${from.session}` +
      (from.branch === null ? '' : `, branch ${oneLine(from.branch, 40)}`),
  );
  lines.push(
    `Last activity: ${formatTime(p.lastAt)} (${age(p.lastAt, now)}), ${STATE_TEXT[p.state]}; ${chosenLine(p)}`,
  );
  lines.push(stopLine(p));
  if (p.firstAsk !== null) lines.push(`First ask: ${oneLine(p.firstAsk, d.askChars)}`);
  if (d.latestAsk && p.latestAsk !== null && p.latestAsk !== p.firstAsk)
    lines.push(`Latest ask: ${oneLine(p.latestAsk, d.askChars)}`);
  if (d.lastTest && p.lastTest !== null) {
    const t = p.lastTest;
    const result =
      t.exit === null
        ? 'exit code not recorded'
        : t.exit === 0
          ? 'passed (exit 0)'
          : `failed (exit ${String(t.exit)})`;
    lines.push(`Last test: ${oneLine(t.cmd, 100)}, ${result}, ${formatTime(t.at)}`);
  }
  if (p.uncommitted === null) lines.push('Uncommitted files: git not available');
  else if (p.uncommitted.length === 0) lines.push('Uncommitted files: none');
  else if (d.uncommitted > 0)
    lines.push(
      listLine(
        'Uncommitted files',
        p.uncommitted.map(
          (u) => `${pathText(u.path)} [${u.status.trim() === '' ? '?' : u.status.trim()}]`,
        ),
        d.uncommitted,
        p.uncommitted.length,
      ),
    );
  else lines.push(`Uncommitted files: ${String(p.uncommitted.length)}`);
  if (p.files.length > 0) {
    if (d.files > 0)
      lines.push(
        listLine(
          'Files edited',
          p.files.map(
            (f) => `${shown(f.path, from.cwd)}${f.edits > 1 ? ` x${String(f.edits)}` : ''}`,
          ),
          d.files,
          p.files.length,
        ),
      );
    else lines.push(`Files edited: ${String(p.files.length)}`);
  }
  if (p.commits === null) lines.push('Commits in this window: git not available');
  else if (p.commits.length > 0 && d.commits > 0)
    lines.push(
      listLine(
        'Commits in this window',
        p.commits.map((c) => `${c.sha.slice(0, 7)} ${oneLine(c.subject, 60)}`),
        d.commits,
        p.commits.length,
      ),
    );
  if (p.coverage.partial)
    lines.push('Partly synced: only the newest part of the transcript was read.');
  return lines.join('\n');
}

function wrap(text: string, o: RenderOptions): string {
  const all =
    o.extra === undefined || o.extra.length === 0 ? text : `${text}\n${o.extra.join('\n')}`;
  const masked = o.masker.mask(all);
  const lead = o.lead ?? LEAD[o.target];
  if (o.target === 'terminal') return masked;
  const fenced = fence(masked);
  return lead === null ? fenced : `${lead}\n${fenced}`;
}

/**
 * The packet as text. Holds to `budgetTokens` (at least {@link MIN_BUDGET}): the source,
 * activity and stop lines and the first ask are always there; the rest is trimmed in a
 * fixed order until it fits.
 */
export function renderHandoff(p: HandoffPacket, o: RenderOptions): string {
  const budget = Math.max(o.budgetTokens, MIN_BUDGET);
  const d: Detail = {
    commits: 5,
    files: 10,
    uncommitted: 10,
    askChars: 400,
    latestAsk: true,
    lastTest: true,
  };
  let out = wrap(body(p, o.now, d), o);
  for (const step of TRIM) {
    if (estimateTokens(out) <= budget) break;
    step(d);
    out = wrap(body(p, o.now, d), o);
  }
  return out;
}

export interface CandidatesOptions extends RenderOptions {
  /** `ambiguous`: no packet was built, and why. `list`: the user asked for the list. */
  why: 'ambiguous' | 'list' | 'none';
  /** The command that picks one: shown with a session id filled in. */
  pick: 'cli' | 'mcp';
}

/** The candidate sessions, one line each, with the way to pick one. */
export function renderCandidates(
  candidates: readonly HandoffCandidate[],
  o: CandidatesOptions,
): string {
  const lines: string[] = [];
  if (o.why === 'none') {
    lines.push('No earlier session in this project to hand off from.');
    const found = o.extra !== undefined && o.extra.length > 0 && o.target === 'hook';
    return wrap(
      lines.join('\n'),
      found ? { ...o, lead: 'Relaybook found open review findings in this project.' } : o,
    );
  }
  if (o.why === 'ambiguous')
    lines.push(
      'More than one earlier session in this project could be the one to continue, ' +
        'so no packet was built. Pick one:',
    );
  else lines.push('Earlier sessions in this project, newest first:');
  const budget = Math.max(o.budgetTokens, MIN_BUDGET);
  const rows = candidates.map((c) => {
    const ask = c.firstAsk === null ? '' : `, "${oneLine(c.firstAsk, 80)}"`;
    return `${c.tool} ${c.session}, ${formatTime(c.lastAt)} (${age(c.lastAt, o.now)}), ${c.state === 'idle' ? 'idle' : STATE_TEXT[c.state]}${ask}`;
  });
  const fix =
    o.pick === 'cli'
      ? 'Choose with: relaybook handoff --session <session id>'
      : 'Choose by calling relay_handoff again with the session id.';
  let keep = rows.length;
  for (;;) {
    const shownRows = rows.slice(0, keep);
    const more = rows.length - keep;
    const out = wrap(
      [...lines, ...shownRows, ...(more > 0 ? [`+${String(more)} more`] : []), fix].join('\n'),
      o,
    );
    if (estimateTokens(out) <= budget || keep <= 2) return out;
    keep--;
  }
}
