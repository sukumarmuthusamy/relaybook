export * from './input.ts';
export * from './reasons.ts';
export * from './run.ts';
export * from './spool.ts';
export * from './start.ts';

import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The path of the hook entry `connect` writes into a tool's hook configuration: the bundle
 * (`bundle/hook.js`, one file and a few chunks, built by `scripts/bundle-hook.ts`) when the
 * package is built, `hook.js` next to the built package when it isn't bundled, or `hook.ts`
 * when running from source.
 */
export function hookEntryPath(): string {
  const here = fileURLToPath(import.meta.url);
  if (here.endsWith('.ts')) return path.join(path.dirname(here), 'hook.ts');
  const bundle = path.join(path.dirname(here), 'bundle', 'hook.js');
  return existsSync(bundle) ? bundle : path.join(path.dirname(here), 'hook.js');
}
