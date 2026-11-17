import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  acquireLock,
  LockBusyError,
  lockState,
  ownStartTime,
  processStartTime,
  readLock,
  withLock,
} from './lock.ts';

let dir: string;
let file: string;
const children: ChildProcess[] = [];

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'rb-lock-'));
  file = path.join(dir, 'lock');
});
afterEach(() => {
  for (const c of children.splice(0)) c.kill('SIGKILL');
  rmSync(dir, { recursive: true, force: true });
});

const lockModule = pathToFileURL(path.join(import.meta.dirname, 'lock.ts')).href;

/** Starts a process that takes the lock, prints "held", and waits until killed or told to exit. */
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

describe('lock in one process', () => {
  it('is taken, reported as held, and released', () => {
    expect(lockState(file)).toBe('free');
    const lock = acquireLock(file);
    expect(readLock(file)).toEqual(lock.info);
    expect(lock.info.pid).toBe(process.pid);
    expect(lockState(file)).toBe('held');
    lock.release();
    lock.release();
    expect(existsSync(file)).toBe(false);
  });

  it('is busy for a second taker in the same process', () => {
    const lock = acquireLock(file);
    expect(() => acquireLock(file)).toThrow(LockBusyError);
    lock.release();
  });

  it("doesn't remove a lock that someone else took over", () => {
    const lock = acquireLock(file);
    writeFileSync(file, JSON.stringify({ ...lock.info, token: 'someone-else' }));
    lock.release();
    expect(existsSync(file)).toBe(true);
  });

  it('withLock releases after an error', () => {
    expect(() =>
      withLock(file, () => {
        throw new Error('boom');
      }),
    ).toThrow('boom');
    expect(existsSync(file)).toBe(false);
  });

  it('takes over a lock whose PID was reused by a later process', () => {
    // Our own PID, but a start time a minute off: the PID now belongs to another process.
    writeFileSync(
      file,
      JSON.stringify({ pid: process.pid, startedAt: ownStartTime() - 60_000, token: 'old' }),
    );
    expect(lockState(file, { startTimeOf: () => ownStartTime() })).toBe('stale');
    const lock = acquireLock(file, { startTimeOf: () => ownStartTime() });
    expect(readLock(file)?.token).toBe(lock.info.token);
    lock.release();
    expect(readdirSync(dir)).toEqual([]);
  });

  it("treats a live PID as held when its start time can't be read", () => {
    writeFileSync(file, JSON.stringify({ pid: process.pid, startedAt: 1, token: 'x' }));
    expect(lockState(file, { startTimeOf: () => null })).toBe('held');
  });

  it('treats an unreadable lock as held at first and stale once old', () => {
    writeFileSync(file, 'not json');
    expect(lockState(file)).toBe('held');
    const old = new Date(Date.now() - 60_000);
    utimesSync(file, old, old);
    expect(lockState(file)).toBe('stale');
    acquireLock(file).release();
  });
});

describe('lock across processes', () => {
  it('reads the start time of a running process', () => {
    const t = processStartTime(process.pid);
    expect(t).not.toBeNull();
    expect(Math.abs((t ?? 0) - ownStartTime())).toBeLessThan(5_000);
  });

  it('is busy while another process holds it, and free after a clean exit', async () => {
    const child = await holder();
    expect(lockState(file)).toBe('held');
    expect(() => acquireLock(file)).toThrow(LockBusyError);
    try {
      acquireLock(file);
    } catch (err) {
      expect((err as LockBusyError).holder?.pid).toBe(child.pid);
    }
    child.stdin?.write('x');
    await exited(child);
    expect(existsSync(file)).toBe(false);
    acquireLock(file).release();
  });

  it('recovers a lock left by a killed process', async () => {
    const child = await holder();
    child.kill('SIGKILL');
    await exited(child);
    expect(existsSync(file)).toBe(true);
    expect(lockState(file)).toBe('stale');
    const lock = acquireLock(file);
    expect(lock.info.pid).toBe(process.pid);
    lock.release();
  });

  it('waits for a holder that lets go', async () => {
    await holder(300);
    expect(() => acquireLock(file)).toThrow(LockBusyError);
    const lock = acquireLock(file, { waitMs: 10_000 });
    expect(lock.info.pid).toBe(process.pid);
    lock.release();
  });
});
