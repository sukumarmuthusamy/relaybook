// Plain-text views of search results, passages and file histories, for the model.

import type { FileHistory, PassageRecord, RelayEvent, SearchResult } from '@relaybook/core';

/** Longest text returned in one response. */
export const MAX_RESPONSE = 60_000;

const when = (ms: number): string => new Date(ms).toISOString().slice(0, 16).replace('T', ' ');

function project(p: string | null): string {
  if (p === null) return 'no project';
  return /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(p) ? `repo ${p.slice(0, 12)}` : p;
}

function cut(text: string, max = MAX_RESPONSE): string {
  return text.length <= max
    ? text
    : `${text.slice(0, max)}\n[cut: the rest is longer than this tool returns]`;
}

export function renderSearch(r: SearchResult): { header: string; body: string } {
  const header =
    r.terms.length === 0
      ? 'The query has no words to search for.'
      : r.hits.length === 0
        ? 'No records found.'
        : !r.direct
          ? `No direct match${r.missing.length > 0 ? `: no record has ${r.missing.map((t) => `"${t}"`).join(', ')}` : ''}. The closest ${String(r.hits.length)} record(s) follow.`
          : `${String(r.hits.length)} record(s) found.`;
  const body = r.hits
    .map((h, i) =>
      [
        `${String(i + 1)}. ${when(h.at)} | ${h.tool} | ${project(h.project)} | session ${h.session}`,
        h.prompt === '' ? null : `   prompt: ${h.prompt}`,
        `   did: ${h.did}`,
        h.snippet === '' ? null : `   match: ${h.snippet.replace(/\s+/g, ' ')}`,
        `   ref: ${h.ref}`,
      ]
        .filter((l) => l !== null)
        .join('\n'),
    )
    .join('\n');
  return { header, body: cut(body) };
}

function eventLine(e: RelayEvent): string {
  const t = when(e.at).slice(11);
  switch (e.kind) {
    case 'session.start':
      return `[${t}] session start: cwd ${e.cwd ?? '?'}, model ${e.model ?? '?'}, branch ${e.branch ?? '?'}${e.parent === null ? '' : `, started by ${e.parent}`}`;
    case 'prompt':
      return `[${t}] prompt:\n${e.text}`;
    case 'reply':
      return `[${t}] reply:\n${e.text}`;
    case 'tool.call':
      return `[${t}] tool ${e.name}: ${e.summary}`;
    case 'file.edit':
      return `[${t}] ${e.op} ${e.path}${e.reverted ? ' (reverted)' : ''}`;
    case 'command':
      return `[${t}] command${e.exit === null ? '' : ` (exit ${String(e.exit)})`}${e.isTest ? ' [test]' : ''}: ${e.cmd}`;
    case 'usage':
      return `[${t}] tokens: ${String(e.inputTokens ?? '?')} in, ${String(e.outputTokens ?? '?')} out`;
    case 'stop':
      return `[${t}] stopped: ${e.reason}${e.detail === null ? '' : ` (${e.detail})`}`;
  }
}

export function renderPassage(p: PassageRecord): { header: string; body: string } {
  // The header holds only Relaybook's own words; everything stored goes in the body.
  const header = `Record ${p.ref}, with ${String(p.events.length)} event(s).`;
  const first = `${when(p.at)} | ${p.tool} | ${project(p.project)} | session ${p.session} | ${p.did}`;
  return { header, body: cut([first, ...p.events.map(eventLine)].join('\n')) };
}

export function renderFile(f: FileHistory): { header: string; body: string } {
  if (f.edits.length === 0) return { header: `No edits of ${f.query} are on record.`, body: '' };
  const header = `${String(f.edits.length)} edit(s) of ${f.query} in ${String(f.sessions.length)} session(s).`;
  const lines: string[] = [];
  if (f.paths.length > 1) lines.push(`Matching paths: ${f.paths.join(', ')}`);
  lines.push('Edits, newest first:');
  for (const e of f.edits)
    lines.push(
      `- ${when(e.at)} | ${e.tool} | session ${e.session} | ${e.op} ${e.path}${e.ref === null ? '' : ` | ref ${e.ref}`}`,
    );
  if (f.commands.length > 0) {
    lines.push('Commands in those sessions that name the file:');
    for (const c of f.commands)
      lines.push(
        `- ${when(c.at)} | session ${c.session}${c.exit === null ? '' : ` | exit ${String(c.exit)}`}${c.isTest ? ' | test' : ''} | ${c.cmd}`,
      );
  }
  return { header, body: cut(lines.join('\n')) };
}
