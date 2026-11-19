// Planning and writing a rules sync.
//
//  - A plan reads the source and every tool file, writes nothing and starts no process.
//  - A write takes `rules-sync/.lock` (never the data lock), plans again under it, backs up
//    every file it will change, records what it is about to do, then writes each file
//    through a temp file and a rename after a re-read of the file. The re-read narrows the
//    race with an editor; it is not an atomic compare-and-swap.
//  - If a write fails, the files already written are put back. If that fails too, the files
//    and their backups are named in a marker that `doctor` reports.

import type { Home } from '@relaybook/core';
import {
  canonicalPath,
  ensureDir,
  ensureHome,
  pathKey,
  withLock,
  writeFileAtomic,
} from '@relaybook/core';
import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { diffLines } from '../connect/diff.ts';
import type { ConnectFs } from '../connect/fs.ts';
import { ConnectError } from '../connect/jsonfile.ts';
import { holdsBlock, planTarget } from './classify.ts';
import type { Plan, State } from './classify.ts';
import { buildPull } from './pull.ts';
import type { PullResult } from './pull.ts';
import { caseVariant, TARGETS } from './registry.ts';
import type { TargetId } from './registry.ts';
import { renderFor } from './render.ts';
import {
  entryKind,
  folderNames,
  isInside,
  RULES_FOLDER,
  RulesError,
  SOURCE_NAME,
  SOURCE_REL,
} from './root.ts';
import { enabledTargets, parseSource, secretWarnings, unusedSections } from './source.ts';
import type { Enabled, ParsedSource } from './source.ts';
import { sha256 } from './text.ts';

export { RulesError } from './root.ts';

export interface RulesContext {
  home: Home;
  fs: ConnectFs;
  now: () => number;
  masker: { spans(text: string): { start: number; rule: string }[] };
}

export type Warning =
  | { kind: 'secret'; rule: string; line: number }
  | { kind: 'unused-section'; tool: TargetId; line: number }
  | { kind: 'disabled-block'; tool: TargetId; file: string };

export interface TargetReport {
  id: TargetId;
  rel: string;
  label: string;
  file: string;
  /** Listed in the front matter, so it is created when missing. */
  explicit: boolean;
  before: Buffer | null;
  plan: Plan;
  /** The whole-file change a sync would make, as diff lines. */
  diff: string[];
}

export interface RulesPlan {
  root: string;
  sourceFile: string;
  sourceBytes: Buffer;
  source: ParsedSource;
  enabled: Enabled[];
  targets: TargetReport[];
  warnings: Warning[];
}

/** Where Relaybook keeps its records for rules sync. */
export const rulesSyncDir = (home: Home): string => path.join(home.root, 'rules-sync');
const lockFile = (home: Home): string => path.join(rulesSyncDir(home), '.lock');
export const projectKey = (root: string): string =>
  sha256(pathKey(canonicalPath(root))).slice(0, 16);
export const pendingFile = (home: Home, key: string): string =>
  path.join(rulesSyncDir(home), `${key}.pending.json`);
export const failedFile = (home: Home, key: string): string =>
  path.join(rulesSyncDir(home), `${key}.failed.json`);
const backupDir = (home: Home, key: string): string =>
  path.join(rulesSyncDir(home), 'backups', key);

const MAX_KEPT_BACKUPS = 5;

const describeKind = (k: string): string =>
  k === 'symlink' || k === 'link'
    ? 'a link'
    : k === 'dir'
      ? 'a folder'
      : k === 'file'
        ? 'a file'
        : 'not a plain file';

/** A line diff of two texts. The last line break is left out, so it adds no empty line. */
export function textDiff(before: string, after: string): string[] {
  const trim = (t: string): string => t.replace(/\r?\n$/, '');
  return diffLines(trim(before), trim(after));
}

// -- planning -----------------------------------------------------------------------

/** Refuses a path that is not a plain file, or that resolves outside the project. */
function checkPlainFile(ctx: RulesContext, root: string, file: string, rel: string): void {
  const kind = ctx.fs.kind(file);
  if (kind !== 'file')
    throw new RulesError(
      `${rel} is ${describeKind(kind)}, so Relaybook did not touch it.`,
      `Replace ${file} with a regular file, or remove it, then run the command again.`,
    );
  if (!isInside(ctx.fs.realpath(root), ctx.fs.realpath(file)))
    throw new RulesError(
      `${rel} resolves to a place outside the project, so Relaybook did not touch it.`,
      `Replace ${file} with a regular file inside the project, then run the command again.`,
    );
}

function sourceProblem(
  issues: readonly { message: string; line: number | null; column: number | null; fix: string }[],
): RulesError {
  const lines = issues.slice(0, 5).map((i) => {
    const at =
      i.line === null
        ? ''
        : `line ${String(i.line)}${i.column === null ? '' : `, column ${String(i.column)}`}: `;
    return `  ${at}${i.message}`;
  });
  if (issues.length > 5) lines.push(`  (${String(issues.length - 5)} more)`);
  return new RulesError(
    `${SOURCE_REL} is not valid:\n${lines.join('\n')}`,
    issues[0]?.fix ?? `Edit ${SOURCE_REL}.`,
  );
}

/** Reads the source and every tool file, and works out what a sync would do to each. */
export function planRules(ctx: RulesContext, root: string): RulesPlan {
  const folder = path.join(root, RULES_FOLDER);
  const sourceFile = path.join(folder, SOURCE_NAME);
  const folderKind = ctx.fs.kind(folder);
  if (folderKind !== 'dir')
    throw new RulesError(
      folderKind === 'missing'
        ? `There is no ${SOURCE_REL} here.`
        : `${RULES_FOLDER} is ${describeKind(folderKind)}, so Relaybook did not use it.`,
      folderKind === 'missing'
        ? 'Run `relaybook rules init`.'
        : `Replace ${folder} with a real folder, or remove it, then run the command again.`,
    );
  if (ctx.fs.kind(sourceFile) === 'missing')
    throw new RulesError(`There is no ${SOURCE_REL} here.`, 'Run `relaybook rules init`.');
  checkPlainFile(ctx, root, sourceFile, SOURCE_REL);
  const sourceBytes = ctx.fs.read(sourceFile);
  if (sourceBytes === null)
    throw new RulesError(`There is no ${SOURCE_REL} here.`, 'Run `relaybook rules init`.');
  const parsed = parseSource(sourceBytes);
  if (!parsed.ok) throw sourceProblem(parsed.issues);
  const { source } = parsed;

  // Which tool files exist, and which of them Relaybook may not touch.
  const names = folderNames(root);
  const existing = new Set<TargetId>();
  const blocked = new Map<TargetId, RulesError>();
  for (const t of TARGETS) {
    const file = path.join(root, t.rel);
    if (!names.includes(t.rel)) {
      const variant = caseVariant(names, t.rel);
      if (variant !== null)
        blocked.set(
          t.id,
          new RulesError(
            `${variant} is spelt differently from ${t.rel}, so Relaybook did not touch it.`,
            `Rename it to ${t.rel} (or remove it), then run the command again.`,
          ),
        );
      continue;
    }
    try {
      checkPlainFile(ctx, root, file, t.rel);
      existing.add(t.id);
    } catch (err) {
      if (!(err instanceof RulesError)) throw err;
      blocked.set(t.id, err);
    }
  }
  const enabled = enabledTargets(source, existing);
  // A tool file in the way of an enabled tool stops the run. With no list in the front
  // matter every tool that has a file counts, so any file in the way stops it.
  for (const [id, err] of blocked)
    if (source.targets === null || enabled.some((e) => e.id === id)) throw err;

  const targets: TargetReport[] = enabled.map((e) => {
    const t = TARGETS.find((x) => x.id === e.id) ?? TARGETS[0];
    const file = path.join(root, t.rel);
    const before = ctx.fs.read(file);
    const plan = planTarget(before, renderFor(source, e.id));
    return {
      id: e.id,
      rel: t.rel,
      label: t.label,
      file,
      explicit: e.explicit,
      before,
      plan,
      diff:
        plan.proposed === null
          ? []
          : textDiff(before?.toString('utf8') ?? '', plan.proposed.toString('utf8')),
    };
  });

  const warnings: Warning[] = [];
  for (const s of secretWarnings(source.text, ctx.masker))
    warnings.push({ kind: 'secret', rule: s.rule, line: s.line });
  for (const s of unusedSections(source, enabled))
    warnings.push({ kind: 'unused-section', tool: s.id, line: s.line });
  for (const t of TARGETS) {
    if (enabled.some((e) => e.id === t.id) || !existing.has(t.id)) continue;
    const bytes = ctx.fs.read(path.join(root, t.rel));
    if (bytes !== null && holdsBlock(bytes) === 'block')
      warnings.push({ kind: 'disabled-block', tool: t.id, file: t.rel });
  }
  return { root, sourceFile, sourceBytes, source, enabled, targets, warnings };
}

// -- writing ------------------------------------------------------------------------

export interface WriteItem {
  file: string;
  rel: string;
  before: Buffer | null;
  after: Buffer;
  /** The write discards something (a hand edit, or a source change): keep the backup. */
  keepBackup: boolean;
}

export type Outcome = 'written' | 'restored' | 'removed' | 'restore-failed';
export interface Report {
  file: string;
  outcome: Outcome;
}

/** A write failed. `report` says what became of each file, `unrestored` what is still wrong. */
export class RulesFailure extends RulesError {
  readonly report: Report[];
  readonly unrestored: { file: string; backup: string | null }[];
  constructor(
    message: string,
    fix: string,
    report: Report[],
    unrestored: { file: string; backup: string | null }[],
  ) {
    super(message, fix);
    this.name = 'RulesFailure';
    this.report = report;
    this.unrestored = unrestored;
  }
}

export interface WriteResult {
  written: Report[];
  /** Backups kept because the write discarded something. */
  kept: string[];
}

function withRulesLock<T>(ctx: RulesContext, fn: () => T): T {
  ensureHome(ctx.home);
  ensureDir(rulesSyncDir(ctx.home));
  return withLock(lockFile(ctx.home), fn, { waitMs: 2000 });
}

/** An earlier write that did not finish, or that could not put a file back, is not run over. */
function refuseUnfinished(ctx: RulesContext, key: string): void {
  for (const f of [pendingFile(ctx.home, key), failedFile(ctx.home, key)])
    if (ctx.fs.kind(f) !== 'missing')
      throw new RulesError(
        'An earlier rules write did not finish, so Relaybook wrote nothing.',
        `Run \`relaybook doctor\` for the files to put back, then delete ${f}.`,
      );
}

function pruneKept(dir: string): void {
  try {
    const names = readdirSync(dir)
      .map((n) => ({ n, t: statSync(path.join(dir, n)).mtimeMs }))
      .sort((a, b) => a.t - b.t || a.n.localeCompare(b.n));
    for (const old of names.slice(0, Math.max(0, names.length - MAX_KEPT_BACKUPS)))
      rmSync(path.join(dir, old.n), { force: true });
  } catch {
    // A backup folder that can't be listed is left as it is.
  }
}

/** The items written, with backups first and a put-back on any failure. Call under the lock. */
function writeItems(ctx: RulesContext, root: string, items: readonly WriteItem[]): WriteResult {
  const key = projectKey(root);
  const dir = backupDir(ctx.home, key);
  const stamp = new Date(ctx.now()).toISOString().replace(/[:.]/g, '-');
  const backups = new Map<string, string>();
  const done: WriteItem[] = [];
  let pendingWritten = false;
  const tidy = (): void => {
    ctx.fs.rmdirIfEmpty(dir);
    ctx.fs.rmdirIfEmpty(path.join(rulesSyncDir(ctx.home), 'backups'));
  };
  try {
    // Backups first: nothing is written until every original is safely copied.
    for (const item of items) {
      if (item.before === null) continue;
      ensureDir(dir);
      let to = path.join(dir, `${path.basename(item.file)}.${stamp}`);
      for (let n = 1; ctx.fs.kind(to) !== 'missing'; n++)
        to = path.join(dir, `${path.basename(item.file)}.${stamp}-${String(n)}`);
      writeFileAtomic(to, item.before);
      const copy = ctx.fs.read(to);
      if (copy === null || sha256(copy) !== sha256(item.before))
        throw new ConnectError(
          `The backup of ${item.rel} did not match the file, so nothing was changed.`,
          'Check the disk and the folder permissions, then run the command again.',
        );
      backups.set(item.file, to);
    }
    // The intent, before the first file is touched.
    writeFileAtomic(
      pendingFile(ctx.home, key),
      `${JSON.stringify(
        {
          v: 1,
          at: ctx.now(),
          project: root,
          files: items.map((i) => ({
            file: i.file,
            backup: backups.get(i.file) ?? null,
            before: i.before === null ? null : sha256(i.before),
            after: sha256(i.after),
          })),
        },
        null,
        2,
      )}\n`,
    );
    pendingWritten = true;
    for (const item of items) {
      ctx.fs.write(item.file, item.after, item.before === null ? null : sha256(item.before));
      done.push(item);
    }
  } catch (err) {
    const report: Report[] = [];
    const unrestored: { file: string; backup: string | null }[] = [];
    for (const d of [...done].reverse()) {
      try {
        if (d.before === null) {
          ctx.fs.remove(d.file);
          report.push({ file: d.file, outcome: 'removed' });
        } else {
          ctx.fs.write(d.file, d.before, sha256(d.after));
          report.push({ file: d.file, outcome: 'restored' });
        }
      } catch {
        report.push({ file: d.file, outcome: 'restore-failed' });
        unrestored.push({ file: d.file, backup: backups.get(d.file) ?? null });
      }
    }
    if (unrestored.length === 0) {
      for (const b of backups.values()) ctx.fs.remove(b);
      tidy();
    } else {
      try {
        // Straight to disk, not through the file operations a test may be making fail.
        writeFileAtomic(
          failedFile(ctx.home, key),
          `${JSON.stringify({ v: 1, project: root, files: unrestored }, null, 2)}\n`,
        );
      } catch {
        // The message to the user names the files; the marker is only for `doctor`.
      }
    }
    if (pendingWritten) ctx.fs.remove(pendingFile(ctx.home, key));
    const why = err instanceof ConnectError ? err.message : 'A file could not be written.';
    throw new RulesFailure(
      `${why} Relaybook put the files back${unrestored.length > 0 ? ', except those listed below' : ''}.`,
      unrestored.length > 0
        ? 'Copy each backup over its file, as listed, then run `relaybook doctor`.'
        : 'Fix the problem named above and run the command again.',
      report,
      unrestored,
    );
  }
  ctx.fs.remove(pendingFile(ctx.home, key));
  const kept: string[] = [];
  for (const item of items) {
    const b = backups.get(item.file);
    if (b === undefined) continue;
    if (item.keepBackup) kept.push(b);
    else ctx.fs.remove(b);
  }
  if (kept.length > 0) {
    pruneKept(dir);
    // What the report names is what is still there.
    for (let i = kept.length - 1; i >= 0; i--)
      if (ctx.fs.kind(kept[i] ?? '') === 'missing') kept.splice(i, 1);
  }
  tidy();
  return { written: items.map((i) => ({ file: i.file, outcome: 'written' as const })), kept };
}

// -- sync ---------------------------------------------------------------------------

export interface SyncOptions {
  force: boolean;
  /** Only this tool. */
  only: TargetId | null;
}

export interface SyncResult {
  plan: RulesPlan;
  /** What was done to each selected tool file. */
  results: { id: TargetId; state: State; action: 'written' | 'unchanged' | 'refused' }[];
  write: WriteResult;
}

/** Whether a state is written by a sync, and whether it needs --force first. */
export function writable(state: State, force: boolean): boolean {
  return (
    state === 'create' ||
    state === 'append' ||
    state === 'stale' ||
    (state === 'hand-edited' && force)
  );
}

export function applySync(ctx: RulesContext, root: string, o: SyncOptions): SyncResult {
  return withRulesLock(ctx, () => {
    // Worked out again under the lock, so what is written is what was just read.
    const plan = planRules(ctx, root);
    const selected = plan.targets.filter((t) => o.only === null || t.id === o.only);
    const items: WriteItem[] = [];
    const results: SyncResult['results'] = [];
    for (const t of selected) {
      const state = t.plan.state;
      if (writable(state, o.force) && t.plan.proposed !== null) {
        items.push({
          file: t.file,
          rel: t.rel,
          before: t.before,
          after: t.plan.proposed,
          keepBackup: state === 'hand-edited',
        });
        results.push({ id: t.id, state, action: 'written' });
      } else
        results.push({
          id: t.id,
          state,
          action: state === 'in-sync' ? 'unchanged' : 'refused',
        });
    }
    if (items.length === 0) return { plan, results, write: { written: [], kept: [] } };
    refuseUnfinished(ctx, projectKey(root));
    return { plan, results, write: writeItems(ctx, root, items) };
  });
}

// -- pull ---------------------------------------------------------------------------

export interface PullPlan {
  plan: RulesPlan;
  target: TargetReport;
  pull: PullResult;
  /** The force flag was needed: the source had changed since that sync. */
  discardsSource: boolean;
  diff: string[];
}

export function planPull(ctx: RulesContext, root: string, id: TargetId, force: boolean): PullPlan {
  const plan = planRules(ctx, root);
  const target = plan.targets.find((t) => t.id === id);
  if (target === undefined)
    throw new RulesError(
      `${id} is not an enabled tool in this project.`,
      `Enabled: ${plan.targets.map((t) => t.id).join(', ') || 'none'}. List the tool in the front matter of ${SOURCE_REL}.`,
    );
  const input = {
    source: plan.sourceBytes,
    target: target.before ?? Buffer.alloc(0),
    id,
  };
  let pull = buildPull({ ...input, force: false });
  let discardsSource = false;
  if (!pull.ok && pull.overridable && force) {
    pull = buildPull({ ...input, force: true });
    discardsSource = true;
  }
  return {
    plan,
    target,
    pull,
    discardsSource,
    diff: pull.ok ? textDiff(plan.sourceBytes.toString('utf8'), pull.content.toString('utf8')) : [],
  };
}

export function applyPull(
  ctx: RulesContext,
  root: string,
  id: TargetId,
  force: boolean,
): { pull: PullPlan; write: WriteResult } {
  return withRulesLock(ctx, () => {
    const pull = planPull(ctx, root, id, force);
    if (!pull.pull.ok) return { pull, write: { written: [], kept: [] } };
    refuseUnfinished(ctx, projectKey(root));
    const write = writeItems(ctx, root, [
      {
        file: pull.plan.sourceFile,
        rel: SOURCE_REL,
        before: pull.plan.sourceBytes,
        after: pull.pull.content,
        keepBackup: pull.discardsSource,
      },
    ]);
    return { pull, write };
  });
}

// -- init ---------------------------------------------------------------------------

export function starterSource(ids: readonly TargetId[]): string {
  return [
    '---',
    `targets: [${ids.join(', ')}]`,
    '---',
    '# Project rules',
    '',
    'Write the rules every coding tool should follow in this project. Relaybook copies this',
    'text into each tool’s rules file, between two marker lines, and never changes anything',
    'outside them.',
    '',
    'Edit this file, then run `relaybook rules sync --write`.',
    '',
  ].join('\n');
}

/** Creates `.relaybook/rules.md` and nothing else. Refuses if it is already there. */
export function initRules(root: string, ids: readonly TargetId[]): string {
  const folder = path.join(root, RULES_FOLDER);
  const file = path.join(folder, SOURCE_NAME);
  const folderKind = entryKind(folder);
  if (folderKind !== 'missing' && folderKind !== 'dir')
    throw new RulesError(
      `${RULES_FOLDER} is ${describeKind(folderKind)}, so Relaybook did not use it.`,
      `Replace ${folder} with a real folder, or remove it, then run the command again.`,
    );
  if (entryKind(file) !== 'missing')
    throw new RulesError(
      `${SOURCE_REL} already exists, so Relaybook left it as it is.`,
      'Edit it, then run `relaybook rules sync`.',
    );
  if (folderKind === 'missing') mkdirSync(folder);
  // Exclusive: if the file appears between the check and here, nothing is overwritten.
  writeFileSync(file, starterSource(ids), { flag: 'wx' });
  return file;
}
