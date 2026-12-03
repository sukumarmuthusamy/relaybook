// Backs the `all-passed` job, the only required check. Two modes:
//   node scripts/check-ci.ts jobs     the workflow's jobs and all-passed's `needs`
//                                     must both equal the fixed list below, and each
//                                     job must run under the condition set for it
//   node scripts/check-ci.ts results  reads NEEDS_JSON (toJSON(needs)) and fails
//                                     unless every job ended in an allowed state
import { readFileSync } from 'node:fs';

export const WORKFLOW = '.github/workflows/ci.yml';
export const GATE = 'all-passed';

/** Jobs that must run and succeed on every event. */
export const ALWAYS = ['changes', 'guard', 'zizmor', 'format'] as const;
/** Jobs that may be skipped by design when their inputs didn't change. */
export const CONDITIONAL = [
  'lint',
  'typecheck',
  'test',
  'coverage',
  'build',
  'mask-corpus',
  'bench',
  'hooks-timing',
  'spike-sqlite',
  'spike-sqlite-native',
  'spike-startup',
] as const;
export const EXPECTED: readonly string[] = [...ALWAYS, ...CONDITIONAL].sort();

/**
 * Reads top-level job ids and the gate's `needs` list from the workflow text.
 * It handles the layout this repository uses (two-space job keys, four-space job
 * fields, `needs` as a flow list on one or more lines or as a block list), not
 * arbitrary YAML.
 */
export function parseWorkflow(yaml: string): { jobs: string[]; gateNeeds: string[] } {
  const lines = yaml.replaceAll('\r\n', '\n').split('\n');
  const start = lines.findIndex((l) => l === 'jobs:');
  if (start === -1) throw new Error('no top-level jobs: key');
  const jobs: string[] = [];
  let current = '';
  let needsText: string | undefined;
  let inNeeds = false;
  for (const line of lines.slice(start + 1)) {
    if (/^\S/.test(line)) break;
    const job = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line);
    if (job?.[1] !== undefined) {
      current = job[1];
      jobs.push(current);
      inNeeds = false;
      continue;
    }
    if (current !== GATE) continue;
    const needs = /^ {4}needs:(.*)$/.exec(line);
    if (needs?.[1] !== undefined) {
      needsText = needs[1];
      inNeeds = true;
    } else if (inNeeds && /^ {5,}\S/.test(line)) {
      needsText = `${needsText ?? ''}\n${line}`;
    } else if (/^ {4}\S/.test(line)) {
      inNeeds = false;
    }
  }
  if (needsText === undefined) throw new Error(`${GATE} has no needs list`);
  const gateNeeds = needsText
    .replace(/#.*$/gm, '')
    .split(/[\s,[\]]+/)
    .map((s) => s.replace(/^-$/, '').trim())
    .filter((s) => s !== '');
  if (gateNeeds.length === 0) throw new Error(`${GATE} has an empty needs list`);
  return { jobs, gateNeeds };
}

const same = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && [...a].sort().every((v, i) => v === [...b].sort()[i]);

export function jobProblems(yaml: string): string[] {
  const { jobs, gateNeeds } = parseWorkflow(yaml);
  const problems: string[] = [];
  const others = jobs.filter((j) => j !== GATE);
  if (!jobs.includes(GATE)) problems.push(`missing job ${GATE}`);
  if (!same(others, EXPECTED)) {
    problems.push(`workflow jobs [${others.join(', ')}] differ from [${EXPECTED.join(', ')}]`);
  }
  if (!same(gateNeeds, EXPECTED)) {
    problems.push(`${GATE} needs [${gateNeeds.join(', ')}] differ from [${EXPECTED.join(', ')}]`);
  }
  return problems;
}

/**
 * When each job runs. `all-passed` treats a skipped conditional job as fine, so these
 * conditions are what stop a run from skipping a check and still passing:
 * - the code jobs run whenever code changed, on every event, and nothing else can skip them
 * - the spikes, which test nothing in the product, run when they changed, and on a manual run
 *   only when asked for
 * - `changes` counts every path as changed on any event other than a pull request or a push,
 *   so a manual run and the merge queue run every code job
 */
export const CODE_IF = "needs.changes.outputs.code == 'true'";
export const SPIKE_IF =
  "(github.event_name == 'workflow_dispatch' && inputs.include_spikes) || (github.event_name != 'workflow_dispatch' && needs.changes.outputs.spikes == 'true')";
export const SPIKES = ['spike-sqlite', 'spike-sqlite-native', 'spike-startup'] as const;
const EVERYTHING_ELSE = '*) everything "event $EVENT" ;;';

/** Each job's `if:` line, or null when it has none. Same layout rules as `parseWorkflow`. */
export function jobConditions(yaml: string): Map<string, string | null> {
  const lines = yaml.replaceAll('\r\n', '\n').split('\n');
  const start = lines.findIndex((l) => l === 'jobs:');
  const conditions = new Map<string, string | null>();
  let current = '';
  for (const line of lines.slice(start + 1)) {
    if (/^\S/.test(line)) break;
    const job = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line);
    if (job?.[1] !== undefined) {
      current = job[1];
      conditions.set(current, null);
      continue;
    }
    const cond = /^ {4}if:\s*(.*?)\s*$/.exec(line);
    if (cond?.[1] !== undefined && current !== '') conditions.set(current, cond[1]);
  }
  return conditions;
}

export function conditionProblems(yaml: string): string[] {
  const problems: string[] = [];
  const conditions = jobConditions(yaml);
  const want = (job: string, cond: string | null): void => {
    const got = conditions.get(job) ?? null;
    if (got !== cond)
      problems.push(`${job} runs if ${String(got)}; it must run if ${String(cond)}`);
  };
  for (const job of ALWAYS) want(job, null);
  for (const job of CONDITIONAL)
    want(job, (SPIKES as readonly string[]).includes(job) ? SPIKE_IF : CODE_IF);
  want(GATE, 'always()');
  // A workflow input may decide only whether the spikes run.
  const spikeIf = `    if: ${SPIKE_IF}`;
  yaml
    .replaceAll('\r\n', '\n')
    .split('\n')
    .forEach((line, i) => {
      if (/\binputs\./.test(line) && line !== spikeIf)
        problems.push(`line ${String(i + 1)} reads a workflow input: ${line.trim()}`);
    });
  if (!yaml.includes(EVERYTHING_ELSE))
    problems.push(`changes no longer counts every path as changed for other events`);
  return problems;
}

export function resultProblems(needsJson: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(needsJson);
  } catch {
    return ['NEEDS_JSON is not valid JSON'];
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return ['NEEDS_JSON is not an object'];
  }
  const needs = parsed as Record<string, unknown>;
  const resultOf = (job: string): string => {
    const entry = needs[job];
    if (typeof entry !== 'object' || entry === null) return 'missing';
    const result = (entry as Record<string, unknown>)['result'];
    return typeof result === 'string' ? result : 'missing';
  };
  const problems: string[] = [];
  for (const job of ALWAYS) {
    const result = resultOf(job);
    if (result !== 'success') problems.push(`${job}: ${result} (must be success)`);
  }
  for (const job of CONDITIONAL) {
    const result = resultOf(job);
    if (result !== 'success' && result !== 'skipped') {
      problems.push(`${job}: ${result} (must be success or skipped)`);
    }
  }
  for (const job of Object.keys(needs)) {
    if (!EXPECTED.includes(job)) problems.push(`${job}: not in the expected job list`);
  }
  return problems;
}

function main(): void {
  const mode = process.argv[2];
  let problems: string[];
  if (mode === 'jobs') {
    const yaml = readFileSync(WORKFLOW, 'utf8');
    problems = [...jobProblems(yaml), ...conditionProblems(yaml)];
  } else if (mode === 'results') {
    problems = resultProblems(process.env['NEEDS_JSON'] ?? '');
  } else {
    process.stderr.write('usage: check-ci.ts <jobs|results>\n');
    process.exitCode = 2;
    return;
  }
  if (problems.length > 0) {
    process.stderr.write(`${problems.join('\n')}\n`);
    process.exitCode = 1;
    return;
  }
  process.stdout.write(`${mode}: ok\n`);
}

if (import.meta.main) main();
