// Parsing times typed on the command line, and showing stored values briefly.

import { parseTime } from '@relaybook/core';
import { CliError, EXIT } from './io.ts';

/**
 * `--since`: a span back from now (`30m`, `12h`, `7d`, `2w`), a date (`2026-10-01`, the
 * start of that day in UTC) or a date and time in ISO 8601.
 */
export function parseSince(value: string, now: number): number {
  return parseTime(value, now) ?? refuse(value, 'since');
}

/** `--asof`: a date (the end of that day in UTC) or a date and time in ISO 8601. */
export function parseAsof(value: string): number {
  // A span means nothing here, so it's refused like any other unknown value.
  const t = /^\d+[mhdw]$/.test(value) ? null : parseTime(value, 0, true);
  return t ?? refuse(value, 'asof');
}

function refuse(value: string, flag: string): never {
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
