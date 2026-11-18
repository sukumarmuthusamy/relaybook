// Bundles the hook entry into a few files in `packages/hooks/dist/bundle/`: the entry,
// `hook.js`, and the chunks it loads on demand.
//
//   node scripts/bundle-hook.ts
//
// A session start used to spend much of its time opening many small files (core, the adapters
// and the hook). A handful of files is opened instead, which cut the median start by about
// 40 ms where opening a file is slow (Windows). The chunks keep the hook's lazy loading: a
// stop loads the entry only, and SQLite loads with the chunk that uses it. The bundle holds
// only this repository's own code: Node's built-in modules stay external, and the hook
// imports no other package. The script fails if anything else would be bundled, so a
// dependency can't enter the hook unnoticed.
//
// The bundle is built from source (the `source` export condition), so it doesn't depend on
// the other packages having been built first. It is plain, unminified ESM so it can be read.

import { readdirSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

/** The folder, under the hooks package's `dist`, that holds the bundle. */
export const BUNDLE_DIR = 'bundle';
/** The bundle's entry: the file `connect` writes into a tool's hook configuration. */
export const BUNDLE_ENTRY = 'hook.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Paths of the inputs a bundle used, relative to the repository, with forward slashes. */
export function inputsOf(metafile: { inputs: Record<string, unknown> }): string[] {
  return Object.keys(metafile.inputs).map((p) => p.replaceAll('\\', '/'));
}

/** The inputs that aren't this repository's own packages (empty when the bundle is clean). */
export function foreignInputs(inputs: readonly string[]): string[] {
  return inputs.filter((p) => !p.startsWith('packages/') || p.includes('node_modules/'));
}

/** Builds the bundle into `outDir` (the hooks package's `dist/bundle` unless a test says otherwise). */
export async function bundleHook(
  outDir = path.join(ROOT, 'packages', 'hooks', 'dist', BUNDLE_DIR),
  root = ROOT,
): Promise<{ files: string[]; bytes: number }> {
  // No chunk of an earlier build is left behind.
  rmSync(outDir, { recursive: true, force: true });
  const result = await build({
    absWorkingDir: root,
    entryPoints: ['packages/hooks/src/hook.ts'],
    outdir: outDir,
    entryNames: '[name]',
    chunkNames: 'chunk-[hash]',
    bundle: true,
    splitting: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    conditions: ['source'],
    sourcemap: false,
    minify: false,
    legalComments: 'none',
    metafile: true,
    logLevel: 'warning',
  });
  const foreign = foreignInputs(inputsOf(result.metafile));
  if (foreign.length > 0) {
    throw new Error(
      `the hook bundle would include code from outside packages/: ${foreign.join(', ')}`,
    );
  }
  const files = readdirSync(outDir).sort();
  const bytes = files.reduce((n, f) => n + statSync(path.join(outDir, f)).size, 0);
  return { files, bytes };
}

if (
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  bundleHook().then(
    ({ files, bytes }) => {
      process.stdout.write(
        `bundled ${String(files.length)} files, ${String(bytes)} bytes: ${files.join(' ')}\n`,
      );
    },
    (err: unknown) => {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    },
  );
}
