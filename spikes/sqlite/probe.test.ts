import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'vitest';
import { driver } from './driver.ts';
import { probes } from './probes.ts';

const driverModule = new URL('./driver.ts', import.meta.url).href;
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    // Windows can hold SQLite files briefly after close.
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe(`sqlite probes (${driver.name})`, () => {
  for (const probe of probes) {
    it(probe.name, async () => {
      const dir = mkdtempSync(join(tmpdir(), 'relaybook-sqlite-'));
      dirs.push(dir);
      await probe.run({ driver, driverModule, dir });
    });
  }
});
