// The event model, version 1.
//
// Every adapter turns its tool's records into these events. The journal stores them
// one per line, and the index is built from the journal. Events cross a trust
// boundary whenever they're read back from disk, so parseEvent() checks every field.

import { createHash } from 'node:crypto';

export const EVENT_VERSION = 1;

export const TOOLS = [
  'claude-code',
  'codex',
  'copilot-cli',
  'antigravity',
  'cursor',
  'gemini-cli',
  'copilot-vscode',
  'windsurf',
  'opencode',
  'cline',
  'chatgpt',
  'claude-web',
  'gemini-web',
  'manual',
] as const;
export type Tool = (typeof TOOLS)[number];

export const STOP_REASONS = ['limit', 'error', 'user', 'done', 'unknown'] as const;
export type StopReason = (typeof STOP_REASONS)[number];

export const FILE_OPS = ['create', 'edit', 'delete'] as const;
export type FileOp = (typeof FILE_OPS)[number];

export interface EventBase {
  v: 1;
  /** eventId() of where the event came from. Re-reading a source gives the same ids. */
  id: string;
  session: string;
  tool: Tool;
  /** The project id (see project.ts), or null when the source has no working folder. */
  project: string | null;
  /** Milliseconds since the epoch, UTC. */
  at: number;
  /** The masking rules version the text fields went through. */
  maskVersion: number;
}

export interface SessionStart extends EventBase {
  kind: 'session.start';
  cwd: string | null;
  model: string | null;
  branch: string | null;
  /** For a subagent session, the session that started it. */
  parent: string | null;
}
export interface Prompt extends EventBase {
  kind: 'prompt';
  text: string;
}
export interface Reply extends EventBase {
  kind: 'reply';
  text: string;
}
/** A tool call. Only a one-line summary; tool output is never stored. */
export interface ToolCall extends EventBase {
  kind: 'tool.call';
  name: string;
  summary: string;
}
export interface FileEdit extends EventBase {
  kind: 'file.edit';
  path: string;
  op: FileOp;
  reverted: boolean;
}
export interface Command extends EventBase {
  kind: 'command';
  cmd: string;
  /** Null when the tool doesn't record an exit code. */
  exit: number | null;
  isTest: boolean;
}
/** Token counts as the tool reported them. There's no cost estimate. */
export interface Usage extends EventBase {
  kind: 'usage';
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: null;
}
export interface Stop extends EventBase {
  kind: 'stop';
  reason: StopReason;
  detail: string | null;
  resetsAt: number | null;
  /**
   * Where the reason came from, such as `hook:Stop`: a short label, never free text.
   * Null when the source didn't say. Journal lines written before this field read as null.
   */
  source: string | null;
}

export type RelayEvent =
  SessionStart | Prompt | Reply | ToolCall | FileEdit | Command | Usage | Stop;
export type EventKind = RelayEvent['kind'];

export const EVENT_KINDS: readonly EventKind[] = [
  'session.start',
  'prompt',
  'reply',
  'tool.call',
  'file.edit',
  'command',
  'usage',
  'stop',
];

declare const maskedBrand: unique symbol;
/**
 * An event whose text fields went through the masker. Only `mask/` creates these, and
 * the journal accepts nothing else, so unmasked text can't reach disk by mistake.
 */
export type MaskedEvent = RelayEvent & { readonly [maskedBrand]: true };

/**
 * The stable id of an event: tool, session, the byte offset of the source line, and the
 * event's position among the events made from that line.
 */
export function eventId(tool: Tool, session: string, offset: number, ordinal: number): string {
  return createHash('sha256')
    .update(`${tool}\u0000${session}\u0000${String(offset)}\u0000${String(ordinal)}`)
    .digest('hex')
    .slice(0, 32);
}

/**
 * The stable id of an event that a source can record more than once, such as token
 * usage repeated on every record of one message: tool, session and the source's own key.
 */
export function keyedEventId(tool: Tool, session: string, key: string): string {
  return createHash('sha256')
    .update(`${tool}\u0000${session}\u0000key\u0000${key}`)
    .digest('hex')
    .slice(0, 32);
}

export function isTool(value: unknown): value is Tool {
  return typeof value === 'string' && (TOOLS as readonly string[]).includes(value);
}

type Fields = Record<string, unknown>;

const isObject = (v: unknown): v is Fields =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const isString = (v: unknown): v is string => typeof v === 'string';
const isNullableString = (v: unknown): v is string | null => v === null || typeof v === 'string';
const isCount = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const isNullableCount = (v: unknown): v is number | null => v === null || isCount(v);
const isNullableInt = (v: unknown): v is number | null => v === null || Number.isSafeInteger(v);

const ID = /^[0-9a-f]{32}$/;
/** A stop event's source label, such as `hook:Stop` or `codex:token_count`. */
export const STOP_SOURCE = /^[a-z][a-z0-9:._-]{0,63}$/i;

function baseOf(o: Fields): EventBase | null {
  const { v, id, session, tool, project, at, maskVersion } = o;
  if (v !== EVENT_VERSION) return null;
  if (!isString(id) || !ID.test(id)) return null;
  if (!isString(session) || session.length === 0) return null;
  if (!isTool(tool)) return null;
  if (!isNullableString(project)) return null;
  if (!isCount(at)) return null;
  if (!isCount(maskVersion)) return null;
  return { v: EVENT_VERSION, id, session, tool, project, at, maskVersion };
}

/**
 * Checks a value read from disk and returns a clean event with only the known fields,
 * or null. Unknown kinds and versions are rejected, not guessed at.
 */
export function parseEvent(value: unknown): RelayEvent | null {
  if (!isObject(value)) return null;
  const base = baseOf(value);
  if (base === null) return null;
  const o = value;
  switch (o['kind']) {
    case 'session.start': {
      const { cwd, model, branch, parent } = o;
      if (!isNullableString(cwd) || !isNullableString(model) || !isNullableString(branch))
        return null;
      if (!isNullableString(parent)) return null;
      return { ...base, kind: 'session.start', cwd, model, branch, parent };
    }
    case 'prompt':
    case 'reply': {
      const { text } = o;
      if (!isString(text)) return null;
      return o['kind'] === 'prompt'
        ? { ...base, kind: 'prompt', text }
        : { ...base, kind: 'reply', text };
    }
    case 'tool.call': {
      const { name, summary } = o;
      if (!isString(name) || !isString(summary)) return null;
      return { ...base, kind: 'tool.call', name, summary };
    }
    case 'file.edit': {
      const { path, op, reverted } = o;
      if (!isString(path) || typeof reverted !== 'boolean') return null;
      if (!(FILE_OPS as readonly unknown[]).includes(op)) return null;
      return { ...base, kind: 'file.edit', path, op: op as FileOp, reverted };
    }
    case 'command': {
      const { cmd, exit, isTest } = o;
      if (!isString(cmd) || !isNullableInt(exit) || typeof isTest !== 'boolean') return null;
      return { ...base, kind: 'command', cmd, exit, isTest };
    }
    case 'usage': {
      const { inputTokens, outputTokens, costUsd } = o;
      if (!isNullableCount(inputTokens) || !isNullableCount(outputTokens) || costUsd !== null)
        return null;
      return { ...base, kind: 'usage', inputTokens, outputTokens, costUsd: null };
    }
    case 'stop': {
      const { reason, detail, resetsAt } = o;
      const source = o['source'] ?? null;
      if (!(STOP_REASONS as readonly unknown[]).includes(reason)) return null;
      if (!isNullableString(detail) || !isNullableCount(resetsAt)) return null;
      if (!isNullableString(source) || (source !== null && !STOP_SOURCE.test(source))) return null;
      return { ...base, kind: 'stop', reason: reason as StopReason, detail, resetsAt, source };
    }
    default:
      return null;
  }
}

/**
 * Returns a copy of the event with every free-text field passed through `fn`: prompt and
 * reply text, summaries, commands, paths, and the project when it's a path. The masker
 * uses this, so a new text field only has to be added here.
 */
export function mapText<E extends RelayEvent>(event: E, fn: (text: string) => string): E {
  const n = (v: string | null): string | null => (v === null ? null : fn(v));
  const project = n(event.project);
  const e: RelayEvent = event;
  let out: RelayEvent;
  switch (e.kind) {
    case 'session.start':
      out = { ...e, project, cwd: n(e.cwd), model: n(e.model), branch: n(e.branch) };
      break;
    case 'prompt':
    case 'reply':
      out = { ...e, project, text: fn(e.text) };
      break;
    case 'tool.call':
      out = { ...e, project, name: fn(e.name), summary: fn(e.summary) };
      break;
    case 'file.edit':
      out = { ...e, project, path: fn(e.path) };
      break;
    case 'command':
      out = { ...e, project, cmd: fn(e.cmd) };
      break;
    case 'stop':
      out = { ...e, project, detail: n(e.detail), source: n(e.source) };
      break;
    case 'usage':
      out = { ...e, project };
      break;
  }
  return out as E;
}
