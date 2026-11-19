// The two `doctor` checks for rules sync. Both only read.

import type { Home } from '@relaybook/core';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { Check, Level } from '../doctor.ts';
import { realFs } from '../connect/fs.ts';
import type { Context } from '../context.ts';
import { planRules, RulesError, rulesSyncDir } from './engine.ts';
import type { TargetReport } from './engine.ts';
import { dataFolders, findRulesRoot } from './root.ts';

/** Whether the rules in the current folder's project agree with each tool's file. */
export function checkRules(ctx: Context): Check {
  const name = 'rules';
  try {
    const root = findRulesRoot(ctx.io.cwd, dataFolders(ctx.io.env, ctx.home.root));
    if (root === null)
      return { name, level: 'ok', detail: 'No .relaybook/rules.md in this project.' };
    const plan = planRules(
      { home: ctx.home, fs: realFs, now: () => ctx.io.now(), masker: ctx.masker },
      root,
    );
    const drift = plan.targets.filter((t) => t.plan.state !== 'in-sync');
    const stray = plan.warnings.flatMap((w) => (w.kind === 'disabled-block' ? [w.file] : []));
    const broken = plan.targets.filter((t) => t.plan.state === 'malformed');
    if (broken.length > 0)
      return {
        name,
        level: 'fail',
        detail: broken
          .map((t) => `${t.rel} can't be read safely: ${t.plan.reason ?? 'unknown reason'}`)
          .join('; '),
        fix: `Fix ${broken.map((t) => t.rel).join(', ')} by hand, or remove the Relaybook markers from it.`,
      };
    if (drift.length === 0 && stray.length === 0)
      return {
        name,
        level: 'ok',
        detail:
          plan.targets.length === 0
            ? 'No tool rules files to keep in step.'
            : `${plan.targets.map((t) => t.rel).join(', ')} in step with .relaybook/rules.md.`,
      };
    const lines = [
      ...drift.map((t) => `${t.rel} is ${stateWord(t)}`),
      ...stray.map((file) => `${file} holds a block but its tool is not enabled`),
    ];
    const edited = drift.filter((t) => t.plan.state === 'hand-edited');
    return {
      name,
      level: 'warn',
      detail: `${lines.join('; ')}.`,
      fix:
        edited.length === 0
          ? 'relaybook rules sync --write'
          : `relaybook rules diff --pull ${edited[0]?.id ?? ''} keeps the hand edit; relaybook rules sync --write --force discards it`,
    };
  } catch (err) {
    if (err instanceof RulesError)
      return { name, level: 'fail', detail: err.message.split('\n').join(' '), fix: err.fix };
    return {
      name,
      level: 'fail',
      detail: 'The rules could not be checked.',
      fix: 'Check the permissions of the project folder.',
    };
  }
}

function stateWord(t: TargetReport): string {
  switch (t.plan.state) {
    case 'create':
      return 'missing';
    case 'append':
      return 'without the managed block';
    case 'stale':
      return 'out of date';
    case 'hand-edited':
      return 'edited by hand inside the markers';
    default:
      return t.plan.state;
  }
}

/** A rules write that did not finish, or that could not put a file back. */
export function checkRulesWrites(home: Home): Check {
  const name = 'rules writes';
  const dir = rulesSyncDir(home);
  if (!existsSync(dir)) return { name, level: 'ok', detail: 'No unfinished rules write.' };
  const fixes: string[] = [];
  let level: Level = 'ok';
  try {
    for (const n of readdirSync(dir).sort()) {
      if (!n.endsWith('.failed.json') && !n.endsWith('.pending.json')) continue;
      level = 'fail';
      const marker = path.join(dir, n);
      let files: { file?: unknown; backup?: unknown }[] = [];
      try {
        const v = JSON.parse(readFileSync(marker, 'utf8')) as { files?: unknown } | null;
        if (Array.isArray(v?.files)) files = v.files as typeof files;
      } catch {
        // A marker that can't be read is still reported.
      }
      const steps = files.map((f) =>
        typeof f.file === 'string' && typeof f.backup === 'string'
          ? `copy ${f.backup} over ${f.file}`
          : typeof f.file === 'string'
            ? `check ${f.file} (it had no backup, so it was new)`
            : 'check the files it names',
      );
      fixes.push(`${steps.join('; ') || 'check the files it names'}; then delete ${marker}`);
    }
  } catch {
    return {
      name,
      level: 'fail',
      detail: `${dir} could not be read.`,
      fix: 'Check the folder permissions.',
    };
  }
  if (level === 'ok') return { name, level, detail: 'No unfinished rules write.' };
  return {
    name,
    level,
    detail: `An earlier rules write did not finish (${String(fixes.length)} record(s)).`,
    fix: fixes.join(' | '),
  };
}
