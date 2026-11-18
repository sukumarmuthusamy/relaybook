export * from './input.ts';
export * from './reasons.ts';
export * from './run.ts';
export * from './spool.ts';
export * from './start.ts';

import { fileURLToPath } from 'node:url';

/**
 * The path of the hook entry: `hook.js` next to the built package, or `hook.ts` when
 * running from source. `connect` writes this path into a tool's hook configuration.
 */
export function hookEntryPath(): string {
  const here = fileURLToPath(import.meta.url);
  return here.replace(/index\.(js|ts)$/, (_m, ext: string) => `hook.${ext}`);
}
