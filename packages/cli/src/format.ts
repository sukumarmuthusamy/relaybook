// Parsing times typed on the command line, and showing stored values briefly.

import { CliError, EXIT } from './io.ts';

const UNITS: Record<string, number> = {
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 7 * 86_400_000,
};

/**
 * `--since`: a span back from now (`30m`, `12h`, `7d`, `2w`), a date (`2026-10-01`, the
 * start of that day in UTC) or a date and time in ISO 8601.
 */
export function parseSince(value: string, now: number): number {
  const span = /^(\d{1,6})([mhdw])$/.exec(value);
  if (span?.[1] !== undefined && span[2] !== undefined) {
    return now - Number(span[1]) * (UNITS[span[2]] ?? 0);
  }
  return parseDate(value, 'since', false);
}

/** `--asof`: a date (the end of that day in UTC) or a date and time in ISO 8601. */
export function parseAsof(value: string): number {
  return parseDate(value, 'asof', true);
}

function parseDate(value: string, flag: string, endOfDay: boolean): number {
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (day !== null) {
    const t = Date.UTC(Number(day[1]), Number(day[2]) - 1, Number(day[3]));
    const back = new Date(t);
    if (back.getUTCDate() === Number(day[3]) && back.getUTCMonth() === Number(day[2]) - 1)
      return endOfDay ? t + 86_400_000 - 1 : t;
  } else if (/^\d{4}-\d{2}-\d{2}T/.test(value)) {
    const t = Date.parse(value);
    if (Number.isFinite(t)) return t;
  }
  throw new CliError(
    'usage',
    `--${flag} doesn't understand "${value}".`,
    `Use a date such as 2026-10-01${flag === 'since' ? ', or a span such as 7d or 12h' : ''}.`,
    EXIT.usage,
  );
}

/** A time as `2026-11-17 07:01` in UTC. */
export function when(ms: number): string {
  return new Date(ms).toISOString().slice(0, 16).replace('T', ' ');
}

/** A project id: a commit hash is shortened; a path is kept. */
export function projectLabel(project: string | null): string {
  if (project === null) return '(no project)';
  return /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(project) ? `repo ${project.slice(0, 8)}` : project;
}

export function shortSession(session: string): string {
  const agent = session.indexOf('.agent-');
  const head = session.slice(0, 8);
  return agent === -1 ? head : `${head} (subagent)`;
}

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${String(n)} ${n === 1 ? one : many}`;
}
