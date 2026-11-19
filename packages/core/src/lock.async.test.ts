import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  acquireLockAsync,
  LockBusyError,
  lockState,
  ownStartTime,
  processStartTimeAsync,
  readLock,
} from './lock.ts';

let dir: string;
let file: string;
const children: ChildProcess[] = [];

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'rb-lock-async-'));
  file = path.join(dir, 'lock');
});
afterEach(() => {
  for (const c of children.splice(0)) c.kill('SIGKILL');
  rmSync(dir, { recursive: true, force: true });
});

const lockModule = pathToFileURL(path.join(import.meta.dirname, 'lock.ts')).href;

/** Starts a process that takes the lock, prints "held", and exits after `releaseAfterMs`. */
async function holder(releaseAfterMs?: number): Promise<ChildProcess> {
  const script = `
    import { acquireLock } from ${JSON.stringify(lockModule)};
    acquireLock(${JSON.stringify(file)});
    process.stdout.write('held\\n');
    process.stdin.on('data', () => process.exit(0));
    ${releaseAfterMs === undefined ? '' : `setTimeout(() => process.exit(0), ${String(releaseAfterMs)});`}
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  children.push(child);
  await new Promise<void>((resolve, reject) => {
    child.stdout.on('data', (d: Buffer) => {
      if (d.toString().includes('held')) resolve();
    });
    child.on('exit', (code) => {
      reject(new Error(`holder exited early with ${String(code)}`));
    });
  });
  return child;
}

const exited = (c: ChildProcess): Promise<void> =>
  new Promise((resolve) => {
    if (c.exitCode !== null || c.signalCode !== null) resolve();
    else
      c.on('exit', () => {
        resolve();
      });
  });

describe('acquireLockAsync', () => {
  it('takes a free lock and releases it', async () => {
    const lock = await acquireLockAsync(file);
    expect(readLock(file)).toEqual(lock.info);
    expect(lockState(file)).toBe('held');
    lock.release();
    expect(existsSync(file)).toBe(false);
  });

  it('is busy for a second taker in the same process, after the wait', async () => {
    const lock = await acquireLockAsync(file);
    const t0 = Date.now();
    await expect(acquireLockAsync(file, { waitMs: 150, pollMs: 20 })).rejects.toThrow(
      LockBusyError,
    );
    expect(Date.now() - t0).toBeGreaterThanOrEqual(140);
    lock.release();
  });

  it('gives up after its bound while another process holds the lock', async () => {
    await holder();
    const t0 = Date.now();
    await expect(acquireLockAsync(file, { waitMs: 300 })).rejects.toThrow(LockBusyError);
    // The bound, plus the one async look at the holder's start time (PowerShell on Windows).
    expect(Date.now() - t0).toBeLessThan(5_000);
  });

  it('waits for a holder that lets go', async () => {
    await holder(400);
    const lock = await acquireLockAsync(file, { waitMs: 10_000 });
    expect(lock.info.pid).toBe(process.pid);
    lock.release();
  });

  it('recovers a lock left by a killed process', async () => {
    const child = await holder();
    child.kill('SIGKILL');
    await exited(child);
    expect(existsSync(file)).toBe(true);
    const lock = await acquireLockAsync(file);
    expect(lock.info.pid).toBe(process.pid);
    lock.release();
  });

  it('takes over a lock whose PID was reused by a later process', async () => {
    writeFileSync(
      file,
      JSON.stringify({ pid: process.pid, startedAt: ownStartTime() - 60_000, token: 'old' }),
    );
    const lock = await acquireLockAsync(file, {
      startTimeOf: () => Promise.resolve(ownStartTime()),
    });
    expect(readLock(file)?.token).toBe(lock.info.token);
    lock.release();
  });

  it("treats a live PID as held when its start time can't be read", async () => {
    writeFileSync(file, JSON.stringify({ pid: process.pid, startedAt: 1, token: 'x' }));
    await expect(
      acquireLockAsync(file, { waitMs: 100, pollMs: 20, startTimeOf: () => Promise.resolve(null) }),
    ).rejects.toThrow(LockBusyError);
  });

  it("asks the OS for the holder's start time once per acquisition, not once per poll", async () => {
    const child = await holder();
    const info = readLock(file);
    expect(info).not.toBeNull();
    let asked = 0;
    await expect(
      acquireLockAsync(file, {
        waitMs: 500,
        pollMs: 20,
        startTimeOf: () => {
          asked++;
          return Promise.resolve(info?.startedAt ?? null);
        },
      }),
    ).rejects.toThrow(LockBusyError);
    expect(asked).toBe(1);
    child.stdin?.write('x');
    await exited(child);
  });

  it('keeps the event loop turning while it waits for a holder', async () => {
    await holder(1_500);
    let last = performance.now();
    let worst = 0;
    const ticker = setInterval(() => {
      const now = performance.now();
      worst = Math.max(worst, now - last);
      last = now;
    }, 10);
    try {
      const lock = await acquireLockAsync(file, { waitMs: 10_000 });
      lock.release();
      // Let the timer run once more: after a blocked wait, the late tick is where the gap shows.
      await new Promise((resolve) => setTimeout(resolve, 30));
    } finally {
      clearInterval(ticker);
    }
    // A thread stuck in Atomics.wait or a synchronous PowerShell would show as one gap as long
    // as the wait itself, here about 1.5 seconds, because nothing else runs meanwhile. Timers
    // firing late on a busy CI machine reached 294 ms once (macOS, Node 26), so the bound sits
    // between that and the blocked case.
    expect(worst).toBeLessThan(900);
  });

  it('reads the start time of a running process without blocking', async () => {
    const t = await processStartTimeAsync(process.pid);
    expect(t).not.toBeNull();
    expect(Math.abs((t ?? 0) - ownStartTime())).toBeLessThan(5_000);
    expect(await processStartTimeAsync(2 ** 22 + 12_345)).toBeNull();
  });

  it('is one lock for both ways of taking it', async () => {
    const lock = await acquireLockAsync(file);
    const { acquireLock } = await import('./lock.ts');
    expect(() => acquireLock(file)).toThrow(LockBusyError);
    lock.release();
    mkdtempSync(path.join(dir, 'x-'));
    acquireLock(file).release();
  });
});
