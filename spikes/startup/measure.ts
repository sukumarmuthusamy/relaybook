// Measures process startup cost for hook-style entry points and checks whether a
// detached child outlives its parent. Usage:
//   node spikes/startup/measure.ts [--runs 50] [--out results.json]
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const entry = (name: string): string =>
  fileURLToPath(new URL(`./entries/${name}`, import.meta.url));

export interface Case {
  name: string;
  args: string[];
}

export const cases: Case[] = [
  { name: 'node -e ""', args: ['-e', ''] },
  { name: 'minimal esm entry', args: [entry('minimal.mjs')] },
  { name: 'esm entry with compile cache', args: [entry('compile-cache.mjs')] },
  { name: 'esm entry importing node:sqlite', args: [entry('sqlite.mjs')] },
];

export interface Timing {
  name: string;
  runs: number;
  p50Ms: number;
  p95Ms: number;
  minMs: number;
  maxMs: number;
}

export function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) throw new Error('no samples');
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  const value = sorted[rank - 1];
  if (value === undefined) throw new Error('rank out of range');
  return value;
}

const round = (n: number): number => Math.round(n * 10) / 10;

export function measure(c: Case, runs: number, env: NodeJS.ProcessEnv): Timing {
  const samples: number[] = [];
  // One warm-up run so the first sample doesn't include a cold disk cache.
  for (let i = 0; i <= runs; i++) {
    const start = performance.now();
    const result = spawnSync(process.execPath, c.args, { env, windowsHide: true, stdio: 'pipe' });
    const elapsed = performance.now() - start;
    if (result.status !== 0) {
      throw new Error(`${c.name} exited with ${String(result.status)}: ${String(result.stderr)}`);
    }
    if (i > 0) samples.push(elapsed);
  }
  samples.sort((a, b) => a - b);
  return {
    name: c.name,
    runs,
    p50Ms: round(percentile(samples, 50)),
    p95Ms: round(percentile(samples, 95)),
    minMs: round(percentile(samples, 0)),
    maxMs: round(percentile(samples, 100)),
  };
}

export interface DetachResult {
  parentExitMs: number;
  childSurvived: boolean;
}

export async function detachedChildSurvives(dir: string): Promise<DetachResult> {
  const marker = join(dir, `detach-${String(process.pid)}-${String(Date.now())}.txt`);
  const start = performance.now();
  const parent = spawnSync(process.execPath, [entry('detach-parent.mjs'), marker], {
    windowsHide: true,
    stdio: 'pipe',
  });
  const parentExitMs = round(performance.now() - start);
  if (parent.status !== 0) throw new Error(`detach parent failed: ${String(parent.stderr)}`);
  const deadline = Date.now() + 5000;
  while (!existsSync(marker) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
  }
  return { parentExitMs, childSurvived: existsSync(marker) };
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: { runs: { type: 'string', default: '50' }, out: { type: 'string' } },
  });
  const runs = Number(values.runs);
  if (!Number.isInteger(runs) || runs < 1) throw new Error('--runs must be a positive integer');
  const dir = mkdtempSync(join(tmpdir(), 'relaybook-startup-'));
  try {
    const env = { ...process.env, RELAYBOOK_SPIKE_CACHE_DIR: join(dir, 'compile-cache') };
    const timings = cases.map((c) => measure(c, runs, env));
    const detach = await detachedChildSurvives(dir);
    const report = {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      date: new Date().toISOString(),
      timings,
      detach,
    };
    const json = `${JSON.stringify(report, null, 2)}\n`;
    if (values.out !== undefined) writeFileSync(values.out, json);
    process.stdout.write(json);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

if (import.meta.main) await main();
