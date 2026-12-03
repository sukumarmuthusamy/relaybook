// What a hook writes in the data folder is for the user alone on POSIX, whatever the umask.

import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseInput } from './input.ts';
import { appendSpool, claimSync, logCode } from './spool.ts';

const NOW = Date.UTC(2026, 10, 17, 12);
const mode = (p: string): number => statSync(p).mode & 0o777;

let root: string;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'rb-hook-modes-'));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe.runIf(process.platform !== 'win32')('hook files on POSIX', () => {
  for (const mask of [0o022, 0o000]) {
    it(`are owner-only with umask ${mask.toString(8).padStart(3, '0')}`, () => {
      const was = process.umask(mask);
      try {
        const home = path.join(root, `home ${String(mask)}`);
        const input = parseInput(
          'codex',
          'Stop',
          JSON.stringify({ session_id: 'abc', cwd: root, hook_event_name: 'Stop' }),
        );
        if (input === null) throw new Error('input');
        appendSpool(home, input, { reason: 'done', detail: null, source: 'hook:Stop' }, NOW);
        expect(claimSync(home, NOW)).toBe(true);
        logCode(home, 'codex', 'Stop', 'timeout', NOW);
        expect(mode(path.join(home, 'spool'))).toBe(0o700);
        expect(mode(path.join(home, 'spool', 'codex.jsonl'))).toBe(0o600);
        expect(mode(path.join(home, 'spool', '.sync'))).toBe(0o600);
        expect(mode(path.join(home, 'logs'))).toBe(0o700);
        expect(mode(path.join(home, 'logs', 'hook.jsonl'))).toBe(0o600);
      } finally {
        process.umask(was);
      }
    });
  }
});
