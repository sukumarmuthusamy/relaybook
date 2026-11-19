// Times the built hook entry as a tool runs it: a child process, JSON on stdin.
//
//   npm run build && node --conditions=source bench/hooks.ts [--runs 50] [--sessions 1000]
//        [--events 40] [--out file.json] [--dir <scratch folder>]
//
// Three kinds of entry are timed against `node -e ""` measured in the same run: a stop
// (one spooled line), a stop that also starts the background sync, and a session start
// on the whole production path (index, live read of the newest transcript, git, masking,
// fencing). Session start runs on two stores of the same size: one where the selected
// project has 25 sessions, and one where it has all of them. The numbers are Relaybook's
// own time on top of bare node, p95 of the runs after a warm-up, checked against the
// approved gates; a miss is measured once more and fails only if both runs miss. The stop
// that starts the sync is reported and not judged.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { Home } from '@relaybook/core';
import { cpus, setPriority, tmpdir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { claudeCodeAdapter } from '@relaybook/adapters';
import type { MaskedEvent, RelayEvent } from '@relaybook/core';
import {
  ensureHome,
  homeAt,
  journalFile,
  Logger,
  Masker,
  ProjectResolver,
  rebuild,
  recordBase,
  reviewLogFile,
  sync,
} from '@relaybook/core';
import { claudeTranscript, corpus, END, sessionEvents } from './corpus.ts';

// What ships is the bundle; `--unbundled` times the per-file build for comparison.
const UNBUNDLED = process.argv.includes('--unbundled');
// `--report-only` times and prints, and judges nothing (the larger stores on a manual run).
const REPORT_ONLY = process.argv.includes('--report-only');
const HOOK = path.join(
  import.meta.dirname,
  UNBUNDLED ? '../packages/hooks/dist/hook.js' : '../packages/hooks/dist/bundle/hook.js',
);
const NEWEST = 'ffffffff-0000-4000-8000-000000000001';

/** The approved gates (ms): overhead over bare node, and an absolute ceiling, p95. */
export const GATES = {
  fast: { win32: { overhead: 60, ceiling: 200 }, linux: { overhead: 30, ceiling: 80 } },
  start: { win32: { overhead: 250, ceiling: 400 }, linux: { overhead: 120, ceiling: 200 } },
} as const;

export interface Timing {
  name: string;
  runs: number;
  p50: number;
  p95: number;
  max: number;
  exits: number[];
  stdoutChars: number;
}

const round = (n: number): number => Math.round(n * 10) / 10;

export function percentile(sorted: readonly number[], p: number): number {
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[rank - 1] ?? Number.NaN;
}

function time(
  name: string,
  runs: number,
  argv: string[],
  env: NodeJS.ProcessEnv,
  stdin: string,
  before?: () => void,
): Timing {
  assertIsolated(env);
  const samples: number[] = [];
  const exits = new Set<number>();
  let chars = 0;
  for (let i = 0; i <= runs; i++) {
    before?.();
    const t0 = performance.now();
    const r = spawnSync(process.execPath, argv, {
      env,
      input: stdin,
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: 1 << 20,
    });
    const ms = performance.now() - t0;
    exits.add(r.status ?? -1);
    chars = Math.max(chars, r.stdout.length);
    if (i > 0) samples.push(ms); // the first run is a warm-up
  }
  samples.sort((a, b) => a - b);
  return {
    name,
    runs,
    p50: round(percentile(samples, 50)),
    p95: round(percentile(samples, 95)),
    max: round(samples.at(-1) ?? Number.NaN),
    exits: [...exits],
    stdoutChars: chars,
  };
}

interface Fixture {
  root: string;
  home: string;
  claude: string;
  work: string;
  projectSessions: number;
}

function git(cwd: string, ...args: string[]): void {
  const r = spawnSync(
    'git',
    ['-c', 'user.name=bench', '-c', 'user.email=bench@example.invalid', ...args],
    { cwd, encoding: 'utf8', windowsHide: true },
  );
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
}

/** A git repository with a little history and some uncommitted files, like a real project. */
function makeRepo(work: string): void {
  mkdirSync(path.join(work, 'src'), { recursive: true });
  git(work, 'init', '-q');
  for (let i = 0; i < 8; i++) {
    writeFileSync(path.join(work, 'src', `m${String(i)}.ts`), `export const v = ${String(i)};\n`);
    git(work, 'add', '-A');
    git(work, 'commit', '-q', '-m', `feat: add module ${String(i)}`);
  }
  for (let i = 0; i < 6; i++)
    writeFileSync(
      path.join(work, 'src', `m${String(i)}.ts`),
      `export const v = ${String(i * 7)};\n`,
    );
  writeFileSync(path.join(work, 'notes.md'), 'scratch\n');
}

/**
 * A store of `sessions` sessions, `projectSessions` of them in the work folder's project and
 * the rest in other projects, plus one newest session with a real transcript that has a few
 * lines the index has not read yet.
 */
function build(
  dir: string,
  sessions: number,
  events: number,
  projectSessions: number,
  openFindings = 0,
): Fixture {
  rmSync(dir, { recursive: true, force: true });
  const work = path.join(dir, 'work');
  const claude = path.join(dir, 'claude');
  makeRepo(work);
  const home = homeAt(path.join(dir, 'home'));
  ensureHome(home);
  const project = new ProjectResolver().resolve(work).id;
  const c = corpus();
  mkdirSync(path.join(home.journal, 'claude-code'), { recursive: true });
  for (let i = 0; i < sessions; i++) {
    const inProject = i < projectSessions;
    const list = sessionEvents(c, i, events).map((e, k): RelayEvent => {
      const at = END - (i + 1) * 3 * 3_600_000 + k * 1_000;
      const moved = { ...e, at, project: inProject ? project : e.project } as RelayEvent;
      return moved.kind === 'session.start' && inProject ? { ...moved, cwd: work } : moved;
    });
    const first = list[0];
    if (first === undefined) continue;
    writeFileSync(
      journalFile(home.journal, 'claude-code', first.session),
      list.map((e) => `${JSON.stringify(e as MaskedEvent)}\n`).join(''),
      { mode: 0o600 },
    );
  }
  const masker = new Masker();
  const log = new Logger({ dir: home.logs, maxBytes: 1_000_000, keep: 1, mask: (t) => t });
  rebuild(home, log);
  // The newest session: a transcript the sync reads, then two more lines it has not read.
  const folder = path.join(claude, 'projects', 'bench');
  mkdirSync(folder, { recursive: true });
  const file = path.join(folder, `${NEWEST}.jsonl`);
  writeFileSync(file, claudeTranscript(c, NEWEST, work, 30));
  sync({
    home,
    adapters: [claudeCodeAdapter(claude)],
    masker,
    log,
    now: () => END + 2 * 86_400_000,
  });
  const tail = claudeTranscript(c, NEWEST, work, 1).split('\n').slice(0, 2).join('\n');
  writeFileSync(file, `${readText(file)}${tail}\n`);
  if (openFindings > 0) writeReviewLog(home, masker.mask(project), openFindings);
  return { root: dir, home: home.root, claude, work, projectSessions };
}

/**
 * A review log for the project with one request and `count` open findings, written the way the
 * writer does (whole lines, in the same shapes), in batches of 50 like the tools submit them.
 */
function writeReviewLog(home: Home, project: string, count: number): void {
  const env = { home, masker: new Masker(), project, now: () => END - 60_000 };
  const rid = 'rBENCHAAA';
  const lines: unknown[] = [
    {
      ...recordBase(env, rid),
      kind: 'review.request',
      project,
      branch: 'bench/feature',
      base: { ref: 'main', sha: 'a'.repeat(40) },
      head: 'b'.repeat(40),
      dirty: false,
      from: null,
      toTool: 'codex',
      briefPath: '/work/.relaybook/local/REVIEW-rBENCHAAA.md',
      brief: '# brief',
    },
  ];
  const severities = ['high', 'medium', 'low'] as const;
  for (let at = 0; at < count; at += 50) {
    const findings = [];
    for (let i = at; i < Math.min(count, at + 50); i++)
      findings.push({
        fid: `${rid}-${i.toString(16).padStart(10, '0')}`,
        severity: severities[i % 3] ?? 'low',
        file: `src/module${String(i % 40)}.ts`,
        line: 10 + (i % 200),
        text: `Finding ${String(i)}: the value read here can be undefined when the earlier call returns early, so the next line throws.`,
      });
    lines.push({
      ...recordBase(env, rid),
      kind: 'review.findings',
      reviewer: 'codex',
      client: 'bench',
      findings,
    });
  }
  mkdirSync(home.reviews, { recursive: true });
  writeFileSync(reviewLogFile(home, project), lines.map((l) => `${JSON.stringify(l)}\n`).join(''), {
    mode: 0o600,
  });
}

const readText = (f: string): string => {
  const r = spawnSync(
    process.execPath,
    ['-e', 'process.stdout.write(require("fs").readFileSync(process.argv[1]))', f],
    {
      encoding: 'utf8',
      maxBuffer: 1 << 28,
    },
  );
  return r.stdout;
};

/**
 * The environment of every child process. It always points every place a tool or Relaybook
 * keeps its data at a folder inside the scratch folder, so no run can read a real tool
 * history. `time` refuses to start a process whose environment does not.
 */
function envFor(root: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    RELAYBOOK_HOME: path.join(root, 'home'),
    CLAUDE_CONFIG_DIR: path.join(root, 'claude'),
    CODEX_HOME: path.join(root, 'codex'),
    HOME: path.join(root, 'user'),
    USERPROFILE: path.join(root, 'user'),
    APPDATA: path.join(root, 'user', 'AppData'),
    LOCALAPPDATA: path.join(root, 'user', 'AppData'),
    XDG_CONFIG_HOME: path.join(root, 'user', '.config'),
    XDG_DATA_HOME: path.join(root, 'user', '.local'),
    PATH: process.env['PATH'] ?? '',
    SYSTEMROOT: process.env['SYSTEMROOT'] ?? '',
    ...extra,
  };
}

let scratch = '';
const ISOLATED = [
  'RELAYBOOK_HOME',
  'CLAUDE_CONFIG_DIR',
  'CODEX_HOME',
  'HOME',
  'USERPROFILE',
] as const;
function assertIsolated(env: NodeJS.ProcessEnv): void {
  for (const k of ISOLATED) {
    const v = env[k];
    const rel = v === undefined ? '..' : path.relative(scratch, path.resolve(v));
    if (scratch === '' || rel.startsWith('..') || path.isAbsolute(rel))
      throw new Error(`bench: ${k} is not inside the scratch folder; refusing to start a process`);
  }
}

const call = (event: string, cwd: string, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({
    session_id: 'bench-asking-session',
    cwd,
    hook_event_name: event,
    transcript_path: path.join(cwd, 't.jsonl'),
    ...extra,
  });

export interface Row extends Timing {
  gate: 'fast' | 'start' | null;
  overhead: number | null;
  ok: boolean | null;
  /** When the first run missed a gate: the second run's numbers. The first run's stay above. */
  retry?: { p95: number; overhead: number };
}

/** Removes a scratch folder; a background sync that has not quite finished may still hold it. */
function cleanUp(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  } catch {
    process.stderr.write(`could not remove ${dir}; remove it by hand
`);
  }
}

function judge(t: Timing, bare: Timing, gate: 'fast' | 'start' | null): Row {
  const g =
    gate === null || REPORT_ONLY
      ? null
      : process.platform === 'win32'
        ? GATES[gate].win32
        : process.platform === 'linux'
          ? GATES[gate].linux
          : null;
  const overhead = round(t.p95 - bare.p95);
  const ok = g === null ? null : overhead <= g.overhead && t.p95 <= g.ceiling;
  return { ...t, gate, overhead, ok };
}

function run(args: {
  runs: number;
  sessions: number;
  events: number;
  dir: string;
  startOnly: boolean;
}): Row[] {
  const rows: Row[] = [];
  const say = (m: string): void => {
    process.stderr.write(`${m}\n`);
  };
  const bare = time('bare node', args.runs, ['-e', ''], envFor(path.join(args.dir, 'bare')), '');
  rows.push(judge(bare, bare, null));

  if (!args.startOnly) {
    // Stops: against a home with no index, since a stop never opens one.
    say('stops...');
    const stopRoot = path.join(args.dir, 'stop');
    const stopHome = path.join(stopRoot, 'home');
    mkdirSync(stopHome, { recursive: true });
    const stopEnv = (extra: NodeJS.ProcessEnv): NodeJS.ProcessEnv => envFor(stopRoot, extra);
    const cwd = args.dir;
    const stop = time(
      'stop (spool one line)',
      args.runs,
      [HOOK, 'claude-code', 'Stop'],
      stopEnv({ RELAYBOOK_HOOK_SYNC: '0' }),
      call('Stop', cwd),
    );
    rows.push(judge(stop, bare, 'fast'));
    const end = time(
      'session end (spool one line)',
      args.runs,
      [HOOK, 'codex', 'SessionEnd'],
      stopEnv({ RELAYBOOK_HOOK_SYNC: '0' }),
      call('SessionEnd', cwd, { reason: 'other' }),
    );
    rows.push(judge(end, bare, 'fast'));
    // With the background sync: the claim marker is cleared before each run, so each one starts a sync.
    const withSync = time(
      'stop + start the background sync',
      args.runs,
      [HOOK, 'claude-code', 'Stop'],
      stopEnv({}),
      call('Stop', cwd),
      () => {
        rmSync(path.join(stopHome, 'spool', '.sync'), { force: true });
      },
    );
    // Reported, not judged: the approved fast-path gate is for a stop that appends one line,
    // and this row adds starting a Node process, which costs 20 to 70 ms on the hosted Linux
    // and Windows runners and is not what that gate measures.
    rows.push(judge(withSync, bare, null));
    // Let the syncs it started finish before the machine is used for the next measurement.
    spawnSync(process.execPath, ['-e', 'setTimeout(()=>{},3000)']);
    cleanUp(stopRoot);
  }

  for (const [label, projectSessions] of [
    [`session start, ${String(args.sessions)} sessions, 25 in the project`, 25],
    [`session start, ${String(args.sessions)} sessions, all in the project`, args.sessions],
  ] as const) {
    say(`${label}...`);
    const f = build(
      path.join(args.dir, `store-${String(projectSessions)}`),
      args.sessions,
      args.events,
      projectSessions,
    );
    const t = time(
      label,
      args.runs,
      [HOOK, 'claude-code', 'SessionStart'],
      envFor(f.root, { RELAYBOOK_HOOK_SYNC: '0' }),
      call('SessionStart', f.work, { source: 'startup' }),
    );
    rows.push(judge(t, bare, 'start'));
  }
  // The same gates with a review log of 500 open findings in the project (the most one review
  // may hold): the block is read from the log and cut to its share of the budget.
  {
    const label = `session start, ${String(args.sessions)} sessions, 25 in the project, 500 open findings`;
    say(`${label}...`);
    const f = build(path.join(args.dir, 'store-reviews'), args.sessions, args.events, 25, 500);
    const t = time(
      label,
      args.runs,
      [HOOK, 'claude-code', 'SessionStart'],
      envFor(f.root, { RELAYBOOK_HOOK_SYNC: '0' }),
      call('SessionStart', f.work, { source: 'startup' }),
    );
    rows.push(judge(t, bare, 'start'));
  }
  return rows;
}

/** Share of the machine's CPU time that was not idle over `ms`, from the OS's own counters. */
function busyPercent(ms: number): number {
  const read = (): { idle: number; total: number } => {
    let idle = 0;
    let total = 0;
    for (const c of cpus()) {
      idle += c.times.idle;
      total += c.times.user + c.times.nice + c.times.sys + c.times.idle + c.times.irq;
    }
    return { idle, total };
  };
  const a = read();
  spawnSync(process.execPath, ['-e', `setTimeout(()=>{},${String(ms)})`], { windowsHide: true });
  const b = read();
  const total = b.total - a.total;
  return total <= 0 ? 0 : round((100 * (total - (b.idle - a.idle))) / total);
}

export interface PairedBlock {
  block: number;
  /** Machine busy share (percent) over half a second just before the block. */
  busyBefore: number;
  bareP95: number;
  hookP95: number;
  /** The gate's number: hook p95 minus bare p95, within this block. */
  overheadP95: number;
  /** Per pair (hook minus the bare run made right before or after it). */
  pairedP50: number;
  pairedP95: number;
}

/**
 * Session start against bare node, run in pairs (a bare run and a hook run back to back, the
 * order alternating) in several blocks. The gate's own number is computed per block, so the
 * spread between blocks shows what scheduling noise does to it; the paired differences are
 * less sensitive to a slow patch of the machine than two separate p95s.
 */
function paired(args: {
  runs: number;
  blocks: number;
  sessions: number;
  events: number;
  dir: string;
}): {
  store: string;
  blocks: PairedBlock[];
}[] {
  const out: { store: string; blocks: PairedBlock[] }[] = [];
  for (const [label, projectSessions] of [
    ['25 in the project', 25],
    ['all in the project', args.sessions],
  ] as const) {
    const f = build(
      path.join(args.dir, `paired-${String(projectSessions)}`),
      args.sessions,
      args.events,
      projectSessions,
    );
    const hookEnv = envFor(f.root, { RELAYBOOK_HOOK_SYNC: '0' });
    const bareEnv = envFor(path.join(args.dir, 'bare'), {});
    const stdin = call('SessionStart', f.work, { source: 'startup' });
    // A run that failed, or a session start that printed nothing, is not a measurement of the
    // hook doing its work, so it stops the run instead of entering the numbers.
    const once = (
      argv: string[],
      env: NodeJS.ProcessEnv,
      input: string,
      expectOutput = false,
    ): number => {
      const t0 = performance.now();
      const r = spawnSync(process.execPath, argv, {
        env,
        input,
        encoding: 'utf8',
        windowsHide: true,
        maxBuffer: 1 << 20,
      });
      const ms = performance.now() - t0;
      if (r.status !== 0)
        throw new Error(`paired run exited ${String(r.status)}: ${argv.slice(0, 3).join(' ')}`);
      if (expectOutput && r.stdout.trim() === '')
        throw new Error('paired session start printed nothing: the store has no handoff to give');
      return ms;
    };
    const hookOnce = (): number =>
      once([HOOK, 'claude-code', 'SessionStart'], hookEnv, stdin, true);
    assertIsolated(hookEnv);
    assertIsolated(bareEnv);
    // Warm-ups: the hook (disk cache, module cache) and bare node, so neither side's first
    // run lands inside a block.
    hookOnce();
    once(['-e', ''], bareEnv, '');
    const blocks: PairedBlock[] = [];
    for (let b = 0; b < args.blocks; b++) {
      const busyBefore = busyPercent(500);
      const bare: number[] = [];
      const hook: number[] = [];
      const diff: number[] = [];
      for (let i = 0; i < args.runs; i++) {
        let x: number;
        let y: number;
        if (i % 2 === 0) {
          x = once(['-e', ''], bareEnv, '');
          y = hookOnce();
        } else {
          y = hookOnce();
          x = once(['-e', ''], bareEnv, '');
        }
        bare.push(x);
        hook.push(y);
        diff.push(y - x);
      }
      const s = (v: number[]): number[] => [...v].sort((p, q) => p - q);
      const sb = s(bare);
      const sh = s(hook);
      const sd = s(diff);
      blocks.push({
        block: b + 1,
        busyBefore,
        bareP95: round(percentile(sb, 95)),
        hookP95: round(percentile(sh, 95)),
        overheadP95: round(percentile(sh, 95) - percentile(sb, 95)),
        pairedP50: round(percentile(sd, 50)),
        pairedP95: round(percentile(sd, 95)),
      });
    }
    out.push({ store: label, blocks });
  }
  return out;
}

/** One printed line per row. Every row but bare node shows its overhead; judged rows add the gate. */
export function rowLine(r: Row): string {
  const overhead =
    r.overhead === null || r.name === 'bare node' ? '' : `  +${String(r.overhead)} over bare`;
  const gate =
    r.gate === null
      ? overhead === ''
        ? ''
        : '  reported'
      : `  gate ${r.ok === null ? 'reported' : r.ok ? 'met' : 'MISSED'}`;
  const retry =
    r.retry === undefined
      ? ''
      : `  (first run; second run p95 ${String(r.retry.p95)}, +${String(r.retry.overhead)})`;
  return (
    `${r.name.padEnd(58)} p50 ${String(r.p50).padStart(6)}  p95 ${String(r.p95).padStart(6)}  max ${String(r.max).padStart(6)}` +
    `${overhead}${gate}${retry}  out ${String(r.stdoutChars)} chars  exit ${r.exits.join(',')}`
  );
}

function main(): number {
  const { values } = parseArgs({
    options: {
      runs: { type: 'string', default: '50' },
      sessions: { type: 'string', default: '1000' },
      events: { type: 'string', default: '40' },
      out: { type: 'string' },
      dir: { type: 'string' },
      keep: { type: 'boolean', default: false },
      'start-only': { type: 'boolean', default: false },
      unbundled: { type: 'boolean', default: false },
      'report-only': { type: 'boolean', default: false },
      paired: { type: 'boolean', default: false },
      blocks: { type: 'string', default: '6' },
      priority: { type: 'string' },
    },
  });
  if (!existsSync(HOOK)) throw new Error('Build first: npm run build');
  const dir = path.resolve(
    values.dir ?? mkdtempSync(path.join(tmpdir(), 'relaybook-hooks-bench-')),
  );
  mkdirSync(dir, { recursive: true });
  scratch = path.resolve(dir);
  const args = {
    runs: Number(values.runs),
    sessions: Number(values.sessions),
    events: Number(values.events),
    dir,
    startOnly: values['start-only'],
  };
  if (values.priority !== undefined) setPriority(Number(values.priority));
  if (values.paired) {
    mkdirSync(path.join(dir, 'bare'), { recursive: true });
    const res = paired({
      runs: args.runs,
      blocks: Number(values.blocks),
      sessions: args.sessions,
      events: args.events,
      dir,
    });
    const report = {
      platform: process.platform,
      node: process.version,
      bundled: !UNBUNDLED,
      mode: 'paired',
      priority: values.priority ?? null,
      runsPerBlock: args.runs,
      sessions: args.sessions,
      stores: res,
    };
    if (values.out !== undefined)
      writeFileSync(
        values.out,
        `${JSON.stringify(report, null, 2)}
`,
      );
    for (const r of res) {
      process.stdout.write(`${r.store}
`);
      for (const b of r.blocks)
        process.stdout.write(
          `  block ${String(b.block)}  busy ${String(b.busyBefore).padStart(5)}%  bare p95 ${String(b.bareP95).padStart(6)}  hook p95 ${String(b.hookP95).padStart(6)}  gate number +${String(b.overheadP95).padStart(6)}  paired p50 +${String(b.pairedP50)} p95 +${String(b.pairedP95)}
`,
        );
    }
    if (!values.keep) cleanUp(dir);
    return 0;
  }
  let rows = run(args);
  if (rows.some((r) => r.ok === false)) {
    process.stderr.write('a gate was missed; measuring once more\n');
    const again = run(args);
    // A gate fails only when both runs miss it.
    rows = rows.map((r, i) => {
      const a = again[i];
      if (r.ok !== false || a === undefined || a.overhead === null) return r;
      const retry = { p95: a.p95, overhead: a.overhead };
      return a.ok === false ? { ...r, retry } : { ...r, ok: true, retry };
    });
  }
  const report = {
    platform: process.platform,
    node: process.version,
    bundled: !UNBUNDLED,
    reportOnly: REPORT_ONLY,
    runs: args.runs,
    sessions: args.sessions,
    eventsPerSession: args.events,
    rows,
  };
  if (values.out !== undefined) writeFileSync(values.out, `${JSON.stringify(report, null, 2)}\n`);
  for (const r of rows)
    process.stdout.write(
      `${r.name.padEnd(58)} p50 ${String(r.p50).padStart(6)}  p95 ${String(r.p95).padStart(6)}  max ${String(r.max).padStart(6)}` +
        (r.overhead === null || r.gate === null
          ? ''
          : `  +${String(r.overhead)} over bare  gate ${r.ok === null ? 'reported' : r.ok ? 'met' : 'MISSED'}` +
            (r.retry === undefined
              ? ''
              : `  (first run; second run p95 ${String(r.retry.p95)}, +${String(r.retry.overhead)})`)) +
        `  out ${String(r.stdoutChars)} chars  exit ${r.exits.join(',')}\n`,
    );
  if (!values.keep) cleanUp(dir);
  return rows.some((r) => r.ok === false) || rows.some((r) => r.exits.some((e) => e !== 0)) ? 1 : 0;
}

if (import.meta.main) process.exitCode = main();
