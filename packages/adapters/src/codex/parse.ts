// Codex rollout lines to events. See VERIFIED.md for the format.
//
// Prompts come from user messages that Codex labels as typed by the user, and nothing
// else: injected instructions, the environment context and text a hook added carry
// other labels and are never stored. Replies, commands and edits come from the typed
// `item_completed` records, which hold the outcome (exit code, status, edited paths).
// Tool output, base instructions, reasoning and the tool catalog are never read.

import type { Line, ParseContext, ParseResult, RelayEvent } from '@relaybook/core';
import { canonicalPath, eventId, FAILED_SUFFIX } from '@relaybook/core';
import { isTestCommand, MAX_COMMAND, oneLine } from '../claude-code/summary.ts';

/** Longest prompt or reply kept. */
export const MAX_TEXT = 200_000;
/** How long a session start waits for the first turn's settings while the file is written. */
export const HOLD_MS = 10 * 60_000;

/** The label Codex gives text the user typed. */
export const USER_TEXT = 'user.text';

/** Record types seen in 0.169.0-alpha.11.1 that hold nothing the adapter reads. */
export const SKIPPED_TYPES: ReadonlySet<string> = new Set(['world_state', 'token_usage_record']);
/** `response_item` payload types read elsewhere (from items) or never read. */
export const SKIPPED_RESPONSE_ITEMS: ReadonlySet<string> = new Set([
  'custom_tool_call',
  'custom_tool_call_output',
  'function_call',
  'function_call_output',
  'additional_tools',
  'reasoning',
]);
/** `event_msg` payload types that hold nothing the adapter reads. */
export const SKIPPED_EVENTS: ReadonlySet<string> = new Set([
  'task_started',
  'task_complete',
  'thread_settings_applied',
]);
/** `item_completed` item types that hold nothing the adapter reads. */
export const SKIPPED_ITEMS: ReadonlySet<string> = new Set(['UserMessage']);

type Obj = Readonly<Record<string, unknown>>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const count = (v: unknown): number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : 0;

function cap(text: string): string {
  return text.length <= MAX_TEXT ? text : text.slice(0, MAX_TEXT);
}

/** The text parts of a content array: `input_text`, `output_text`, `text` or `Text`. */
function contentText(content: unknown): string {
  if (!Array.isArray(content)) return '';
  return content
    .map((c) => (isObj(c) && /^(input_|output_)?text$/i.test(str(c['type']) ?? '') ? c : null))
    .map((c) => (c === null ? '' : (str(c['text']) ?? '')))
    .filter((t) => t !== '')
    .join('\n');
}

/** A user message's labels; null when Codex didn't label it. */
function kinds(payload: Obj): string[] | null {
  const meta = payload['internal_chat_message_metadata_passthrough'];
  if (!isObj(meta) || !Array.isArray(meta['content_item_kinds'])) return null;
  const out = meta['content_item_kinds'].filter((k): k is string => typeof k === 'string');
  return out.length === meta['content_item_kinds'].length ? out : null;
}

/** A `file:///C:/x` URI or a plain path as a path; null for anything else. */
function cwdOf(v: unknown): string | null {
  const s = str(v);
  if (s === null || s === '') return null;
  if (!s.startsWith('file://')) return s;
  try {
    const u = new URL(s);
    const p = decodeURIComponent(u.pathname);
    return /^\/[A-Za-z]:\//.test(p) ? p.slice(1).replace(/\//g, '\\') : p;
  } catch {
    return null;
  }
}

/** The command a model ran: the parsed command, or the last argument of the argv. */
function commandOf(item: Obj): string {
  const parsed = item['parsed_cmd'];
  if (Array.isArray(parsed)) {
    const parts = parsed
      .map((p) => (isObj(p) ? (str(p['cmd']) ?? '') : ''))
      .filter((p) => p !== '');
    if (parts.length > 0) return parts.join(' && ');
  }
  const argv = item['command'];
  if (Array.isArray(argv)) return str(argv.at(-1)) ?? '';
  return str(argv) ?? '';
}

const FILE_OPS: Readonly<Record<string, 'create' | 'edit' | 'delete'>> = {
  add: 'create',
  update: 'edit',
  delete: 'delete',
};

export function parseRollout(lines: readonly Line[], ctx: ParseContext): ParseResult {
  const out: ParseResult = { events: [], holdFrom: null, bad: 0, skipped: 0, unknown: 0 };

  interface Rec {
    offset: number;
    at: number;
    type: string;
    payload: Obj;
  }
  const recs: Rec[] = [];
  for (const line of lines) {
    if (line.text.trim() === '') continue;
    let value: unknown;
    try {
      value = JSON.parse(line.text);
    } catch {
      out.bad++;
      continue;
    }
    if (!isObj(value) || typeof value['type'] !== 'string' || !isObj(value['payload'])) {
      out.bad++;
      continue;
    }
    const at = Date.parse(str(value['timestamp']) ?? '');
    if (!Number.isFinite(at) || at < 0) {
      out.bad++;
      continue;
    }
    recs.push({ offset: line.offset, at, type: value['type'], payload: value['payload'] });
  }

  // The model comes from the first turn's settings, which follow the session record.
  // While the file is being written, a read that has the session record but not those
  // settings yet waits for them, so the session start isn't written without its model.
  const model =
    recs
      .map((r) => (r.type === 'turn_context' ? str(r.payload['model']) : null))
      .find((m) => m !== null) ?? null;
  const startAt = recs.find(
    (r) => r.type === 'session_meta' && str(r.payload['id']) === ctx.session,
  )?.offset;
  if (startAt !== undefined && model === null && ctx.now - ctx.mtimeMs < HOLD_MS) {
    out.holdFrom = startAt;
    recs.splice(recs.findIndex((r) => r.offset === startAt));
  }
  let project: string | null = ctx.known?.project ?? null;
  let cwd: string | null = null;

  for (const r of recs) {
    let ordinal = 0;
    const base = (): Pick<
      RelayEvent,
      'v' | 'id' | 'session' | 'tool' | 'project' | 'at' | 'maskVersion'
    > => ({
      v: 1,
      id: eventId(ctx.tool, ctx.session, r.offset, ordinal++),
      session: ctx.session,
      tool: ctx.tool,
      project,
      at: r.at,
      maskVersion: 0,
    });
    const p = r.payload;
    const setCwd = (v: unknown): void => {
      const c = cwdOf(v);
      if (c === null) return;
      cwd = canonicalPath(c);
      project = ctx.project(c);
    };

    switch (r.type) {
      case 'session_meta': {
        if (str(p['id']) !== ctx.session) {
          // Another session's record in this file: nothing in it is trusted.
          out.bad++;
          break;
        }
        setCwd(p['cwd']);
        const git = isObj(p['git']) ? p['git'] : {};
        out.events.push({
          ...base(),
          kind: 'session.start',
          cwd,
          model,
          branch: str(git['branch']),
          parent: ctx.parent,
        });
        break;
      }
      case 'turn_context':
        setCwd(p['cwd']);
        break;
      case 'response_item':
        responseItem(p, base, out);
        break;
      case 'event_msg':
        eventMsg(p, base, out, cwd);
        break;
      default:
        if (SKIPPED_TYPES.has(r.type)) out.skipped++;
        else out.unknown++;
    }
  }
  return out;
}

type Base = () => Pick<
  RelayEvent,
  'v' | 'id' | 'session' | 'tool' | 'project' | 'at' | 'maskVersion'
>;

function responseItem(p: Obj, base: Base, out: ParseResult): void {
  const type = str(p['type']) ?? '';
  if (type !== 'message') {
    if (SKIPPED_RESPONSE_ITEMS.has(type)) out.skipped++;
    else out.unknown++;
    return;
  }
  // Only a user message labelled as typed by the user is a prompt. Replies come from
  // the agent's items, so assistant messages here would count twice.
  const k = kinds(p);
  if (p['role'] !== 'user' || k === null || k.length === 0 || k.some((x) => x !== USER_TEXT)) {
    out.skipped++;
    return;
  }
  const text = contentText(p['content']).trim();
  if (text !== '') out.events.push({ ...base(), kind: 'prompt', text: cap(text) });
}

function eventMsg(p: Obj, base: Base, out: ParseResult, cwd: string | null): void {
  const type = str(p['type']) ?? '';
  if (type === 'token_count') {
    const info = isObj(p['info']) ? p['info'] : null;
    const last = info !== null && isObj(info['last_token_usage']) ? info['last_token_usage'] : null;
    if (last === null) {
      out.skipped++;
      return;
    }
    out.events.push({
      ...base(),
      kind: 'usage',
      inputTokens: count(last['input_tokens']),
      outputTokens: count(last['output_tokens']),
      costUsd: null,
    });
    return;
  }
  if (type !== 'item_completed') {
    if (SKIPPED_EVENTS.has(type)) out.skipped++;
    else out.unknown++;
    return;
  }
  const item = isObj(p['item']) ? p['item'] : null;
  const itemType = item === null ? '' : (str(item['type']) ?? '');
  if (item === null) {
    out.bad++;
    return;
  }
  switch (itemType) {
    case 'AgentMessage': {
      if (item['phase'] !== 'final_answer') {
        out.skipped++;
        return;
      }
      const text = contentText(item['content']).trim();
      if (text !== '') out.events.push({ ...base(), kind: 'reply', text: cap(text) });
      return;
    }
    case 'CommandExecution': {
      const cmd = commandOf(item);
      if (cmd === '') {
        out.bad++;
        return;
      }
      const code = item['exit_code'];
      const exit = typeof code === 'number' && Number.isSafeInteger(code) ? code : null;
      const failed = item['status'] === 'failed' || (exit !== null && exit !== 0);
      out.events.push({
        ...base(),
        kind: 'tool.call',
        name: 'exec_command',
        summary: oneLine(`$ ${cmd}`) + (failed ? FAILED_SUFFIX : ''),
      });
      out.events.push({
        ...base(),
        kind: 'command',
        cmd: cmd.length <= MAX_COMMAND ? cmd : cmd.slice(0, MAX_COMMAND),
        exit,
        isTest: isTestCommand(cmd),
      });
      return;
    }
    case 'FileChange': {
      const changes = isObj(item['changes']) ? item['changes'] : {};
      const paths = Object.keys(changes);
      const failed = item['status'] !== 'completed';
      out.events.push({
        ...base(),
        kind: 'tool.call',
        name: 'apply_patch',
        summary: oneLine(`edit ${paths.join(', ')}`) + (failed ? FAILED_SUFFIX : ''),
      });
      if (failed) return;
      for (const file of paths) {
        const change = changes[file];
        const op = isObj(change) ? FILE_OPS[str(change['type']) ?? ''] : undefined;
        if (op === undefined) {
          out.unknown++;
          continue;
        }
        out.events.push({
          ...base(),
          kind: 'file.edit',
          path: canonicalPath(file, cwd === null ? {} : { cwd }),
          op,
          reverted: false,
        });
      }
      return;
    }
    default:
      if (SKIPPED_ITEMS.has(itemType)) out.skipped++;
      else out.unknown++;
  }
}
