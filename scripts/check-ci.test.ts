import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CONDITIONAL, EXPECTED, jobProblems, parseWorkflow, resultProblems } from './check-ci.ts';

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
