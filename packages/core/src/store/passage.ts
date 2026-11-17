// Folding a session's events into passages. Pure, so the index and its tests share it.
//
// A passage starts at a prompt and takes every later event of the session up to the
// next prompt. Events before the first prompt start a passage of their own. The fold
// only depends on the order of a session's events, so reading the journal all at once
// (rebuild) or a few lines at a time (sync) gives the same passages.

import type { RelayEvent } from '../events.ts';

/** Body text kept per passage for search. Longer passages keep their start. */
export const MAX_BODY = 64_000;
/** The prompt kept as the passage's title line. */
export const MAX_PROMPT = 300;
/** Edited files listed per passage. */
export const MAX_FILES = 50;
/**
 * Appended by adapters to a tool call's summary when the tool reported a failure. A
 * passage counts failures from these only, so a failed command (a tool call and a
 * command event) counts once.
 */
export const FAILED_SUFFIX = ' (failed)';

export interface PassageState {
  /** The id of the passage's first event; stable across rebuilds. */
  ref: string;
  tool: string;
  session: string;
  project: string | null;
  firstAt: number;
  lastAt: number;
  firstSeq: number;
  prompt: string;
  body: string;
  files: string[];
  tools: number;
  commands: number;
  tests: number;
  failed: number;
}

function oneLine(text: string, max: number): string {
  const t = text.replace(/\s+/g, ' ').trim();
  return t.length <= max ? t : `${t.slice(0, max - 1)}…`;
}

function addBody(p: PassageState, text: string): void {
  if (text === '' || p.body.length >= MAX_BODY) return;
  const next = p.body === '' ? text : `${p.body}\n${text}`;
  p.body = next.length <= MAX_BODY ? next : next.slice(0, MAX_BODY);
}

export function startPassage(event: RelayEvent, seq: number): PassageState {
  return {
    ref: event.id,
    tool: event.tool,
    session: event.session,
    project: event.project,
    firstAt: event.at,
    lastAt: event.at,
    firstSeq: seq,
    prompt: event.kind === 'prompt' ? oneLine(event.text, MAX_PROMPT) : '',
    body: '',
    files: [],
    tools: 0,
    commands: 0,
    tests: 0,
    failed: 0,
  };
}

/** Kinds that describe the session rather than its work. They never start a passage. */
const META_KINDS: ReadonlySet<RelayEvent['kind']> = new Set(['session.start', 'usage', 'stop']);

/**
 * Adds one event to the session's open passage, or starts a new one. Returns the
 * passage the event went into, which is `open` unless the event was a prompt, or
 * null when there's no open passage and the event doesn't start one.
 */
export function fold(
  open: PassageState | null,
  event: RelayEvent,
  seq: number,
): PassageState | null {
  if (open === null && META_KINDS.has(event.kind)) return null;
  const p = open === null || event.kind === 'prompt' ? startPassage(event, seq) : open;
  p.lastAt = Math.max(p.lastAt, event.at);
  switch (event.kind) {
    case 'prompt':
    case 'reply':
      addBody(p, event.text);
      break;
    case 'tool.call':
      p.tools++;
      if (event.summary.endsWith(FAILED_SUFFIX)) p.failed++;
      addBody(p, event.summary);
      break;
    case 'file.edit':
      if (!p.files.includes(event.path) && p.files.length < MAX_FILES) p.files.push(event.path);
      break;
    case 'command':
      p.commands++;
      if (event.isTest) p.tests++;
      // A command is often in the tool call just before it; once is enough for search.
      if (!p.body.endsWith(event.cmd)) addBody(p, event.cmd);
      break;
    case 'session.start':
    case 'usage':
    case 'stop':
      break;
  }
  return p;
}

function baseName(p: string): string {
  const parts = p.split(/[\\/]/);
  return parts[parts.length - 1] ?? p;
}

/** The one-line "what it did" shown with a result. */
export function didLine(
  p: Pick<PassageState, 'files' | 'commands' | 'tests' | 'failed' | 'tools'>,
): string {
  const out: string[] = [];
  if (p.files.length > 0) {
    const names = p.files.slice(0, 3).map(baseName).join(', ');
    const more = p.files.length > 3 ? ` and ${String(p.files.length - 3)} more` : '';
    out.push(`edited ${names}${more}`);
  }
  if (p.commands > 0) {
    const tests = p.tests > 0 ? `, ${String(p.tests)} test${p.tests === 1 ? '' : 's'}` : '';
    out.push(`ran ${String(p.commands)} command${p.commands === 1 ? '' : 's'}${tests}`);
  }
  if (p.failed > 0) out.push(`${String(p.failed)} failed`);
  if (out.length === 0 && p.tools > 0)
    out.push(`${String(p.tools)} tool call${p.tools === 1 ? '' : 's'}`);
  return out.length === 0 ? 'conversation only' : out.join('; ');
}
