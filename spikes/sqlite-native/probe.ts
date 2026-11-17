// Runs the shared sqlite probes against better-sqlite3 and prints one JSON report.
// Exits 1 if any probe fails. Usage: node probe.ts [--out file]
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { probes } from '../sqlite/probes.ts';
import { driver } from './driver.ts';

const { values } = parseArgs({ options: { out: { type: 'string' } } });
const driverModule = new URL('./driver.ts', import.meta.url).href;
const results: { name: string; ok: boolean; ms: number; error?: string }[] = [];

for (const probe of probes) {
  const dir = mkdtempSync(join(tmpdir(), 'relaybook-sqlite-native-'));
  const start = performance.now();
  try {
    await probe.run({ driver, driverModule, dir });
    results.push({ name: probe.name, ok: true, ms: Math.round(performance.now() - start) });
  } catch (error) {
    results.push({
      name: probe.name,
      ok: false,
      ms: Math.round(performance.now() - start),
      error: error instanceof Error ? error.message : String(error),
    });
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

const report = {
  driver: driver.name,
  node: process.version,
  platform: process.platform,
  arch: process.arch,
  date: new Date().toISOString(),
  passed: results.filter((r) => r.ok).length,
  failed: results.filter((r) => !r.ok).length,
  results,
};
const json = `${JSON.stringify(report, null, 2)}\n`;
if (values.out !== undefined) writeFileSync(values.out, json);
process.stdout.write(json);
process.exitCode = report.failed === 0 ? 0 : 1;
