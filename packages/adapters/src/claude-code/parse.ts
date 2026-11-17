// Claude Code transcript lines to events. See VERIFIED.md for the format.
//
// Only `user` and `assistant` records are read. A tool call becomes its events when
// its result is in the same read, so the outcome (failed, exit code, edited file) is
// known; a call still waiting for its result holds the read back at its line.

import type { Line, ParseContext, ParseResult, RelayEvent } from '@relaybook/core';
import { canonicalPath, eventId, FAILED_SUFFIX, keyedEventId } from '@relaybook/core';
import { exitCodeOf, isTestCommand, MAX_COMMAND, summarize } from './summary.ts';

/** How long a tool call may wait for its result before it's recorded without one. */
export const HOLD_MS = 10 * 60_000;
/** Longest prompt or reply kept. */
export const MAX_TEXT = 200_000;

/** Record types seen in 2.1.318 that the adapter skips on purpose (VERIFIED.md). */
export const SKIPPED_TYPES: ReadonlySet<string> = new Set([
  'session-owner',
  'attachment',
  'api-request',
  'api-request-blob',
  'api-request-shape',
  'queue-operation',
  'last-prompt',
  'tools-used',
  'file-history-snapshot',
  'file-history-delta',
  'atis-latch',
  'cost-state',
  'summary',
  'system',
]);

const FILE_TOOLS: ReadonlySet<string> = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);

type Obj = Readonly<Record<string, unknown>>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const count = (v: unknown): number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : 0;

interface ToolResult {
  isError: boolean;
  text: string;
  detail: unknown;
}

interface Rec {
  offset: number;
  type: string;
  value: Obj;
}

function blocks(message: Obj): unknown[] {
  const c = message['content'];
  if (typeof c === 'string') return [{ type: 'text', text: c }];
  return Array.isArray(c) ? c : [];
}

function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((b) => (isObj(b) && b['type'] === 'text' ? (str(b['text']) ?? '') : ''))
    .join('\n');
}

function cap(text: string): string {
  return text.length <= MAX_TEXT ? text : text.slice(0, MAX_TEXT);
}

export function parseLines(lines: readonly Line[], ctx: ParseContext): ParseResult {
  const out: ParseResult = { events: [], holdFrom: null, bad: 0, skipped: 0, unknown: 0 };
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
    if (!isObj(value) || typeof value['type'] !== 'string') {
      out.bad++;
      continue;
    }
    const type = value['type'];
    if (type === 'user' || type === 'assistant') {
      if (!isObj(value['message'])) {
        out.bad++;
        continue;
      }
      recs.push({ offset: line.offset, type, value });
    } else if (SKIPPED_TYPES.has(type)) out.skipped++;
    else out.unknown++;
  }

  // Tool results in this read, by the id of the call they answer.
  const results = new Map<string, ToolResult>();
  for (const r of recs) {
    if (r.type !== 'user') continue;
    for (const b of blocks(r.value['message'] as Obj)) {
      if (!isObj(b) || b['type'] !== 'tool_result') continue;
      const id = str(b['tool_use_id']);
      if (id === null) continue;
      results.set(id, {
        isError: b['is_error'] === true,
        text: resultText(b['content']),
        detail: r.value['toolUseResult'],
      });
    }
  }

  // Hold the read at the first call without a result, unless the session moved on
  // past it (a later prompt) or the file has been quiet for HOLD_MS.
  const quiet = ctx.now - ctx.mtimeMs >= HOLD_MS;
  let cut = Infinity;
  if (!quiet) {
    for (let i = 0; i < recs.length && cut === Infinity; i++) {
      const r = recs[i];
      if (r?.type !== 'assistant') continue;
      for (const b of blocks(r.value['message'] as Obj)) {
        if (!isObj(b) || b['type'] !== 'tool_use') continue;
        const id = str(b['id']);
        if (id === null || results.has(id)) continue;
        const movedOn = recs.slice(i + 1).some((later) => isPrompt(later));
        if (!movedOn) {
          cut = r.offset;
          break;
        }
      }
    }
  }

  let started = ctx.startOffset > 0;
  const seenUsage = new Set<string>();
  const model = recs
    .map((r) => (r.type === 'assistant' ? str((r.value['message'] as Obj)['model']) : null))
    .find((m) => m !== null);

  for (const r of recs) {
    if (r.offset >= cut) break;
    const at = Date.parse(str(r.value['timestamp']) ?? '');
    if (!Number.isFinite(at) || at < 0) {
      out.bad++;
      continue;
    }
    const cwd = str(r.value['cwd']);
    const project = cwd === null ? null : ctx.project(cwd);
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
      at,
      maskVersion: 0,
    });

    if (!started) {
      started = true;
      out.events.push({
        ...base(),
        kind: 'session.start',
        cwd: cwd === null ? null : canonicalPath(cwd),
        model: model ?? null,
        branch: str(r.value['gitBranch']),
        parent: ctx.parent,
      });
    }

    const message = r.value['message'] as Obj;
    if (r.type === 'user') {
      const text: string[] = [];
      for (const b of blocks(message)) {
        if (!isObj(b)) continue;
        if (b['type'] === 'text') text.push(str(b['text']) ?? '');
        else if (b['type'] !== 'tool_result' && b['type'] !== 'image') out.unknown++;
      }
      const prompt = text.join('\n').trim();
      if (prompt !== '') out.events.push({ ...base(), kind: 'prompt', text: cap(prompt) });
      continue;
    }

    const reply: string[] = [];
    const calls: RelayEvent[] = [];
    for (const b of blocks(message)) {
      if (!isObj(b)) continue;
      switch (b['type']) {
        case 'text':
          reply.push(str(b['text']) ?? '');
          break;
        case 'thinking':
        case 'redacted_thinking':
          break;
        case 'tool_use':
          calls.push(...toolEvents(b, results, cwd, base));
          break;
        default:
          out.unknown++;
      }
    }
    const replyText = reply.join('\n').trim();
    if (replyText !== '') out.events.push({ ...base(), kind: 'reply', text: cap(replyText) });
    out.events.push(...calls);

    // Every record of one message repeats its usage; it's counted once, by message id.
    const usage = message['usage'];
    const messageId = str(message['id']);
    if (isObj(usage) && messageId !== null && !seenUsage.has(messageId)) {
      seenUsage.add(messageId);
      const b = base();
      out.events.push({
        ...b,
        id: keyedEventId(ctx.tool, ctx.session, `usage:${messageId}`),
        kind: 'usage',
        inputTokens:
          count(usage['input_tokens']) +
          count(usage['cache_creation_input_tokens']) +
          count(usage['cache_read_input_tokens']),
        outputTokens: count(usage['output_tokens']),
        costUsd: null,
      });
    }
  }

  if (cut !== Infinity) {
    // Never hold a file at its first line before its session start was written.
    out.holdFrom = started || ctx.startOffset > 0 ? cut : 0;
  }
  return out;
}

function isPrompt(r: Rec): boolean {
  if (r.type !== 'user') return false;
  return blocks(r.value['message'] as Obj).some(
    (b) => isObj(b) && b['type'] === 'text' && (str(b['text']) ?? '').trim() !== '',
  );
}

type Base = () => Pick<
  RelayEvent,
  'v' | 'id' | 'session' | 'tool' | 'project' | 'at' | 'maskVersion'
>;

function toolEvents(
  b: Obj,
  results: ReadonlyMap<string, ToolResult>,
  cwd: string | null,
  base: Base,
): RelayEvent[] {
  const name = str(b['name']) ?? 'unknown';
  const input = isObj(b['input']) ? b['input'] : {};
  const id = str(b['id']);
  const result = id === null ? undefined : results.get(id);
  const failed = result?.isError === true;
  const out: RelayEvent[] = [];
  out.push({
    ...base(),
    kind: 'tool.call',
    name,
    summary: summarize(name, input) + (failed ? FAILED_SUFFIX : ''),
  });

  if (name === 'Bash') {
    const cmd = str(input['command']) ?? '';
    // Claude Code records an exit code only when a command fails (VERIFIED.md).
    const detail = result?.detail;
    const exit = failed
      ? (exitCodeOf(result.text) ?? (typeof detail === 'string' ? exitCodeOf(detail) : null))
      : null;
    // A failed call without an exit code never reported running, as when the permission
    // check refused it: it stays a failed tool call, but isn't a command that ran.
    if (cmd !== '' && !(failed && exit === null)) {
      out.push({
        ...base(),
        kind: 'command',
        cmd: cmd.length <= MAX_COMMAND ? cmd : cmd.slice(0, MAX_COMMAND),
        exit,
        isTest: isTestCommand(cmd),
      });
    }
  }

  if (FILE_TOOLS.has(name) && result !== undefined && !failed && isObj(result.detail)) {
    // NotebookEdit names the file notebook_path, in its input and its result (VERIFIED.md).
    const filePath =
      str(result.detail['filePath']) ??
      str(input['file_path']) ??
      str(result.detail['notebook_path']) ??
      str(input['notebook_path']);
    if (filePath !== null && filePath !== '') {
      // A relative path is resolved against the session's folder, in that folder's flavor.
      out.push({
        ...base(),
        kind: 'file.edit',
        path: canonicalPath(filePath, cwd === null ? {} : { cwd }),
        op: result.detail['type'] === 'create' ? 'create' : 'edit',
        reverted: false,
      });
    }
  }
  return out;
}
