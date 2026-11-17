import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { runBench } from './bench.ts';
import { driver } from './driver.ts';

const dir = mkdtempSync(join(tmpdir(), 'relaybook-bench-test-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('bench (small run)', () => {
  it('counts optimize and the WAL checkpoint as part of the build', () => {
    const result = runBench(driver, { rows: 200, passages: 600, queries: 6, seed: 1 }, dir);
    expect(typeof result.build.finalizeSeconds).toBe('number');
    expect(result.build.finalizeSeconds).toBeGreaterThanOrEqual(0);
    // Values are rounded to 0.01 s, so allow one rounding step either way.
    expect(result.build.seconds + 0.02).toBeGreaterThanOrEqual(
      result.insert.seconds + result.build.finalizeSeconds,
    );
    expect(result.query.count).toBe(6);
    expect(result.dbBytes).toBeGreaterThan(0);
  });
});
