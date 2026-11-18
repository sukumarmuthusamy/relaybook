// connect and disconnect: plan, then (only with --write) apply, and always reversible.
//
//  - Project scope only: the files are inside the project folder, found from the git root.
//  - A plan is worked out for every file before any file is touched. With nothing to change,
//    nothing is written, backed up or recorded.
//  - Each file is written through a temp file and a rename, after a check that it is still
//    what the plan was made from. If any step fails, the files already written are put back
//    and the manifest is not written; a restore that fails too is named, with its backup.
//  - Only Relaybook's entries are added or removed. Every other key stays as it was.
//  - A manifest per project and tool records what was done, so `disconnect` can undo exactly
//    that: byte for byte when the file is as Relaybook left it, entry by entry when the user
//    has edited it since.

import type { Home } from '@relaybook/core';
import {
  canonicalPath,
  ensureDir,
  ensureHome,
  pathKey,
  withLock,
  writeFileAtomic,
} from '@relaybook/core';
import path from 'node:path';
import { diffLines } from './diff.ts';
import type { ConnectTool, EntryPaths, FileKind } from './entries.ts';
import { codexMcpSnippet, connectEdit, disconnectEdit, FILES } from './entries.ts';
import type { ConnectFs } from './fs.ts';
import { ConnectError, DEFAULT_STYLE, parseJsonFile, serializeJson, sha256 } from './jsonfile.ts';

export interface ConnectContext {
  home: Home;
  fs: ConnectFs;
  now: () => number;
  paths: EntryPaths;
}

export interface FilePlan {
  rel: string;
  file: string;
  kind: FileKind;
  /** What the file holds now, or null when it isn't there. */
  before: Buffer | null;
  beforeHash: string | null;
  /** What it will hold, or null when the file is to be deleted. */
  after: Buffer | null;
  afterHash: string | null;
  changed: boolean;
  /** Entries added, updated or removed. */
  changes: string[];
  created: string[];
  diff: string[];
  /** Disconnect only: put back the backup rather than edit. */
  restore: boolean;
}

export interface Plan {
  action: 'connect' | 'disconnect';
  tool: ConnectTool;
  projectDir: string;
  files: FilePlan[];
  changed: boolean;
  /** Text for the user to add by hand (Codex's MCP server), when there is some. */
  snippet: string[] | null;
  notes: string[];
}

interface ManifestFile {
  rel: string;
  existed: boolean;
  hashBefore: string | null;
  hashAfter: string;
  backup: string | null;
  entries: string[];
  created: string[];
  dirsCreated: string[];
  approved: boolean;
}
interface Manifest {
  v: 1;
  tool: ConnectTool;
  project: string;
  at: number;
  files: ManifestFile[];
}

export type Outcome = 'written' | 'restored' | 'removed' | 'unchanged' | 'restore-failed';
export interface Report {
  file: string;
  outcome: Outcome;
}

/** A step failed. `report` says what became of each file, and `unrestored` what is still wrong. */
export class ConnectFailure extends ConnectError {
  readonly report: Report[];
  readonly unrestored: { file: string; backup: string | null }[];
  constructor(
    message: string,
    fix: string,
    report: Report[],
    unrestored: { file: string; backup: string | null }[],
  ) {
    super(message, fix);
    this.name = 'ConnectFailure';
    this.report = report;
    this.unrestored = unrestored;
  }
}

// -- places -------------------------------------------------------------------------

const projectKey = (projectDir: string): string =>
  sha256(pathKey(canonicalPath(projectDir))).slice(0, 16);
const connectDir = (home: Home): string => path.join(home.root, 'connect');
const manifestPath = (home: Home, key: string, tool: ConnectTool): string =>
  path.join(connectDir(home), `${key}.${tool}.json`);
const failedPath = (home: Home, key: string, tool: ConnectTool): string =>
  path.join(connectDir(home), `${key}.${tool}.failed.json`);
const backupDir = (home: Home, key: string): string => path.join(connectDir(home), 'backups', key);

export const manifestFile = manifestPath;
export const failedMarker = failedPath;

function loadManifest(ctx: ConnectContext, key: string, tool: ConnectTool): Manifest | null {
  const bytes = ctx.fs.read(manifestPath(ctx.home, key, tool));
  if (bytes === null) return null;
  try {
    const v = JSON.parse(bytes.toString('utf8')) as Partial<Manifest> | null;
    if (v?.v !== 1 || v.tool !== tool || !Array.isArray(v.files)) throw new Error('shape');
    return v as Manifest;
  } catch {
    throw new ConnectError(
      'Relaybook’s record of what it connected is damaged.',
      `Delete ${manifestPath(ctx.home, key, tool)} and run \`relaybook connect ${tool}\` again; ` +
        'Relaybook will find its own entries by their shape.',
    );
  }
}

/** Refuses a target that is a link or a folder, or that would land outside the project. */
function checkTarget(ctx: ConnectContext, projectDir: string, file: string): void {
  const k = ctx.fs.kind(file);
  const name = path.basename(file);
  if (k === 'symlink' || k === 'dir')
    throw new ConnectError(
      `${name} is ${k === 'symlink' ? 'a link' : 'a folder'}, so Relaybook did not touch it.`,
      `Replace ${file} with a regular file, or remove it, then run the command again.`,
    );
  const parent = path.dirname(file);
  if (parent !== projectDir && ctx.fs.kind(parent) !== 'missing') {
    if (ctx.fs.kind(parent) === 'symlink')
      throw new ConnectError(
        `${path.basename(parent)} is a link, so Relaybook did not write inside it.`,
        'Make it a real folder, or remove it, then run the command again.',
      );
    const real = ctx.fs.realpath(parent);
    const top = ctx.fs.realpath(projectDir);
    const rel = path.relative(top, real);
    if (rel.startsWith('..') || path.isAbsolute(rel))
      throw new ConnectError(
        `${parent} is outside the project, so Relaybook did not write inside it.`,
        'Make it a real folder inside the project, then run the command again.',
      );
  }
}

const target = (projectDir: string, rel: string): string =>
  path.join(projectDir, ...rel.split('/'));

// -- connect ------------------------------------------------------------------------

export function planConnect(ctx: ConnectContext, tool: ConnectTool, projectDir: string): Plan {
  const files: FilePlan[] = [];
  for (const spec of FILES[tool]) {
    const file = target(projectDir, spec.rel);
    checkTarget(ctx, projectDir, file);
    const before = ctx.fs.read(file);
    const parsed =
      before === null ? { value: {}, style: DEFAULT_STYLE } : parseJsonFile(before, spec.rel);
    const edit = connectEdit(tool, spec.kind, parsed.value, ctx.paths, spec.rel);
    const changed = edit.changes.length > 0 || before === null;
    // A file with nothing to change keeps its exact bytes: it is not rewritten in our style.
    const after = changed ? Buffer.from(serializeJson(parsed.value, parsed.style), 'utf8') : before;
    files.push({
      rel: spec.rel,
      file,
      kind: spec.kind,
      before,
      beforeHash: before === null ? null : sha256(before),
      after,
      afterHash: sha256(after),
      changed,
      changes: edit.changes.length > 0 ? edit.changes : before === null ? ['(new file)'] : [],
      created: edit.created,
      diff: changed ? diffLines(before?.toString('utf8') ?? '', after.toString('utf8')) : [],
      restore: false,
    });
  }
  return {
    action: 'connect',
    tool,
    projectDir,
    files,
    changed: files.some((f) => f.changed),
    snippet: tool === 'codex' ? codexMcpSnippet(ctx.paths) : null,
    notes: [],
  };
}

function missingDirs(ctx: ConnectContext, projectDir: string, file: string): string[] {
  const out: string[] = [];
  for (
    let d = path.dirname(file);
    d !== projectDir && d.startsWith(projectDir);
    d = path.dirname(d)
  )
    if (ctx.fs.kind(d) === 'missing') out.push(d);
  return out.reverse();
}

interface Done {
  plan: FilePlan;
  /** What the file was before this run wrote it, for the put-back. */
  was: Buffer | null;
}

/** Puts back the files written so far. Returns what became of each, and what failed. */
function rollback(
  ctx: ConnectContext,
  done: readonly Done[],
  dirs: readonly string[],
): { report: Report[]; unrestored: { file: string; backup: string | null }[] } {
  const report: Report[] = [];
  const unrestored: { file: string; backup: string | null }[] = [];
  for (const d of [...done].reverse()) {
    try {
      if (d.was === null) {
        ctx.fs.remove(d.plan.file);
        report.push({ file: d.plan.file, outcome: 'removed' });
      } else {
        ctx.fs.write(d.plan.file, d.was, d.plan.afterHash);
        report.push({ file: d.plan.file, outcome: 'restored' });
      }
    } catch {
      report.push({ file: d.plan.file, outcome: 'restore-failed' });
      unrestored.push({ file: d.plan.file, backup: null });
    }
  }
  for (const dir of [...dirs].reverse()) ctx.fs.rmdirIfEmpty(dir);
  return { report, unrestored };
}

export interface ApplyResult {
  status: 'done' | 'already' | 'not-connected';
  report: Report[];
}

function lockFor<T>(ctx: ConnectContext, fn: () => T): T {
  ensureHome(ctx.home);
  return withLock(ctx.home.lock, fn);
}

/** Writes the plan, with backups first and a put-back on any failure. */
export function applyConnect(
  ctx: ConnectContext,
  tool: ConnectTool,
  projectDir: string,
): ApplyResult {
  return lockFor(ctx, () => {
    // Worked out again under the lock, so what is written is what was just read.
    const plan = planConnect(ctx, tool, projectDir);
    if (!plan.changed) return { status: 'already', report: [] };
    const key = projectKey(projectDir);
    const old = loadManifest(ctx, key, tool);
    const stamp = new Date(ctx.now()).toISOString().replace(/[:.]/g, '-');
    const backups = new Map<string, string>();
    const done: Done[] = [];
    const dirs: string[] = [];
    const entries: ManifestFile[] = [];
    try {
      // Backups first: nothing is written until every original is safely copied.
      for (const f of plan.files) {
        const had = old?.files.find((m) => m.rel === f.rel);
        if (!f.changed || f.before === null || had !== undefined) continue;
        const dir = backupDir(ctx.home, key);
        ensureDir(dir);
        const to = path.join(dir, `${path.basename(f.file)}.${stamp}`);
        ctx.fs.copy(f.file, to);
        const copy = ctx.fs.read(to);
        if (copy === null || sha256(copy) !== f.beforeHash)
          throw new ConnectError(
            `The backup of ${f.rel} did not match the file, so nothing was changed.`,
            'Check the disk and the folder permissions, then run the command again.',
          );
        backups.set(f.rel, to);
      }
      for (const f of plan.files) {
        const had = old?.files.find((m) => m.rel === f.rel);
        if (!f.changed || f.after === null) {
          if (had !== undefined) entries.push(had);
          continue;
        }
        const made = f.before === null ? missingDirs(ctx, projectDir, f.file) : [];
        for (const d of made) {
          ctx.fs.mkdirp(d);
          dirs.push(d);
        }
        if (made.length === 0 && f.before === null) ctx.fs.mkdirp(path.dirname(f.file));
        ctx.fs.write(f.file, f.after, f.beforeHash);
        done.push({ plan: f, was: f.before });
        entries.push({
          rel: f.rel,
          existed: had?.existed ?? f.before !== null,
          hashBefore: had?.hashBefore ?? f.beforeHash,
          hashAfter: f.afterHash ?? '',
          backup: had?.backup ?? backups.get(f.rel) ?? null,
          entries: [...new Set([...(had?.entries ?? []), ...f.changes])],
          created: [...new Set([...(had?.created ?? []), ...f.created])],
          dirsCreated: [...new Set([...(had?.dirsCreated ?? []), ...made])],
          approved: (had?.approved ?? false) || f.changes.some((c) => c.startsWith('enabledMcp')),
        });
      }
      const manifest: Manifest = { v: 1, tool, project: projectDir, at: ctx.now(), files: entries };
      ensureDir(connectDir(ctx.home));
      const mp = manifestPath(ctx.home, key, tool);
      const prior = ctx.fs.read(mp);
      ctx.fs.write(
        mp,
        Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8'),
        prior === null ? null : sha256(prior),
      );
    } catch (err) {
      const { report, unrestored } = rollback(ctx, done, dirs);
      for (const u of unrestored) {
        const rel = plan.files.find((f) => f.file === u.file)?.rel ?? '';
        // This run's backup, or the one an earlier connect made of the original.
        u.backup = backups.get(rel) ?? old?.files.find((m) => m.rel === rel)?.backup ?? null;
      }
      if (unrestored.length === 0) {
        for (const b of backups.values()) ctx.fs.remove(b);
        ctx.fs.rmdirIfEmpty(backupDir(ctx.home, key));
        ctx.fs.rmdirIfEmpty(path.join(connectDir(ctx.home), 'backups'));
        ctx.fs.rmdirIfEmpty(connectDir(ctx.home));
      }
      if (unrestored.length > 0) writeFailedMarker(ctx, key, tool, unrestored);
      const why = err instanceof ConnectError ? err.message : 'A file could not be written.';
      throw new ConnectFailure(
        `${why} Relaybook put the files back${unrestored.length > 0 ? ', except those listed below' : ''}.`,
        unrestored.length > 0
          ? `Copy each backup over its file, as listed, then run \`relaybook doctor\`.`
          : 'Fix the problem named above and run the command again.',
        report,
        unrestored,
      );
    }
    return {
      status: 'done',
      report: done.map((d) => ({ file: d.plan.file, outcome: 'written' as const })),
    };
  });
}

function writeFailedMarker(
  ctx: ConnectContext,
  key: string,
  tool: ConnectTool,
  unrestored: readonly { file: string; backup: string | null }[],
): void {
  try {
    // Straight to disk, not through the file operations a test may be making fail.
    writeFileAtomic(
      failedPath(ctx.home, key, tool),
      `${JSON.stringify({ v: 1, tool, files: unrestored }, null, 2)}\n`,
    );
  } catch {
    // The message to the user names the files; the marker is only for `doctor`.
  }
}

// -- disconnect ---------------------------------------------------------------------

export function planDisconnect(ctx: ConnectContext, tool: ConnectTool, projectDir: string): Plan {
  const key = projectKey(projectDir);
  const m = loadManifest(ctx, key, tool);
  if (m === null)
    return {
      action: 'disconnect',
      tool,
      projectDir,
      files: [],
      changed: false,
      snippet: null,
      notes: ['Relaybook has no record of connecting this project, so there is nothing to undo.'],
    };
  const files: FilePlan[] = [];
  for (const mf of m.files) {
    const file = target(projectDir, mf.rel);
    checkTarget(ctx, projectDir, file);
    const kind = FILES[tool].find((s) => s.rel === mf.rel)?.kind;
    if (kind === undefined) continue;
    const before = ctx.fs.read(file);
    const row = (o: Partial<FilePlan>): FilePlan => ({
      rel: mf.rel,
      file,
      kind,
      before,
      beforeHash: before === null ? null : sha256(before),
      after: before,
      afterHash: before === null ? null : sha256(before),
      changed: false,
      changes: [],
      created: [],
      diff: [],
      restore: false,
      ...o,
    });
    if (before === null) {
      files.push(row({}));
      continue;
    }
    if (sha256(before) === mf.hashAfter) {
      // Exactly as Relaybook left it: the original comes back byte for byte.
      if (!mf.existed) {
        files.push(
          row({
            after: null,
            afterHash: null,
            changed: true,
            changes: ['(file removed)'],
            restore: true,
            diff: diffLines(before.toString('utf8'), ''),
          }),
        );
        continue;
      }
      const backup = mf.backup === null ? null : ctx.fs.read(mf.backup);
      if (backup !== null && sha256(backup) === mf.hashBefore) {
        files.push(
          row({
            after: backup,
            afterHash: sha256(backup),
            changed: true,
            changes: mf.entries,
            restore: true,
            diff: diffLines(before.toString('utf8'), backup.toString('utf8')),
          }),
        );
        continue;
      }
    }
    // Changed since: take out Relaybook's entries and leave the rest as the user has it.
    const parsed = parseJsonFile(before, mf.rel);
    const removed = disconnectEdit(tool, kind, parsed.value, mf.created, mf.approved);
    if (removed.length === 0) {
      files.push(row({}));
      continue;
    }
    // A file Relaybook made, with nothing left in it, goes away.
    if (!mf.existed && Object.keys(parsed.value).length === 0) {
      files.push(
        row({
          after: null,
          afterHash: null,
          changed: true,
          changes: removed,
          diff: diffLines(before.toString('utf8'), ''),
        }),
      );
      continue;
    }
    const after = Buffer.from(serializeJson(parsed.value, parsed.style), 'utf8');
    files.push(
      row({
        after,
        afterHash: sha256(after),
        changed: true,
        changes: removed,
        diff: diffLines(before.toString('utf8'), after.toString('utf8')),
      }),
    );
  }
  return {
    action: 'disconnect',
    tool,
    projectDir,
    files,
    changed: true,
    snippet: null,
    notes: [],
  };
}

export function applyDisconnect(
  ctx: ConnectContext,
  tool: ConnectTool,
  projectDir: string,
): ApplyResult {
  return lockFor(ctx, () => {
    const key = projectKey(projectDir);
    const m = loadManifest(ctx, key, tool);
    if (m === null) return { status: 'not-connected', report: [] };
    const plan = planDisconnect(ctx, tool, projectDir);
    const done: Done[] = [];
    const report: Report[] = [];
    try {
      for (const f of plan.files) {
        if (!f.changed) continue;
        if (f.after === null) {
          ctx.fs.remove(f.file);
          report.push({ file: f.file, outcome: 'removed' });
        } else {
          ctx.fs.write(f.file, f.after, f.beforeHash);
          report.push({ file: f.file, outcome: f.restore ? 'restored' : 'written' });
        }
        done.push({
          plan: { ...f, after: f.after ?? Buffer.alloc(0), afterHash: f.afterHash },
          was: f.before,
        });
      }
    } catch (err) {
      // Put each file back as it was before this disconnect; the manifest stays.
      const back: Report[] = [];
      const unrestored: { file: string; backup: string | null }[] = [];
      for (const d of [...done].reverse()) {
        try {
          if (d.was === null) ctx.fs.remove(d.plan.file);
          else ctx.fs.write(d.plan.file, d.was, d.plan.afterHash ?? null);
          back.push({ file: d.plan.file, outcome: 'restored' });
        } catch {
          back.push({ file: d.plan.file, outcome: 'restore-failed' });
          unrestored.push({ file: d.plan.file, backup: null });
        }
      }
      throw new ConnectFailure(
        `${err instanceof ConnectError ? err.message : 'A file could not be written.'} The files were put back as they were.`,
        'Fix the problem named above and run the command again.',
        back,
        unrestored,
      );
    }
    // Only now is the record, and the backup, no longer needed.
    for (const mf of m.files) {
      if (mf.backup !== null) ctx.fs.remove(mf.backup);
      for (const d of [...mf.dirsCreated].reverse()) ctx.fs.rmdirIfEmpty(d);
    }
    ctx.fs.remove(manifestPath(ctx.home, key, tool));
    ctx.fs.remove(failedPath(ctx.home, key, tool));
    ctx.fs.rmdirIfEmpty(backupDir(ctx.home, key));
    ctx.fs.rmdirIfEmpty(path.join(connectDir(ctx.home), 'backups'));
    ctx.fs.rmdirIfEmpty(connectDir(ctx.home));
    return { status: 'done', report };
  });
}
