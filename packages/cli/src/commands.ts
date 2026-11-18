// sync, rebuild, search and status.

import type { FileHistory, Produced, SearchResult, Tool } from '@relaybook/core';
import {
  estimateTokens,
  fileHistory,
  HandoffError,
  listJournal,
  LockBusyError,
  META_LAST_SYNC,
  produceHandoff,
  rebuild,
  renderHandoff,
  search,
  Store,
  StoreError,
  sync,
} from '@relaybook/core';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { copyToClipboard } from './clipboard.ts';
import type { Context } from './context.ts';
import { currentProject } from './context.ts';
import { plural, projectLabel, shortSession, when } from './format.ts';
import { CliError, EXIT, printable, styleFor } from './io.ts';

export interface Output {
  /** The value printed for --json. */
  json: unknown;
  /** Lines for people. */
  text: string[];
  exit?: number;
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

function busy(err: unknown): never {
  if (err instanceof LockBusyError) {
    throw new CliError(
      'busy',
      'Another Relaybook command is writing to the data folder.',
      'Wait for it to finish, then run this again.',
      EXIT.busy,
    );
  }
  throw err;
}

/** Opens the index read-only, turning a missing or old index into a fix line. */
export function openIndex(ctx: Context): Store {
  try {
    return Store.open(ctx.home.index, { readOnly: true });
  } catch (err) {
    if (err instanceof StoreError) throw new CliError(err.code, err.message, err.fix);
    throw err;
  }
}

export function runSync(ctx: Context): Output {
  let report: ReturnType<typeof sync>;
  try {
    report = sync({
      home: ctx.home,
      adapters: ctx.adapters(),
      masker: ctx.masker,
      log: ctx.log,
      projects: ctx.projects,
      now: () => ctx.io.now(),
    });
  } catch (err) {
    busy(err);
  }
  const text: string[] = [];
  for (const [tool, r] of Object.entries(report.tools)) {
    const parts = [
      plural(r.files, 'file'),
      `${String(r.changed)} changed`,
      plural(r.events, 'new event'),
    ];
    if (r.dropped > 0) parts.push(`${plural(r.dropped, 'session')} kept off the record`);
    if (r.held > 0) parts.push(`${plural(r.held, 'file')} waiting for a tool result`);
    if (r.bad > 0) parts.push(plural(r.bad, 'bad line'));
    if (r.unknown > 0) parts.push(`${plural(r.unknown, 'unknown record')} skipped`);
    if (r.errors > 0) parts.push(plural(r.errors, 'error'));
    text.push(`${tool}: ${parts.join(', ')}`);
  }
  if (report.caughtUp > 0)
    text.push(`The index caught up ${plural(report.caughtUp, 'event')} from the journal.`);
  text.push(`Done in ${String(report.ms)} ms.`);
  const errors = Object.values(report.tools).reduce((n, r) => n + r.errors, 0);
  if (errors > 0) text.push('Some files could not be read. `relaybook status` shows the errors.');
  return { json: report, text };
}

export function runRebuild(ctx: Context): Output {
  let r: ReturnType<typeof rebuild>;
  try {
    r = rebuild(ctx.home, ctx.log);
  } catch (err) {
    busy(err);
  }
  const text = [
    `Rebuilt the index from the journal: ${plural(r.events, 'event')} in ${String(r.ms)} ms.`,
  ];
  if (r.bad > 0) text.push(`${plural(r.bad, 'journal line')} could not be read and were skipped.`);
  return { json: r, text };
}

export interface SearchArgs {
  query: string;
  all: boolean;
  tool?: string;
  since?: number;
  asof?: number;
  limit?: number;
}

export function runSearch(ctx: Context, a: SearchArgs): Output {
  const store = openIndex(ctx);
  let result: SearchResult;
  const project = currentProject(ctx);
  try {
    result = search(store, a.query, {
      project,
      allProjects: a.all,
      ...(a.tool === undefined ? {} : { tool: a.tool }),
      ...(a.since === undefined ? {} : { since: a.since }),
      ...(a.asof === undefined ? {} : { asof: a.asof }),
      ...(a.limit === undefined ? {} : { limit: a.limit }),
    });
  } finally {
    store.close();
  }
  const s = styleFor(ctx.io);
  const text: string[] = [];
  const scope = a.all ? 'any project' : 'this project';
  if (result.terms.length === 0) {
    text.push('The search has no words to look for.');
  } else if (!result.direct) {
    const missing =
      result.missing.length > 0
        ? `nothing in ${scope} has ${result.missing.map((t) => `"${t}"`).join(', ')}`
        : `nothing in ${scope} has all of the rarest words together`;
    text.push(s.yellow(`No direct match: ${missing}.`));
    if (result.hits.length > 0) text.push('Closest records:');
  }
  if (result.hits.length === 0 && result.terms.length > 0) {
    text.push(a.all ? 'No records found.' : 'No records found. Add --all to search every project.');
  }
  result.hits.forEach((h, i) => {
    text.push(
      `${s.bold(`${String(i + 1)}.`)} ${when(h.at)}  ${h.tool}  ${printable(projectLabel(h.project))}  ${shortSession(h.session)}`,
    );
    if (h.prompt !== '') text.push(`   ${printable(clip(h.prompt, 120))}`);
    text.push(`   ${s.dim(h.did)}`);
    if (h.snippet !== '') text.push(`   ${printable(h.snippet.replace(/\s+/g, ' '))}`);
    text.push(s.dim(`   ref ${h.ref}`));
  });
  return { json: { project, scope: a.all ? 'all' : 'project', ...result }, text };
}

function errorsInLastDay(logDir: string, now: number): number {
  let text: string;
  try {
    text = readFileSync(path.join(logDir, 'relaybook.log'), 'utf8');
  } catch {
    return 0;
  }
  let n = 0;
  for (const line of text.split('\n')) {
    if (!line.includes('"level":"error"')) continue;
    try {
      const v = JSON.parse(line) as { at?: unknown };
      const at = typeof v.at === 'string' ? Date.parse(v.at) : NaN;
      if (Number.isFinite(at) && now - at < 86_400_000) n++;
    } catch {
      // A torn line.
    }
  }
  return n;
}

export function runStatus(ctx: Context): Output {
  let journalFiles = 0;
  let journalBytes = 0;
  for (const j of listJournal(ctx.home.journal)) {
    journalFiles++;
    try {
      journalBytes += statSync(j.file).size;
    } catch {
      // Removed while listing.
    }
  }
  const errors = errorsInLastDay(ctx.home.logs, ctx.io.now());
  let index: ReturnType<Store['stats']> | null = null;
  let lastSync: number | null = null;
  let indexError: CliError | null = null;
  try {
    const store = openIndex(ctx);
    try {
      index = store.stats();
      const v = store.getMeta(META_LAST_SYNC);
      lastSync = v === null ? null : Number(v);
    } finally {
      store.close();
    }
  } catch (err) {
    if (!(err instanceof CliError)) throw err;
    indexError = err;
  }
  const text = [`Data folder: ${ctx.home.root}`];
  text.push(
    `Journal: ${plural(journalFiles, 'session')}, ${(journalBytes / 1_048_576).toFixed(1)} MB`,
  );
  if (index !== null) {
    const tools = Object.entries(index.byTool)
      .map(([t, n]) => `${t} ${String(n)}`)
      .join(', ');
    text.push(
      `Index: ${plural(index.sessions, 'session')} (${tools === '' ? 'none' : tools}), ${plural(index.passages, 'passage')}, ${plural(index.events, 'event')}, ${plural(index.files, 'file')}`,
    );
    text.push(`Last sync: ${lastSync === null ? 'never' : when(lastSync)}`);
    if (index.lastAt !== null) text.push(`Newest record: ${when(index.lastAt)}`);
  } else if (indexError !== null) {
    text.push(`Index: ${indexError.message} ${indexError.fix}`);
  }
  text.push(
    errors === 0
      ? 'Errors in the last day: none'
      : `Errors in the last day: ${String(errors)}. The log is ${path.join(ctx.home.logs, 'relaybook.log')}.`,
  );
  return {
    json: {
      home: ctx.home.root,
      journal: { sessions: journalFiles, bytes: journalBytes },
      index,
      indexError:
        indexError === null
          ? null
          : { code: indexError.code, message: indexError.message, fix: indexError.fix },
      lastSync,
      errorsLastDay: errors,
    },
    text,
  };
}

export interface HandoffArgs {
  session?: string;
  tool?: Tool;
  list: boolean;
  copy: boolean;
  budget: number;
}

/** The default size of a handoff printed or copied, in estimated tokens. */
export const HANDOFF_BUDGET = 1_500;
export const MAX_HANDOFF_BUDGET = 20_000;

export async function runHandoff(
  ctx: Context,
  a: HandoffArgs,
  copy: typeof copyToClipboard = copyToClipboard,
): Promise<Output> {
  const at = ctx.io.now();
  const o = {
    home: ctx.home,
    adapters: ctx.adapters(),
    masker: ctx.masker,
    cwd: ctx.io.cwd,
    now: () => at,
    projects: ctx.projects,
    target: 'terminal' as const,
    budgetTokens: a.budget,
    pick: 'cli' as const,
    ambiguityWindowMs: ctx.config.handoff.ambiguityMinutes * 60_000,
    list: a.list,
    ...(a.session === undefined ? {} : { session: a.session }),
    ...(a.tool === undefined ? {} : { tool: a.tool }),
  };
  let made: Produced;
  try {
    made = await produceHandoff(o);
  } catch (err) {
    if (err instanceof StoreError) throw new CliError(err.code, err.message, err.fix);
    if (err instanceof HandoffError) {
      const same =
        err.matches.length === 0
          ? ''
          : ` ${err.matches.map((m) => `${m.tool} ${m.session}`).join(', ')}.`;
      throw new CliError('session', `${err.message}${same}`, err.fix, EXIT.usage);
    }
    throw err;
  }
  const text = made.text.split('\n').map(printable);
  const json: Record<string, unknown> =
    made.status === 'list'
      ? { status: 'list', candidates: made.candidates }
      : made.status === 'chosen' && made.result.status === 'chosen'
        ? { status: 'chosen', packet: made.result.packet, candidates: made.result.candidates }
        : { status: made.status, candidates: made.result.candidates };
  if (!a.copy) return { json, text };
  if (made.status !== 'chosen' || made.result.status !== 'chosen') {
    text.push(
      'Nothing was copied: there is no packet to copy.',
      'Choose a session first: relaybook handoff --session <session id> --copy',
    );
    return { json: { ...json, copied: false }, text, exit: EXIT.usage };
  }
  const forClipboard = renderHandoff(made.result.packet, {
    target: 'clipboard',
    budgetTokens: a.budget,
    masker: ctx.masker,
    now: at,
  });
  const r = copy(forClipboard, { platform: process.platform, env: ctx.io.env });
  if (!r.ok)
    throw new CliError(
      'clipboard',
      r.reason === 'none'
        ? 'No clipboard tool was found.'
        : 'The clipboard tool did not accept the text.',
      r.reason === 'none'
        ? 'Install wl-copy, xclip or xsel, or run `relaybook handoff` without --copy and copy the text.'
        : 'Run `relaybook handoff` without --copy and copy the text yourself.',
    );
  text.push(
    `Copied to the clipboard with ${r.via} (about ${String(estimateTokens(forClipboard))} tokens).`,
  );
  return { json: { ...json, copied: true, via: r.via }, text };
}

export function runFile(ctx: Context, file: string, all: boolean): Output {
  const store = openIndex(ctx);
  let h: FileHistory;
  const project = currentProject(ctx);
  try {
    h = fileHistory(store, ctx.masker.mask(file), { project, allProjects: all });
  } finally {
    store.close();
  }
  const s = styleFor(ctx.io);
  const text: string[] = [];
  const scope = all ? 'any project' : 'this project';
  if (h.edits.length === 0) {
    text.push(`No edits of ${printable(h.query)} are on record in ${scope}.`);
    if (!all) text.push('Add --all to look in every project.');
  } else {
    text.push(
      s.bold(
        `${plural(h.edits.length, 'edit')} of ${printable(h.query)} in ${plural(h.sessions.length, 'session')}, newest first:`,
      ),
    );
    if (h.paths.length > 1) text.push(`Matching paths: ${h.paths.map(printable).join(', ')}`);
    for (const e of h.edits)
      text.push(
        `  ${when(e.at)}  ${e.tool}  ${shortSession(e.session)}  ${e.op}${e.reverted ? ' (reverted)' : ''}  ${printable(e.path)}${e.ref === null ? '' : s.dim(`  ref ${e.ref}`)}`,
      );
    if (h.commands.length > 0) {
      text.push('Commands in those sessions that name the file:');
      for (const c of h.commands)
        text.push(
          `  ${when(c.at)}  ${shortSession(c.session)}  ${c.exit === null ? 'exit ?' : `exit ${String(c.exit)}`}${c.isTest ? '  test' : ''}  ${printable(clip(c.cmd, 120))}`,
        );
    }
  }
  return { json: { project, scope: all ? 'all' : 'project', ...h }, text };
}
