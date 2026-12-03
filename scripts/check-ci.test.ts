import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  CODE_IF,
  conditionProblems,
  CONDITIONAL,
  EXPECTED,
  jobConditions,
  jobProblems,
  parseWorkflow,
  resultProblems,
  SPIKE_IF,
} from './check-ci.ts';

const workflow = (jobs: readonly string[], needs: readonly string[]): string =>
  [
    'name: ci',
    'on: push',
    'jobs:',
    ...jobs.flatMap((j) => [`  ${j}:`, '    runs-on: ubuntu-latest']),
    '  all-passed:',
    `    needs: [${needs.join(', ')}]`,
    '    runs-on: ubuntu-latest',
    '',
  ].join('\n');

const needsJson = (results: Record<string, string>): string =>
  JSON.stringify(Object.fromEntries(Object.entries(results).map(([k, v]) => [k, { result: v }])));

const allSuccess = (): Record<string, string> =>
  Object.fromEntries(EXPECTED.map((j) => [j, 'success']));

describe('jobProblems', () => {
  it('accepts the repository workflow', () => {
    const yaml = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
    expect(jobProblems(yaml)).toEqual([]);
  });

  it('accepts a matching synthetic workflow', () => {
    expect(jobProblems(workflow(EXPECTED, EXPECTED))).toEqual([]);
  });

  it('flags a job missing from needs', () => {
    const needs = EXPECTED.filter((j) => j !== 'test');
    expect(jobProblems(workflow(EXPECTED, needs))).toHaveLength(1);
  });

  it('flags an extra workflow job', () => {
    expect(jobProblems(workflow([...EXPECTED, 'deploy'], EXPECTED))).toHaveLength(1);
  });

  it('handles CRLF line endings', () => {
    const yaml = workflow(EXPECTED, EXPECTED).replaceAll('\n', '\r\n');
    expect(parseWorkflow(yaml).jobs).toContain('all-passed');
  });

  it('reads multi-line flow lists and block lists', () => {
    const flow =
      'jobs:\n  all-passed:\n    needs:\n      [\n        a,\n        b,\n      ]\n    runs-on: x\n';
    expect(parseWorkflow(flow).gateNeeds).toEqual(['a', 'b']);
    const block =
      'jobs:\n  all-passed:\n    needs:\n      - a # first\n      - b\n    runs-on: x\n';
    expect(parseWorkflow(block).gateNeeds).toEqual(['a', 'b']);
  });

  it('throws when the gate has no needs', () => {
    expect(() => parseWorkflow('jobs:\n  all-passed:\n    runs-on: x\n')).toThrow();
    expect(() => parseWorkflow('jobs:\n  all-passed:\n    needs: []\n')).toThrow();
  });
});

describe('resultProblems', () => {
  it('passes when every job succeeded', () => {
    expect(resultProblems(needsJson(allSuccess()))).toEqual([]);
  });

  it('passes when conditional jobs were skipped', () => {
    const results = allSuccess();
    for (const job of CONDITIONAL) results[job] = 'skipped';
    expect(resultProblems(needsJson(results))).toEqual([]);
  });

  it.each(['changes', 'guard', 'zizmor', 'format'])('fails when %s was skipped', (job) => {
    const results = allSuccess();
    results[job] = 'skipped';
    expect(resultProblems(needsJson(results))).toHaveLength(1);
  });

  it.each(['failure', 'cancelled', '', 'neutral'])('fails a conditional job with %j', (value) => {
    const results = allSuccess();
    results['test'] = value;
    expect(resultProblems(needsJson(results))).toHaveLength(1);
  });

  it('fails when a job is missing or unexpected', () => {
    const results = allSuccess();
    delete results['lint'];
    results['extra'] = 'success';
    expect(resultProblems(needsJson(results))).toHaveLength(2);
  });

  it('fails on malformed input', () => {
    expect(resultProblems('')).not.toEqual([]);
    expect(resultProblems('[]')).not.toEqual([]);
    expect(resultProblems('null')).not.toEqual([]);
  });
});

describe('conditionProblems', () => {
  const repo = (): string =>
    readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8').replaceAll(
      '\r\n',
      '\n',
    );
  /** The workflow with the first `from` at or after the start of `job` replaced by `to`. */
  const inJob = (job: string, from: string, to: string): string => {
    const yaml = repo();
    const start = yaml.indexOf(`\n  ${job}:\n`);
    expect(start).toBeGreaterThan(-1);
    const at = yaml.indexOf(from, start);
    expect(at).toBeGreaterThan(-1);
    return yaml.slice(0, at) + to + yaml.slice(at + from.length);
  };

  it('accepts the repository workflow', () => {
    expect(conditionProblems(repo())).toEqual([]);
    const conditions = jobConditions(repo());
    expect(conditions.get('test')).toBe(CODE_IF);
    expect(conditions.get('spike-startup')).toBe(SPIKE_IF);
    expect(conditions.get('guard')).toBeNull();
  });

  // The bypass this check exists for: a manual run that skips the tests while all-passed,
  // the required check, still passes.
  it('fails when a workflow input can skip the tests', () => {
    const yaml = inJob('test', `if: ${CODE_IF}`, `if: ${CODE_IF} && !inputs.bench_only`);
    const problems = conditionProblems(yaml);
    expect(problems.some((p) => p.startsWith('test runs if'))).toBe(true);
    expect(problems.some((p) => p.includes('reads a workflow input'))).toBe(true);
  });

  it.each(['lint', 'typecheck', 'coverage', 'build', 'mask-corpus', 'bench', 'hooks-timing'])(
    'fails when %s gets another condition',
    (job) => {
      const other = "github.event_name != 'workflow_dispatch'";
      expect(conditionProblems(inJob(job, `if: ${CODE_IF}`, `if: ${other}`))).toEqual([
        `${job} runs if ${other}; it must run if ${CODE_IF}`,
      ]);
    },
  );

  it('fails when an always-on job gets a condition', () => {
    const yaml = inJob(
      'format',
      'runs-on:',
      "if: github.event_name != 'workflow_dispatch'\n    runs-on:",
    );
    expect(conditionProblems(yaml)).toHaveLength(1);
  });

  it('fails when all-passed no longer runs always', () => {
    expect(conditionProblems(inJob('all-passed', 'if: always()', 'if: success()'))).toEqual([
      'all-passed runs if success(); it must run if always()',
    ]);
  });

  it('fails when an input reaches a run step', () => {
    const yaml = inJob('test', 'run: npm test', 'run: npm test -- ${{ inputs.include_spikes }}');
    expect(conditionProblems(yaml)).toHaveLength(1);
  });

  it('fails when changes stops treating other events as a change to everything', () => {
    const yaml = inJob('changes', '*) everything "event $EVENT" ;;', '*) ;;');
    expect(conditionProblems(yaml)).toEqual([
      'changes no longer counts every path as changed for other events',
    ]);
  });

  it('fails when a spike job runs on every manual run again', () => {
    const yaml = inJob(
      'spike-startup',
      `if: ${SPIKE_IF}`,
      "if: github.event_name == 'workflow_dispatch'",
    );
    expect(conditionProblems(yaml)).toHaveLength(1);
    expect(CONDITIONAL).toContain('spike-startup');
  });
});
