export * from './input.ts';
export * from './reasons.ts';
export * from './run.ts';
export * from './spool.ts';
export * from './start.ts';

import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The path of the hook entry `connect` writes into a tool's hook configuration.
 *
 * - From source: `hook.ts` next to this file.
 * - From the installed `relaybook` package, where this code is bundled into `dist/`:
 *   `dist/hooks/hook.js`.
 * - From a built checkout: the bundle in `packages/hooks/dist/bundle/hook.js`, one file and a
 *   few chunks built by `scripts/bundle-hook.ts`.
 * - Otherwise `hook.js` next to the built package, which isn't bundled.
 *
 * `here` is this module's own path; tests pass another one.
 */
export function hookEntryPath(here = fileURLToPath(import.meta.url)): string {
  const dir = path.dirname(here);
  if (here.endsWith('.ts')) return path.join(dir, 'hook.ts');
  for (const candidate of [path.join(dir, 'hooks', 'hook.js'), path.join(dir, 'bundle', 'hook.js')])
    if (existsSync(candidate)) return candidate;
  return path.join(dir, 'hook.js');
}
