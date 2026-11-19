// relaybook review: request, list, show, import, resolve and dismiss.
//
// A review is a request from the session that did the work, answered by findings from a
// second tool. This is the builder's side: it asks for a review, reads what came back, and
// decides what to do with each finding. Only the builder can resolve or dismiss.
// Reviewer names, clients and finding texts are self-reported and untrusted, so everything
// printed goes through `printable`, on top of the cleaning done when it was stored.

import type { AsyncGit, FindingState, Masker, ReviewEnv, ReviewState, Tool } from '@relaybook/core';
import {
  sanitizeText,
  countBySeverity,
  countsText,
  dismissFinding,
  findingLine,
  gatherIntent,
  HandoffError,
  isTool,
  normalizeId,
  parseSubmission,
  readReviewLog,
  repoTop,
  requestReview,
  resolveFinding,
  resolvePrefix,
  REVIEW_LIMITS,
  ReviewError,
  reviewLogFile,
  runGitForReview,
  submitFindings,
  TOOLS,
} from '@relaybook/core';
import { lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { parse, usageError } from './args.ts';
import type { Output } from './commands.ts';
import type { Context } from './context.ts';
import { reviewProject } from './context.ts';
import { plural, when } from './format.ts';
import { CliError, EXIT, printable } from './io.ts';

export const REVIEW_USAGE = `Usage: relaybook review <command> [options]

Commands:
  request              Ask for a review of this branch: writes a brief into
                       .relaybook/local/ and records the request.
      --to <tool>      The tool that will review, such as codex.
      --base <ref>     What to compare with (default main).
      --session <id>   Take what was asked from this session (a full id or a prefix).
  list                 The reviews of this project, newest first.
  show <review id>     One review and its findings, grouped by reviewer.
  import <review id>   File findings from JSON (the relay_review_submit shape).
      --file <path>    Read the JSON from this file; without it, from stdin.
  resolve <finding id> Mark a finding fixed.
      --commit <sha>   The commit that fixed it; it must exist in this repository.
  dismiss <finding id> Mark a finding as not to be acted on.
      --reason <text>  Why (required).

An id can be shortened to a prefix of 3 or more characters if it is unique.
Every command takes --json. Reviewer names and finding texts are self-reported.`;

/** A ReviewError becomes a CliError with its own fix line and a fitting exit code. */
function asCliError(err: unknown): never {
  if (err instanceof ReviewError) {
    const exit =
      err.code === 'busy'
        ? EXIT.busy
        : err.code === 'log' || err.code === 'limit'
          ? EXIT.error
          : EXIT.usage;
    throw new CliError(`review.${err.code}`, err.message, err.fix, exit);
  }
  throw err;
}

/** The project of a review command; refuses, writing and reading nothing, when git can't say. */
function projectOf(ctx: Context): string {
  const project = reviewProject(ctx);
  if (project === null)
    throw new CliError(
      'review.project',
      'Git did not identify this repository in time (or it has no commits, or its config is not safe to read), so no review was read or written.',
      'Run the command again. If it keeps failing, run `relaybook doctor`.',
      EXIT.error,
    );
  return project;
}

function envOf(ctx: Context): ReviewEnv {
  return {
    home: ctx.home,
    masker: ctx.masker,
    project: projectOf(ctx),
    now: () => ctx.io.now(),
  };
}

function loadLog(ctx: Context, env: ReviewEnv): ReturnType<typeof readReviewLog> {
  try {
    return readReviewLog(reviewLogFile(ctx.home, env.project), env.project);
  } catch (err) {
    return asCliError(err);
  }
}

const p = (s: string): string => printable(s);

function age(ms: number, now: number): string {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return 'just now';
  if (s < 3_600) return `${String(Math.floor(s / 60))} min ago`;
  if (s < 86_400) return `${String(Math.floor(s / 3_600))} h ago`;
  return `${String(Math.floor(s / 86_400))} d ago`;
}

const stateCounts = (r: ReviewState): { open: number; resolved: number; dismissed: number } => ({
  open: r.findings.filter((f) => f.status === 'open').length,
  resolved: r.findings.filter((f) => f.status === 'resolved').length,
  dismissed: r.findings.filter((f) => f.status === 'dismissed').length,
});

const reviewersOf = (r: ReviewState): string[] => [...new Set(r.findings.map((f) => f.reviewer))];

/** One id from the ones on record, or the usage error that says why not. */
function pick(input: string, ids: string[], what: string): string {
  const r = resolvePrefix(normalizeId(input), ids);
  if (r.kind === 'one') return r.id;
  if (r.kind === 'many')
    throw new CliError(
      'usage',
      `"${p(input.slice(0, 60))}" starts more than one ${what}: ${r.ids.slice(0, 5).join(', ')}${r.ids.length > 5 ? ', ...' : ''}.`,
      `Give more of the ${what} id.`,
      EXIT.usage,
    );
  throw new CliError(
    'usage',
    `There is no ${what} "${p(input.slice(0, 60))}" in this project.`,
    what === 'review'
      ? 'List the reviews with `relaybook review list`.'
      : 'List the findings with `relaybook review show <review id>`.',
    EXIT.usage,
  );
}

// ---------------------------------------------------------------------------------------

export interface RequestArgs {
  to: Tool | null;
  base: string;
  session?: string;
}

/**
 * Why the brief has no intent. An ambiguous pick says how many sessions were close in time,
 * so its hint is not the one for an empty index.
 */
export function intentMissing(why: string | null): string {
  const n = /^(\d+) candidate sessions;/.exec(why ?? '')?.[1];
  if (n !== undefined)
    return `The brief does not say what was asked: ${n} candidate sessions were close in time. Pass --session <id> to include one.`;
  return 'The brief does not say what was asked: no single session could be picked, or none is indexed yet. Run `relaybook sync`, then pass --session to include it.';
}

export async function runReviewRequest(
  ctx: Context,
  a: RequestArgs,
  git: AsyncGit = runGitForReview,
): Promise<Output> {
  const env = envOf(ctx);
  const at = ctx.io.now();
  let intentWhy: string | null = null;
  try {
    const made = await requestReview(env, {
      cwd: ctx.io.cwd,
      base: a.base,
      toTool: a.to,
      git,
      intent: async () => {
        const intent = await gatherIntent({
          home: ctx.home,
          adapters: ctx.adapters(),
          masker: ctx.masker,
          cwd: ctx.io.cwd,
          now: () => at,
          projects: ctx.projects,
          ambiguityWindowMs: ctx.config.handoff.ambiguityMinutes * 60_000,
          git,
          ...(a.session === undefined ? {} : { session: a.session }),
        });
        if (!intent.included) intentWhy = intent.why;
        return intent;
      },
    });
    const r = made.record;
    const who = a.to ?? 'the reviewer';
    return {
      json: {
        review: made.rid,
        briefPath: made.briefPath,
        branch: r.branch,
        base: r.base,
        head: r.head,
        dirty: r.dirty,
        toTool: r.toTool,
        intent: r.from,
      },
      text: [
        `Review ${made.rid} requested${a.to === null ? '' : ` for ${a.to}`}.`,
        `Brief: ${p(made.briefPath)}`,
        r.from === null
          ? intentMissing(intentWhy)
          : `The brief quotes what was asked in ${r.from.tool} session ${p(r.from.session.slice(0, 8))}.`,
        r.dirty
          ? 'There are uncommitted changes: the reviewer sees their file names, not the changes. Commit first for a review of everything.'
          : '',
        '',
        `Tell ${who}: read the brief at the path above, or call relay_review_status with review_id "${made.rid}" and brief true, then file findings with relay_review_submit (or \`relaybook review import ${made.rid} --file findings.json\`).`,
      ].filter((l, i, all) => l !== '' || all[i - 1] !== ''),
    };
  } catch (err) {
    if (err instanceof HandoffError)
      throw new CliError('session', err.message, err.fix, EXIT.usage);
    return asCliError(err);
  }
}

export function runReviewList(ctx: Context): Output {
  const env = envOf(ctx);
  const log = loadLog(ctx, env);
  const now = ctx.io.now();
  const rows = log.reviews.map((r) => ({ r, ...stateCounts(r) }));
  const json = {
    project: env.project,
    skipped: log.bad,
    reviews: rows.map(({ r, open, resolved, dismissed }) => ({
      review: r.rid,
      at: r.request.at,
      branch: r.request.branch,
      head: r.request.head,
      toTool: r.request.toTool,
      reviewers: reviewersOf(r),
      open,
      resolved,
      dismissed,
    })),
  };
  if (rows.length === 0)
    return {
      json,
      text: [
        'No reviews in this project.',
        'Ask for one with `relaybook review request --to codex`.',
      ],
    };
  const text = rows.map(({ r, open, resolved, dismissed }) => {
    const reviewers = reviewersOf(r);
    return [
      r.rid,
      age(r.request.at, now),
      p(r.request.branch ?? '(detached)'),
      r.request.toTool === null ? 'for any tool' : `for ${r.request.toTool}`,
      reviewers.length === 0 ? 'no findings' : `from ${p(reviewers.join(', '))} (self-reported)`,
      `${String(open)} open, ${String(resolved)} resolved, ${String(dismissed)} dismissed`,
    ].join('  ');
  });
  if (log.bad > 0) text.push(`${plural(log.bad, 'line')} of the review log could not be read.`);
  return { json, text };
}

function findingJson(f: FindingState): Record<string, unknown> {
  return {
    finding: f.fid,
    severity: f.severity,
    file: f.file,
    line: f.line,
    text: f.text,
    reviewer: f.reviewer,
    client: f.client,
    head: f.head,
    filedAt: f.at,
    status: f.status,
    commit: f.commit,
    reason: f.reason,
    statedAt: f.statedAt,
  };
}

export function runReviewShow(ctx: Context, input: string): Output {
  const env = envOf(ctx);
  const log = loadLog(ctx, env);
  const rid = pick(
    input,
    log.reviews.map((r) => r.rid),
    'review',
  );
  const r = log.byRid.get(rid);
  if (r === undefined) return asCliError(new ReviewError('unknown_review', 'No such review.', ''));
  const q = r.request;
  const c = stateCounts(r);
  const json = {
    review: r.rid,
    at: q.at,
    branch: q.branch,
    base: q.base,
    head: q.head,
    dirty: q.dirty,
    toTool: q.toTool,
    from: q.from,
    briefPath: q.briefPath,
    counts: c,
    findings: r.findings.map(findingJson),
  };
  const text = [
    `Review ${r.rid}`,
    `Requested: ${when(q.at)} UTC${q.toTool === null ? '' : ` for ${q.toTool}`}`,
    `Branch: ${p(q.branch ?? '(detached HEAD)')}`,
    `Base: ${p(q.base.ref)} (merge-base ${q.base.sha.slice(0, 12)})`,
    `Head: ${q.head.slice(0, 12)}${q.dirty ? ' (there were uncommitted changes)' : ''}`,
    `Brief: ${p(q.briefPath)}`,
    `Findings: ${String(r.findings.length)} (${String(c.open)} open, ${String(c.resolved)} resolved, ${String(c.dismissed)} dismissed)`,
  ];
  const byReviewer = new Map<string, FindingState[]>();
  for (const f of r.findings)
    byReviewer.set(f.reviewer, [...(byReviewer.get(f.reviewer) ?? []), f]);
  for (const [reviewer, list] of byReviewer) {
    const clients = [...new Set(list.map((f) => f.client))];
    text.push(
      '',
      `${p(reviewer)} (self-reported; client ${p(clients.join(', '))}): ${countsText(countBySeverity(list))}`,
    );
    for (const f of list)
      text.push(`  ${p(findingLine(f, { textMax: REVIEW_LIMITS.text, id: true, state: true }))}`);
  }
  if (r.findings.length === 0) text.push('', 'No findings have been filed yet.');
  return { json, text };
}

export interface ImportArgs {
  review: string;
  file?: string;
}

export async function runReviewImport(ctx: Context, a: ImportArgs): Promise<Output> {
  const env = envOf(ctx);
  const log = loadLog(ctx, env);
  const rid = pick(
    a.review,
    log.reviews.map((r) => r.rid),
    'review',
  );
  let raw: string;
  if (a.file === undefined) {
    if (ctx.io.stdin === undefined)
      throw new CliError('usage', 'There is no input to read.', 'Pass --file <path>.', EXIT.usage);
    raw = ctx.io.stdin(REVIEW_LIMITS.importBytes);
  } else {
    const file = path.resolve(ctx.io.cwd, a.file);
    try {
      const st = lstatSync(file);
      if (!st.isFile())
        throw new CliError(
          'usage',
          'That is not a plain file.',
          'Pass the path of a JSON file.',
          EXIT.usage,
        );
      if (st.size > REVIEW_LIMITS.importBytes)
        throw new CliError(
          'usage',
          `The file is larger than ${String(REVIEW_LIMITS.importBytes)} bytes.`,
          'Send fewer findings, or split them into several files.',
          EXIT.usage,
        );
      raw = readFileSync(file, 'utf8');
    } catch (err) {
      if (err instanceof CliError) throw err;
      throw new CliError(
        'usage',
        `The file ${p(a.file.slice(0, 120))} could not be read.`,
        'Check the path.',
        EXIT.usage,
      );
    }
  }
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new CliError(
      'usage',
      'The input is not valid JSON.',
      'Send the relay_review_submit shape.',
      EXIT.usage,
    );
  }
  const parsed = parseSubmission(value, { reviewId: rid, defaultReviewer: 'manual' });
  if (!parsed.ok)
    throw new CliError('usage', p(parsed.error), 'Fix the JSON; nothing was filed.', EXIT.usage);
  try {
    const r = await submitFindings(env, parsed.value, 'cli-import');
    const fresh = r.findings.filter((f) => f.status === 'new').length;
    return {
      json: { review: r.rid, wrote: r.wrote, findings: r.findings, warnings: r.warnings },
      text: [
        fresh === 0
          ? 'Nothing new: every finding was already on record.'
          : `Filed ${plural(fresh, 'new finding')} on review ${r.rid}.`,
        ...r.findings.map((f) => `  ${f.fid} (${f.status})`),
        ...r.warnings.map((w) => `Warning: ${p(w)}`),
      ],
    };
  } catch (err) {
    return asCliError(err);
  }
}

const COMMIT = /^[0-9a-f]{7,40}$/;

/** The full id of a commit that exists in this repository, or a usage error. */
async function fullCommit(ctx: Context, sha: string, git: AsyncGit): Promise<string> {
  const bad = (why: string): CliError =>
    new CliError('usage', why, 'Pass the id of a commit in this repository.', EXIT.usage);
  if (!COMMIT.test(sha)) throw bad('--commit takes a commit id of 7 to 40 hex characters.');
  let top: string;
  try {
    top = await repoTop(ctx.io.cwd, git);
  } catch (err) {
    if (err instanceof ReviewError) throw bad(err.message);
    throw err;
  }
  const exists = await git(top, ['cat-file', '-e', `${sha}^{commit}`]);
  const full = (await git(top, ['rev-parse', '--verify', '--quiet', `${sha}^{commit}`]))?.trim();
  if (exists === null || full === undefined || !/^[0-9a-f]{40,64}$/.test(full))
    throw bad(`${sha} is not a commit in this repository.`);
  return full;
}

export async function runReviewResolve(
  ctx: Context,
  input: string,
  commit: string | undefined,
  git: AsyncGit = runGitForReview,
): Promise<Output> {
  const env = envOf(ctx);
  const log = loadLog(ctx, env);
  const fid = pick(input, [...log.byFid.keys()], 'finding');
  const full = commit === undefined ? null : await fullCommit(ctx, commit, git);
  try {
    const r = await resolveFinding(env, fid, full);
    return {
      json: { finding: fid, status: 'resolved', commit: full, changed: r.changed },
      text: [
        r.changed
          ? `Resolved ${fid}${full === null ? '' : ` (commit ${full.slice(0, 12)})`}.`
          : `${fid} was already resolved; nothing changed.`,
      ],
    };
  } catch (err) {
    return asCliError(err);
  }
}

export async function runReviewDismiss(
  ctx: Context,
  input: string,
  reason: string,
): Promise<Output> {
  const env = envOf(ctx);
  const log = loadLog(ctx, env);
  const fid = pick(input, [...log.byFid.keys()], 'finding');
  try {
    const r = await dismissFinding(env, fid, reason);
    return {
      json: { finding: fid, status: 'dismissed', changed: r.changed },
      text: [
        r.changed
          ? `Dismissed ${fid}.`
          : `${fid} was already dismissed for that reason; nothing changed.`,
      ],
    };
  } catch (err) {
    return asCliError(err);
  }
}

/** Parses `review <command> ...` and runs it. */
/** A value cleaned for output: every string loses control and bidirectional characters and is masked. */
function cleanValue(masker: Masker, v: unknown): unknown {
  if (typeof v === 'string') return masker.mask(sanitizeText(v));
  if (Array.isArray(v)) return v.map((x: unknown) => cleanValue(masker, x));
  if (typeof v === 'object' && v !== null)
    return Object.fromEntries(
      Object.entries(v).map(([k, x]): [string, unknown] => [k, cleanValue(masker, x)]),
    );
  return v;
}

/**
 * Whatever a review command prints, as text or as JSON, passes through the masker with the
 * rules in force now and loses escape sequences and bidirectional controls. The log holds
 * text a reviewer wrote, a rule may have been added since, and a log edited by hand is not
 * trusted to be clean.
 */
export async function runReviewCommand(ctx: Context, args: readonly string[]): Promise<Output> {
  const out = await runReview(ctx, args);
  return {
    ...out,
    json: cleanValue(ctx.masker, out.json),
    text: out.text.map((line) => ctx.masker.mask(sanitizeText(line))),
  };
}

async function runReview(ctx: Context, args: readonly string[]): Promise<Output> {
  const [sub, ...rest] = args;
  if (sub === undefined || sub === '--help' || sub === '-h' || sub === 'help')
    return { json: { usage: REVIEW_USAGE }, text: REVIEW_USAGE.split('\n') };
  switch (sub) {
    case 'request': {
      const { values } = parse(rest, {
        to: { type: 'string' },
        base: { type: 'string' },
        session: { type: 'string' },
      });
      if (values['help'] === true)
        return { json: { usage: REVIEW_USAGE }, text: REVIEW_USAGE.split('\n') };
      const to = values['to'];
      if (typeof to === 'string' && !isTool(to))
        throw usageError(`--to takes one of: ${TOOLS.join(', ')}.`);
      const base = values['base'];
      const session = values['session'];
      if (typeof session === 'string' && !/^[A-Za-z0-9._-]{1,200}$/.test(session))
        throw usageError('--session takes a session id, or the start of one.');
      return runReviewRequest(ctx, {
        to: typeof to === 'string' && isTool(to) ? to : null,
        base: typeof base === 'string' ? base : 'main',
        ...(typeof session === 'string' ? { session } : {}),
      });
    }
    case 'list': {
      const { values } = parse(rest, {});
      if (values['help'] === true)
        return { json: { usage: REVIEW_USAGE }, text: REVIEW_USAGE.split('\n') };
      return runReviewList(ctx);
    }
    case 'show':
    case 'import':
    case 'resolve':
    case 'dismiss': {
      const { values, positionals } = parse(
        rest,
        {
          file: { type: 'string' },
          commit: { type: 'string' },
          reason: { type: 'string' },
        },
        true,
      );
      if (values['help'] === true)
        return { json: { usage: REVIEW_USAGE }, text: REVIEW_USAGE.split('\n') };
      const [id, ...extra] = positionals;
      const what = sub === 'show' || sub === 'import' ? 'review id' : 'finding id';
      if (id === undefined || extra.length > 0) throw usageError(`${sub} takes one ${what}.`);
      const only = (flag: string, ok: boolean): void => {
        if (values[flag] !== undefined && !ok)
          throw usageError(`--${flag} does not apply to ${sub}.`);
      };
      only('file', sub === 'import');
      only('commit', sub === 'resolve');
      only('reason', sub === 'dismiss');
      if (sub === 'show') return runReviewShow(ctx, id);
      if (sub === 'import') {
        const file = values['file'];
        return runReviewImport(ctx, { review: id, ...(typeof file === 'string' ? { file } : {}) });
      }
      if (sub === 'resolve') {
        const commit = values['commit'];
        return runReviewResolve(ctx, id, typeof commit === 'string' ? commit : undefined);
      }
      const reason = values['reason'];
      if (typeof reason !== 'string' || reason.trim() === '')
        throw usageError('dismiss needs a reason: --reason "<why>".');
      return runReviewDismiss(ctx, id, reason);
    }
    default:
      throw usageError(
        `There's no review command "${sub}". Use request, list, show, import, resolve or dismiss.`,
      );
  }
}
