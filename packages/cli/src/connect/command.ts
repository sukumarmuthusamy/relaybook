// `relaybook connect <tool>` and `relaybook disconnect <tool>`: the text around the engine.
//
// Both print what they would do and write nothing unless `--write` is given.

import { canonicalPath, LockBusyError } from '@relaybook/core';
import { hookEntryPath, TOOL_TIMEOUT_S } from '@relaybook/hooks';
import { fileURLToPath } from 'node:url';
import type { Output } from '../commands.ts';
import type { Context } from '../context.ts';
import { CliError, EXIT, printable } from '../io.ts';
import type { ConnectTool, EntryPaths } from './entries.ts';
import { EVENTS } from './entries.ts';
import type { ApplyResult, ConnectContext, Plan } from './engine.ts';
import {
  applyConnect,
  applyDisconnect,
  ConnectFailure,
  planConnect,
  planDisconnect,
} from './engine.ts';
import type { ConnectFs } from './fs.ts';
import { realFs } from './fs.ts';
import { ConnectError } from './jsonfile.ts';

export const CONNECT_TOOLS = ['claude-code', 'codex'] as const;
export const isConnectTool = (v: string): v is ConnectTool =>
  (CONNECT_TOOLS as readonly string[]).includes(v);

/** Where the command line entry is: `bin.js` next to the built package, `bin.ts` from source. */
export function cliEntryPath(): string {
  return fileURLToPath(import.meta.url).replace(
    /connect[\\/]command\.(js|ts)$/,
    (_m, e: string) => `bin.${e}`,
  );
}

export function entryPaths(): EntryPaths {
  return { hook: hookEntryPath(), cli: cliEntryPath(), timeout: TOOL_TIMEOUT_S };
}

export interface ConnectOptions {
  write: boolean;
  /** For tests: the file operations, and the paths written into the config. */
  fs?: ConnectFs;
  paths?: EntryPaths;
}

function projectDirOf(ctx: Context): string {
  return ctx.projects.resolve(ctx.io.cwd).root ?? canonicalPath(ctx.io.cwd);
}

function describe(plan: Plan): string[] {
  const verb = plan.action === 'connect' ? 'Connect' : 'Disconnect';
  const lines = [`${verb} ${plan.tool} in ${printable(plan.projectDir)}`];
  for (const f of plan.files) {
    if (!f.changed) {
      lines.push(`  ${f.rel}: nothing to change`);
      continue;
    }
    lines.push(`  ${f.rel}: ${f.changes.join(', ')}`);
    for (const d of f.diff) lines.push(`    ${printable(d)}`);
  }
  for (const n of plan.notes) lines.push(n);
  return lines;
}

function afterNotes(tool: ConnectTool, plan: Plan): string[] {
  if (tool === 'claude-code')
    return [
      'Claude Code asks you to approve project hooks the first time it sees them.',
      `Hooks added: ${EVENTS[tool].join(', ')}.`,
    ];
  const lines = [
    'Codex runs project hooks only after you trust this project and review the hooks in Codex.',
    `Hooks added: ${EVENTS[tool].join(', ')}.`,
    'Checked with the Codex CLI: after the review, the hooks in this file ran. The Codex desktop app',
    'was not tested. Run /hooks in Codex again whenever connect changes this file, since an edited',
    'hook must be reviewed again. `relaybook handoff --copy` works without any of this.',
  ];
  if (plan.snippet !== null)
    lines.push(
      'To give Codex the MCP tools, add this to .codex/config.toml in the project (Relaybook does not edit TOML):',
      ...plan.snippet.map((l) => `    ${l}`),
    );
  return lines;
}

function failure(err: unknown): never {
  if (err instanceof LockBusyError)
    throw new CliError(
      'busy',
      'Another Relaybook command is writing to the data folder.',
      'Wait for it to finish, then run this again.',
      EXIT.busy,
    );
  if (err instanceof ConnectFailure) {
    const lines = err.report.map((r) => `  ${r.outcome}: ${r.file}`);
    for (const u of err.unrestored)
      lines.push(`  to restore: copy ${u.backup ?? '(no backup was made)'} over ${u.file}`);
    throw new CliError('connect', [err.message, ...lines].join('\n'), err.fix);
  }
  if (err instanceof ConnectError) throw new CliError('connect', err.message, err.fix);
  throw err;
}

function ctxOf(ctx: Context, o: ConnectOptions): ConnectContext {
  return {
    home: ctx.home,
    fs: o.fs ?? realFs,
    now: () => ctx.io.now(),
    paths: o.paths ?? entryPaths(),
  };
}

export function runConnect(ctx: Context, tool: ConnectTool, o: ConnectOptions): Output {
  const c = ctxOf(ctx, o);
  const dir = projectDirOf(ctx);
  try {
    const plan = planConnect(c, tool, dir);
    const json = {
      action: 'connect',
      tool,
      project: dir,
      written: false,
      files: plan.files.map((f) => ({ file: f.file, changed: f.changed, changes: f.changes })),
    };
    const text = describe(plan);
    if (!plan.changed) {
      text.push('Already connected. Nothing to do.');
      return { json: { ...json, status: 'already' }, text };
    }
    if (!o.write) {
      text.push('', 'Nothing was written. Add --write to make these changes.');
      return { json: { ...json, status: 'plan' }, text };
    }
    const r: ApplyResult = applyConnect(c, tool, dir);
    if (r.status === 'already') {
      text.push('Already connected. Nothing to do.');
      return { json: { ...json, status: 'already' }, text };
    }
    text.push('', `Connected ${tool}. Undo with: relaybook disconnect ${tool} --write`);
    text.push(...afterNotes(tool, plan));
    return { json: { ...json, written: true, status: 'connected', report: r.report }, text };
  } catch (err) {
    return failure(err);
  }
}

export function runDisconnect(ctx: Context, tool: ConnectTool, o: ConnectOptions): Output {
  const c = ctxOf(ctx, o);
  const dir = projectDirOf(ctx);
  try {
    const plan = planDisconnect(c, tool, dir);
    const json = {
      action: 'disconnect',
      tool,
      project: dir,
      written: false,
      files: plan.files.map((f) => ({ file: f.file, changed: f.changed, changes: f.changes })),
    };
    const text = describe(plan);
    if (plan.files.length === 0) return { json: { ...json, status: 'not-connected' }, text };
    if (!o.write) {
      text.push('', 'Nothing was written. Add --write to make these changes.');
      return { json: { ...json, status: 'plan' }, text };
    }
    const r = applyDisconnect(c, tool, dir);
    text.push('', `Disconnected ${tool}.`);
    return { json: { ...json, written: true, status: 'disconnected', report: r.report }, text };
  } catch (err) {
    return failure(err);
  }
}
