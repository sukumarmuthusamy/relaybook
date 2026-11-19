// `relaybook rules init | sync | diff | check`: the text around the engine.
//
// sync and diff --pull print what they would do and write nothing unless --write is given.
// check never writes, locks, starts git or creates the data folder.

import { LockBusyError } from '@relaybook/core';
import path from 'node:path';
import type { ConnectFs } from '../connect/fs.ts';
import { realFs } from '../connect/fs.ts';
import { parse, usageError } from '../args.ts';
import type { Output } from '../commands.ts';
import type { Context } from '../context.ts';
import { CliError, EXIT, printable } from '../io.ts';
import type { PullPlan, RulesContext, RulesPlan, TargetReport, Warning } from './engine.ts';
import {
  applyPull,
  applySync,
  initRules,
  planPull,
  planRules,
  RulesError,
  RulesFailure,
  textDiff,
  writable,
} from './engine.ts';
import { isTargetId, TARGET_IDS } from './registry.ts';
import type { TargetId } from './registry.ts';
import { renderFor } from './render.ts';
import {
  dataFolders,
  findRulesRoot,
  initRoot,
  isDataFolder,
  RULES_FOLDER,
  SOURCE_REL,
} from './root.ts';
import { toLf } from './text.ts';

export const RULES_USAGE = `Usage: relaybook rules <command> [options]

Keep one set of project rules in step with the rules file of each coding tool.

  init                 Create ${SOURCE_REL}, the one place the rules are written.
      --targets <a,b>  The tools to keep in step (default ${TARGET_IDS.join(',')}).
  sync                 Show how each tool's rules file differs from ${SOURCE_REL}.
      --write          Update the files: only the lines between the Relaybook markers change.
      --force          Also replace a block that was edited by hand (a backup is kept).
      --target <id>    Only this tool.
  diff                 How each tool's managed text differs from ${SOURCE_REL}.
      --pull <id>      Show the change that takes that tool's text back into ${SOURCE_REL}.
      --write          With --pull: make that change (a backup is kept).
      --force          With --pull: also when ${SOURCE_REL} changed since that tool's last sync.
  check                Exit 0 when every tool file is in step, 4 when one is not, 1 when the
                       source or a path can't be used. Reads files only; fit for a pre-commit
                       hook or a CI step.

Every command takes --json for output a program can read, and --help.
Tools: ${TARGET_IDS.join(', ')}.`;

export interface RulesCommandOptions {
  /** For tests: the file operations. */
  fs?: ConnectFs;
}

const usage = (): Output => ({ json: { usage: RULES_USAGE }, text: RULES_USAGE.split('\n') });

function rulesContext(ctx: Context, o: RulesCommandOptions): RulesContext {
  return {
    home: ctx.home,
    fs: o.fs ?? realFs,
    now: () => ctx.io.now(),
    masker: ctx.masker,
  };
}

function failure(err: unknown): never {
  if (err instanceof LockBusyError)
    throw new CliError(
      'busy',
      'Another Relaybook command is writing rules.',
      'Wait for it to finish, then run this again.',
      EXIT.busy,
    );
  if (err instanceof RulesFailure) {
    const lines = err.report.map((r) => `  ${r.outcome}: ${r.file}`);
    for (const u of err.unrestored)
      lines.push(`  to restore: copy ${u.backup ?? '(no backup was made)'} over ${u.file}`);
    throw new CliError('rules', [err.message, ...lines].join('\n'), err.fix);
  }
  if (err instanceof RulesError) throw new CliError('rules', err.message, err.fix);
  throw err;
}

function rootOf(ctx: Context): string {
  const root = findRulesRoot(ctx.io.cwd, dataFolders(ctx.io.env, ctx.home.root));
  if (root === null)
    throw new RulesError('There is no .relaybook/rules.md here.', 'Run `relaybook rules init`.');
  return root;
}

// -- text ---------------------------------------------------------------------------

const MAX_DIFF_LINES = 60;

function diffText(lines: readonly string[]): string[] {
  const shown = lines.slice(0, MAX_DIFF_LINES).map((l) => `      ${l}`.trimEnd());
  if (lines.length > MAX_DIFF_LINES)
    shown.push(`      ... (${String(lines.length - MAX_DIFF_LINES)} more lines)`);
  return shown;
}

function describeState(t: TargetReport, write: boolean): string {
  const p = t.plan;
  switch (p.state) {
    case 'in-sync':
      return 'in sync';
    case 'create':
      return write ? 'created' : 'missing; it would be created';
    case 'append':
      return write
        ? 'managed block added at the end'
        : 'no managed block yet; one would be added at the end';
    case 'stale':
      return write ? 'managed block updated' : 'managed block is out of date; it would be updated';
    case 'hand-edited':
      return `edited by hand inside the markers${p.sourceChanged ? ' (and the source has changed too)' : ''}`;
    case 'malformed':
      return `can't be read safely: ${p.reason ?? 'unknown reason'}${p.reasonLine === null ? '' : ` (line ${String(p.reasonLine)})`}`;
  }
}

function warningText(w: Warning): string {
  switch (w.kind) {
    case 'secret':
      return `Warning: line ${String(w.line)} of ${SOURCE_REL} looks like it holds a secret (rule ${w.rule}). Relaybook did not change the file; it is copied into the tool files as written.`;
    case 'unused-section':
      return `Warning: line ${String(w.line)} of ${SOURCE_REL} starts a section for ${w.tool}, which is not enabled here, so it is ignored.`;
    case 'disabled-block':
      return `Warning: ${w.file} holds a Relaybook block, but ${w.tool} is not enabled here. It was not touched.`;
  }
}

function warningJson(w: Warning): Record<string, unknown> {
  return { ...w };
}

const refusalFix = (t: TargetReport): string =>
  t.plan.state === 'hand-edited'
    ? `Keep the edit with \`relaybook rules diff --pull ${t.id}\`, or discard it with \`relaybook rules sync --write --force --target ${t.id}\` (a backup is kept).`
    : `Fix ${t.rel} by hand, or remove the Relaybook markers from it.`;

// -- output safety ------------------------------------------------------------------

function clean(ctx: Context, v: unknown): unknown {
  if (typeof v === 'string') return printable(ctx.masker.mask(v));
  if (Array.isArray(v)) return v.map((x: unknown) => clean(ctx, x));
  if (typeof v === 'object' && v !== null)
    return Object.fromEntries(
      Object.entries(v).map(([k, x]): [string, unknown] => [k, clean(ctx, x)]),
    );
  return v;
}

/** Whatever is printed passes through the masker and loses control characters. */
function finish(ctx: Context, out: Output): Output {
  return {
    ...out,
    json: clean(ctx, out.json),
    text: out.text.map((l) => printable(ctx.masker.mask(l))),
  };
}

// -- commands -----------------------------------------------------------------------

export function runRulesCommand(
  ctx: Context,
  args: readonly string[],
  o: RulesCommandOptions = {},
): Output {
  try {
    return finish(ctx, run(ctx, args, o));
  } catch (err) {
    if (err instanceof CliError)
      throw new CliError(
        err.code,
        printable(ctx.masker.mask(err.message)),
        printable(ctx.masker.mask(err.fix)),
        err.exit,
      );
    try {
      return failure(err);
    } catch (mapped) {
      if (mapped instanceof CliError)
        throw new CliError(
          mapped.code,
          printable(ctx.masker.mask(mapped.message)),
          printable(ctx.masker.mask(mapped.fix)),
          mapped.exit,
        );
      throw mapped;
    }
  }
}

function run(ctx: Context, args: readonly string[], o: RulesCommandOptions): Output {
  const [sub, ...rest] = args;
  if (sub === undefined || sub === '--help' || sub === '-h' || sub === 'help') return usage();
  switch (sub) {
    case 'init': {
      const { values } = parse(rest, { targets: { type: 'string' } });
      if (values['help'] === true) return usage();
      return runInit(ctx, parseTargets(values['targets']));
    }
    case 'sync': {
      const { values } = parse(rest, {
        write: { type: 'boolean' },
        force: { type: 'boolean' },
        target: { type: 'string' },
      });
      if (values['help'] === true) return usage();
      const target = values['target'];
      if (typeof target === 'string' && !isTargetId(target))
        throw usageError(`--target takes one of: ${TARGET_IDS.join(', ')}.`);
      return runSync(ctx, o, {
        write: values['write'] === true,
        force: values['force'] === true,
        only: typeof target === 'string' && isTargetId(target) ? target : null,
      });
    }
    case 'diff': {
      const { values } = parse(rest, {
        pull: { type: 'string' },
        write: { type: 'boolean' },
        force: { type: 'boolean' },
      });
      if (values['help'] === true) return usage();
      const pull = values['pull'];
      if (pull === undefined) {
        if (values['write'] !== undefined || values['force'] !== undefined)
          throw usageError('--write and --force go with --pull.');
        return runDiff(ctx, o);
      }
      if (typeof pull !== 'string' || !isTargetId(pull))
        throw usageError(`--pull takes one of: ${TARGET_IDS.join(', ')}.`);
      return runPull(ctx, o, pull, values['write'] === true, values['force'] === true);
    }
    case 'check': {
      const { values } = parse(rest, {});
      if (values['help'] === true) return usage();
      return runCheck(ctx, o);
    }
    default:
      throw usageError(`There's no rules command "${sub}". Use init, sync, diff or check.`);
  }
}

function parseTargets(value: string | boolean | undefined): TargetId[] {
  if (value === undefined) return [...TARGET_IDS];
  const ids = typeof value === 'string' ? value.split(',').map((s) => s.trim()) : [];
  const ok: TargetId[] = [];
  for (const id of ids) {
    if (!isTargetId(id))
      throw usageError(`--targets takes a list of: ${TARGET_IDS.join(', ')}. "${id}" is not one.`);
    if (!ok.includes(id)) ok.push(id);
  }
  if (ok.length === 0)
    throw usageError(`--targets needs at least one of: ${TARGET_IDS.join(', ')}.`);
  return ok;
}

function runInit(ctx: Context, ids: TargetId[]): Output {
  const root = initRoot(ctx.io.cwd);
  if (isDataFolder(path.join(root, RULES_FOLDER), dataFolders(ctx.io.env, ctx.home.root)))
    throw new RulesError(
      `${root} holds Relaybook's own data folder, not a project's rules.`,
      'Run it inside a project folder, or in one with a .git entry.',
    );
  const file = initRules(root, ids);
  return {
    json: { action: 'init', root, file, targets: ids },
    text: [
      `Created ${file}.`,
      `Tools: ${ids.join(', ')}. No tool file was touched.`,
      'Write the rules in it, then run `relaybook rules sync` to see what would change.',
    ],
  };
}

interface SyncArgs {
  write: boolean;
  force: boolean;
  only: TargetId | null;
}

function runSync(ctx: Context, o: RulesCommandOptions, a: SyncArgs): Output {
  const root = rootOf(ctx);
  const rc = rulesContext(ctx, o);
  const first = planRules(rc, root);
  if (a.only !== null && !first.targets.some((t) => t.id === a.only))
    throw usageError(
      `--target ${a.only} is not enabled here. Enabled: ${first.targets.map((t) => t.id).join(', ') || 'none'}.`,
    );
  let plan: RulesPlan = first;
  let acted = new Map<TargetId, 'written' | 'unchanged' | 'refused'>();
  let kept: string[] = [];
  if (a.write) {
    const r = applySync(rc, root, { force: a.force, only: a.only });
    plan = r.plan;
    acted = new Map(r.results.map((x) => [x.id, x.action]));
    kept = r.write.kept;
  }
  const selected = plan.targets.filter((t) => a.only === null || t.id === a.only);
  const actionOf = (t: TargetReport): string => {
    if (a.write) return acted.get(t.id) ?? 'unchanged';
    if (t.plan.state === 'in-sync') return 'unchanged';
    return writable(t.plan.state, a.force) ? 'would-write' : 'refused';
  };
  const text = [`Rules in ${root} (${SOURCE_REL})`];
  for (const t of selected) {
    text.push(
      `  ${t.id.padEnd(12)} ${t.rel}: ${describeState(t, a.write && actionOf(t) === 'written')}`,
    );
    if (t.plan.proposed !== null && t.plan.state !== 'in-sync') text.push(...diffText(t.diff));
    if (actionOf(t) === 'refused') text.push(`    Fix: ${refusalFix(t)}`);
  }
  if (selected.length === 0)
    text.push(
      '  No tool rules files to keep in step: none exists yet, and the front matter lists no tools.',
    );
  for (const w of plan.warnings) text.push(warningText(w));
  const refused = selected.filter((t) => actionOf(t) === 'refused');
  const changes = selected.filter((t) => actionOf(t) === (a.write ? 'written' : 'would-write'));
  if (!a.write && changes.length > 0)
    text.push('', 'Nothing was written. Add --write to make these changes.');
  if (a.write && changes.length > 0) text.push('', `Updated ${String(changes.length)} file(s).`);
  if (a.write && changes.length === 0 && refused.length === 0) text.push('', 'Nothing to change.');
  for (const k of kept) text.push(`A backup of what was replaced is kept at ${k}`);
  const status = a.write
    ? refused.length > 0
      ? 'refused'
      : changes.length > 0
        ? 'done'
        : 'in-sync'
    : changes.length > 0 || refused.length > 0
      ? 'plan'
      : 'in-sync';
  return {
    json: {
      action: 'sync',
      root,
      source: SOURCE_REL,
      written: a.write && changes.length > 0,
      status,
      targets: selected.map((t) => ({
        id: t.id,
        file: t.rel,
        state: t.plan.state,
        explicit: t.explicit,
        action: actionOf(t),
        reason: t.plan.reason,
        sourceChanged: t.plan.sourceChanged,
        diff: t.diff,
      })),
      warnings: plan.warnings.map(warningJson),
      backups: kept,
    },
    text,
    exit: a.write && refused.length > 0 ? EXIT.problems : EXIT.ok,
  };
}

function blockDiff(plan: RulesPlan, t: TargetReport): string[] {
  const want = renderFor(plan.source, t.id).body;
  if (t.plan.state === 'malformed') return [];
  return textDiff(t.plan.block === null ? '' : toLf(t.plan.block.body), want);
}

function runDiff(ctx: Context, o: RulesCommandOptions): Output {
  const root = rootOf(ctx);
  const plan = planRules(rulesContext(ctx, o), root);
  const text = [
    `Rules in ${root} (${SOURCE_REL})`,
    '  "-" is text only in the tool file, "+" is text from the source.',
  ];
  const targets = plan.targets.map((t) => ({ t, diff: blockDiff(plan, t) }));
  for (const { t, diff } of targets) {
    text.push(`  ${t.id.padEnd(12)} ${t.rel}: ${describeState(t, false)}`);
    if (t.plan.state !== 'in-sync') text.push(...diffText(diff));
  }
  if (targets.length === 0) text.push('  No tool rules files to keep in step.');
  for (const w of plan.warnings) text.push(warningText(w));
  return {
    json: {
      action: 'diff',
      root,
      source: SOURCE_REL,
      targets: targets.map(({ t, diff }) => ({
        id: t.id,
        file: t.rel,
        state: t.plan.state,
        reason: t.plan.reason,
        diff,
      })),
      warnings: plan.warnings.map(warningJson),
    },
    text,
  };
}

function pullRefusal(p: PullPlan): CliError {
  const reason = p.pull.ok ? '' : p.pull.reason;
  const overridable = !p.pull.ok && p.pull.overridable;
  return new CliError(
    'rules',
    `Nothing was pulled from ${p.target.rel}: ${reason}`,
    overridable
      ? `Run again with --force to take it anyway; the current ${SOURCE_REL} is kept as a backup.`
      : `Edit ${SOURCE_REL} by hand instead.`,
    EXIT.problems,
  );
}

function runPull(
  ctx: Context,
  o: RulesCommandOptions,
  id: TargetId,
  write: boolean,
  force: boolean,
): Output {
  const root = rootOf(ctx);
  const rc = rulesContext(ctx, o);
  const first = planPull(rc, root, id, force);
  if (!first.pull.ok) throw pullRefusal(first);
  let kept: string[] = [];
  let p = first;
  if (write) {
    const r = applyPull(rc, root, id, force);
    if (!r.pull.pull.ok) throw pullRefusal(r.pull);
    p = r.pull;
    kept = r.write.kept;
  }
  const text = [`Take the text of ${p.target.rel} back into ${SOURCE_REL}`, ...diffText(p.diff)];
  if (p.diff.length === 0) text.push('      (no difference)');
  if (!write) text.push('', 'Nothing was written. Add --write to make this change.');
  else
    text.push(
      '',
      `Updated ${SOURCE_REL}. Run \`relaybook rules sync --write\` to bring the tool files in line.`,
    );
  for (const k of kept) text.push(`A backup of the previous ${SOURCE_REL} is kept at ${k}`);
  return {
    json: {
      action: 'pull',
      root,
      from: id,
      file: p.target.rel,
      written: write,
      status: write ? 'pulled' : 'plan',
      sourceChanged: p.discardsSource,
      diff: p.diff,
      backups: kept,
    },
    text,
  };
}

function runCheck(ctx: Context, o: RulesCommandOptions): Output {
  const root = rootOf(ctx);
  const plan = planRules(rulesContext(ctx, o), root);
  const bad = plan.targets.filter((t) => t.plan.state !== 'in-sync');
  const text: string[] = [];
  for (const t of plan.targets) {
    if (t.plan.state === 'in-sync') {
      text.push(`ok    ${t.rel}: in sync`);
      continue;
    }
    text.push(`DRIFT ${t.rel}: ${describeState(t, false)}`);
    if (t.plan.state === 'create')
      text.push(
        `      ${t.rel} is missing. A file that is git-ignored is absent from a CI checkout; commit it, or take the tool out of the front matter.`,
      );
    if (t.plan.state === 'hand-edited' || t.plan.state === 'malformed')
      text.push(`      Fix: ${refusalFix(t)}`);
  }
  if (plan.targets.length === 0)
    text.push(
      'No tool rules files to keep in step: none exists, and the front matter lists no tools.',
    );
  for (const w of plan.warnings) text.push(warningText(w));
  if (bad.length > 0) {
    const onlySync = bad.every((t) => writable(t.plan.state, false));
    text.push(
      onlySync
        ? 'Fix: run `relaybook rules sync --write`.'
        : 'Fix: run `relaybook rules sync` to see each file, then follow the fix line above.',
    );
  }
  return {
    json: {
      action: 'check',
      ok: bad.length === 0,
      root,
      source: SOURCE_REL,
      targets: plan.targets.map((t) => ({
        id: t.id,
        file: t.rel,
        state: t.plan.state,
        reason: t.plan.reason,
      })),
      warnings: plan.warnings.map(warningJson),
    },
    text,
    exit: bad.length === 0 ? EXIT.ok : EXIT.problems,
  };
}
