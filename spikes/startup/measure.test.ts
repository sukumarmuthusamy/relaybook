import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { cases, detachedChildSurvives, measure, percentile } from './measure.ts';

const dir = mkdtempSync(join(tmpdir(), 'relaybook-startup-test-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('startup spike', () => {
  it('computes nearest-rank percentiles', () => {
    const sorted = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    expect(percentile(sorted, 0)).toBe(1);
    expect(percentile(sorted, 50)).toBe(5);
    expect(percentile(sorted, 95)).toBe(10);
    expect(percentile([7], 95)).toBe(7);
    expect(() => percentile([], 50)).toThrow();
  });

  it('runs every case', () => {
    const env = { ...process.env, RELAYBOOK_SPIKE_CACHE_DIR: join(dir, 'cache') };
    for (const c of cases) {
      const t = measure(c, 2, env);
      expect(t.runs).toBe(2);
      expect(t.p50Ms).toBeGreaterThan(0);
      expect(t.p95Ms).toBeGreaterThanOrEqual(t.p50Ms);
    }
  });

  it('a detached child outlives its parent', async () => {
    const result = await detachedChildSurvives(dir);
    expect(result.childSurvived).toBe(true);
  });
});
