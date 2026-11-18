#!/usr/bin/env node
// The hook entry a coding tool runs: `node hook.js <tool> <event>`, JSON on stdin.
//
// It always exits 0. On any error, bad input or timeout, stdout is empty and one line with
// a short code goes to logs/hook.jsonl. A timer ends the process if stdin never closes or
// the work runs long. The timer can't interrupt a call that blocks the thread (a file
// system that hangs), so the tool's own timeout, which `connect` writes above these
// limits, is the last guard for that case.
//
// Only `node:fs`-level modules load for a stop. Core, the adapters and SQLite load for a
// session start, and for the background sync that a stop starts.

import { fileURLToPath } from 'node:url';
import { HARD_LIMIT_MS, runHook, syncFailureCode } from './run.ts';
import { isHookEvent, MAX_STDIN } from './input.ts';
import { dataRoot, logCode } from './spool.ts';

const [tool = '', event = ''] = process.argv.slice(2);
const root = dataRoot(process.env);

/** Prints what there is to print, then exits 0. The timer below ends a pipe that never drains. */
function done(out = ''): void {
  if (out === '') process.exit(0);
  process.stdout.write(out, () => {
    process.exit(0);
  });
}

async function startSync(): Promise<void> {
  const { spawn } = await import('node:child_process');
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), 'sync'], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: process.env,
  });
  child.on('error', () => {
    // The sync is a convenience: the next sync takes the spool.
  });
  child.unref();
}

async function backgroundSync(): Promise<void> {
  process.removeAllListeners('warning');
  try {
    const { loadRuntime } = await import('./runtime.ts');
    const [core, adapters] = await Promise.all([
      import('@relaybook/core'),
      import('@relaybook/adapters'),
    ]);
    const rt = loadRuntime(process.env, core, adapters);
    core.sync({
      home: rt.home,
      adapters: rt.adapters,
      masker: rt.masker,
      log: rt.log,
      projects: rt.projects,
    });
  } catch (err) {
    const code = syncFailureCode(err);
    if (code !== null) logCode(root, 'sync', 'sync', code, Date.now());
  }
}

function readStdin(): Promise<string> {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) {
      resolve('');
      return;
    }
    let text = '';
    let size = 0;
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk: string) => {
      size += chunk.length;
      if (size <= MAX_STDIN) text += chunk;
    });
    process.stdin.on('end', () => {
      resolve(size <= MAX_STDIN ? text : '');
    });
    process.stdin.on('error', () => {
      resolve('');
    });
  });
}

async function main(): Promise<void> {
  if (tool === 'sync') {
    await backgroundSync();
    done();
    return;
  }
  const limit = isHookEvent(event) ? HARD_LIMIT_MS[event] : 1_000;
  setTimeout(() => {
    logCode(root, tool, event, 'timeout', Date.now());
    process.exit(0);
  }, limit);
  // Node 24 before 24.15 warns when SQLite loads; the warning is no use to the tool.
  process.removeAllListeners('warning');
  const out = await runHook(tool, event, await readStdin(), {
    env: process.env,
    now: Date.now,
    ...(process.env['RELAYBOOK_HOOK_SYNC'] === '0' ? {} : { startSync }),
    onError: (code) => {
      logCode(root, tool, event, code, Date.now());
    },
  });
  done(out);
}

main().catch(() => {
  logCode(root, tool, event, 'error', Date.now());
  process.exit(0);
});
