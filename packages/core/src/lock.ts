// One writer at a time: a lock file holding the writer's PID and start time.
//
// A lock is stale when its process is gone, or when the PID now belongs to a process
// that started at another time (the PID was reused). A stale lock is taken over; a
// live one is never broken.

import { execFile, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  closeSync,
  fstatSync,
  linkSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import path from 'node:path';
import { errorCode, ensureDir, FILE_MODE, writeAll } from './fsutil.ts';
import { pathKey } from './paths.ts';

export interface LockInfo {
  pid: number;
  /** When the holder process started, in ms since the epoch. */
  startedAt: number;
  token: string;
}

export class LockBusyError extends Error {
  readonly holder: LockInfo | null;
  constructor(holder: LockInfo | null) {
    super(
      holder === null
        ? 'Another Relaybook process is writing.'
        : `Another Relaybook process (PID ${String(holder.pid)}) is writing.`,
    );
    this.name = 'LockBusyError';
    this.holder = holder;
  }
}

/**
 * The lock path is a link, a junction or something that isn't a plain file. A lock is never
 * made through one: on Windows, creating a file through a dangling link creates its target.
 */
export class LockUnsafeError extends Error {
  readonly file: string;
  constructor(file: string, what: string) {
    super(`The lock file ${file} is ${what}, so no lock was taken.`);
    this.name = 'LockUnsafeError';
    this.file = file;
  }
}

/** How many times in a row a lock that vanished is retried without waiting. */
const MAX_VANISHED = 20;

/** How far apart two readings of one process's start time may be. */
const START_TOLERANCE_MS = 5_000;
/** An unreadable lock file this old was left by a writer that died while creating it. */
const UNREADABLE_GRACE_MS = 10_000;

export const ownStartTime = (): number => Math.round(performance.timeOrigin);

function parseInfo(text: string): LockInfo | null {
  try {
    const v: unknown = JSON.parse(text);
    if (typeof v !== 'object' || v === null) return null;
    const { pid, startedAt, token } = v as Record<string, unknown>;
    if (!Number.isSafeInteger(pid) || (pid as number) <= 0) return null;
    if (!Number.isSafeInteger(startedAt) || typeof token !== 'string') return null;
    return { pid: pid as number, startedAt: startedAt as number, token };
  } catch {
    return null;
  }
}

export function readLock(file: string): LockInfo | null {
  try {
    return parseInfo(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: the process exists but belongs to someone else.
    return errorCode(err) === 'EPERM';
  }
}

/**
 * The start time of another process, from the OS. Null when it can't be read, which
 * callers treat as "maybe still the same process".
 */
export function processStartTime(pid: number): number | null {
  try {
    if (process.platform === 'win32') {
      const out = execFileSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `(Get-Process -Id ${String(pid)} -ErrorAction Stop).StartTime.ToUniversalTime().ToString('o')`,
        ],
        {
          encoding: 'utf8',
          timeout: 15_000,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'ignore'],
        },
      );
      const t = Date.parse(out.trim());
      return Number.isNaN(t) ? null : t;
    }
    const out = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
      encoding: 'utf8',
      timeout: 5_000,
      env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const t = Date.parse(`${out.trim()} UTC`);
    return Number.isNaN(t) ? null : t;
  } catch {
    return null;
  }
}

/**
 * `processStartTime` without blocking: the same commands, run with `execFile`, so the event
 * loop keeps turning while PowerShell or `ps` starts. Null when it can't be read.
 */
export function processStartTimeAsync(pid: number): Promise<number | null> {
  return new Promise((resolve) => {
    const done = (out: string | Buffer, suffix = ''): void => {
      const t = Date.parse(`${String(out).trim()}${suffix}`);
      resolve(Number.isNaN(t) ? null : t);
    };
    try {
      if (process.platform === 'win32') {
        execFile(
          'powershell.exe',
          [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            `(Get-Process -Id ${String(pid)} -ErrorAction Stop).StartTime.ToUniversalTime().ToString('o')`,
          ],
          { encoding: 'utf8', timeout: 15_000, windowsHide: true },
          (err, stdout) => {
            if (err === null) done(stdout);
            else resolve(null);
          },
        );
        return;
      }
      execFile(
        'ps',
        ['-o', 'lstart=', '-p', String(pid)],
        { encoding: 'utf8', timeout: 5_000, env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } },
        (err, stdout) => {
          if (err === null) done(stdout, ' UTC');
          else resolve(null);
        },
      );
    } catch {
      resolve(null);
    }
  });
}

export type LockState = 'free' | 'held' | 'stale';

export interface LockOptions {
  /** How long to wait for a busy lock. 0 means fail at once. */
  waitMs?: number;
  /** Replaced in tests. */
  startTimeOf?: (pid: number) => number | null;
}

/** Whether the lock is free, held by a live writer, or left behind by a dead one. */
export function lockState(file: string, options: LockOptions = {}): LockState {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    return errorCode(err) === 'ENOENT' ? 'free' : 'held';
  }
  const info = parseInfo(text);
  if (info === null) {
    try {
      return Date.now() - statSync(file).mtimeMs > UNREADABLE_GRACE_MS ? 'stale' : 'held';
    } catch {
      return 'free';
    }
  }
  if (info.pid === process.pid && info.startedAt === ownStartTime()) return 'held';
  if (!alive(info.pid)) return 'stale';
  const started = (options.startTimeOf ?? processStartTime)(info.pid);
  if (started !== null && Math.abs(started - info.startedAt) > START_TOLERANCE_MS) return 'stale';
  return 'held';
}

function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export interface Lock {
  readonly info: LockInfo;
  release(): void;
}

/** What is wrong with the lock path (a link, a folder, a device), or null when it is a plain file or absent. */
function unsafeKind(file: string): string | null {
  let st;
  try {
    st = lstatSync(file);
  } catch {
    return null;
  }
  if (st.isSymbolicLink()) return 'a link';
  return st.isFile() ? null : 'not a plain file';
}

function tryCreate(file: string, info: LockInfo): boolean {
  const bad = unsafeKind(file);
  if (bad !== null) throw new LockUnsafeError(file, bad);
  let fd: number;
  try {
    fd = openSync(file, 'wx', FILE_MODE);
  } catch (err) {
    if (errorCode(err) === 'EEXIST') return false;
    throw err;
  }
  try {
    // A link put in place after the check above could have sent the creation elsewhere
    // (Windows follows a dangling link). It is caught here, before anything is written.
    let at: string;
    let dir: string;
    try {
      at = realpathSync.native(file);
      dir = realpathSync.native(path.dirname(file));
    } catch {
      throw new LockUnsafeError(file, 'not where it should be');
    }
    if (pathKey(path.dirname(at)) !== pathKey(dir) || fstatSync(fd).size !== 0) {
      closeSync(fd);
      fd = -1;
      // It was just created here, empty, so it is ours to remove.
      if (pathKey(at) !== pathKey(path.join(dir, path.basename(file)))) rmSync(at, { force: true });
      throw new LockUnsafeError(file, 'a link to somewhere else');
    }
    writeAll(fd, Buffer.from(JSON.stringify(info)));
  } finally {
    if (fd >= 0) closeSync(fd);
  }
  return true;
}

/**
 * Moves a stale lock aside. If another process took the lock over between our read and
 * the rename, the rename moved its fresh lock instead, so it's linked back.
 */
function removeStale(file: string, seen: string): void {
  const aside = `${file}.${randomBytes(6).toString('hex')}.stale`;
  try {
    renameSync(file, aside);
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return;
    throw err;
  }
  try {
    if (readFileSync(aside, 'utf8') !== seen) {
      try {
        linkSync(aside, file);
      } catch {
        // Someone else holds the lock now; acquire() sees it on the next try.
      }
    }
  } finally {
    rmSync(aside, { force: true });
  }
}

/** Takes the writer lock, or throws LockBusyError. */
export function acquireLock(file: string, options: LockOptions = {}): Lock {
  ensureDir(path.dirname(file));
  const info: LockInfo = {
    pid: process.pid,
    startedAt: ownStartTime(),
    token: randomBytes(12).toString('hex'),
  };
  const deadline = Date.now() + (options.waitMs ?? 0);
  let vanished = 0;
  for (;;) {
    if (tryCreate(file, info)) break;
    let seen: string;
    try {
      seen = readFileSync(file, 'utf8');
    } catch (err) {
      // The lock vanished between two calls: try again at once, but only a few times in a row,
      // so a path that keeps failing in this way can't spin until the end of time.
      if (errorCode(err) === 'ENOENT' && ++vanished <= MAX_VANISHED) continue;
      if (Date.now() >= deadline) throw new LockBusyError(null);
      pause(100);
      continue;
    }
    const state = lockState(file, options);
    if (state === 'free') continue;
    if (state === 'stale') {
      removeStale(file, seen);
      continue;
    }
    if (Date.now() >= deadline) throw new LockBusyError(parseInfo(seen));
    pause(100);
  }

  return makeLock(file, info);
}

function makeLock(file: string, info: LockInfo): Lock {
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    process.off('exit', release);
    if (readLock(file)?.token === info.token) rmSync(file, { force: true });
  };
  process.on('exit', release);
  return { info, release };
}

export interface AsyncLockOptions {
  /** How long to wait for a busy lock, in ms. Default 2000. */
  waitMs?: number;
  /** Replaced in tests. */
  startTimeOf?: (pid: number) => Promise<number | null>;
  /** How often a busy lock is looked at again, in ms. Default 50. */
  pollMs?: number;
}

/** The longest an async acquisition waits unless told otherwise. */
export const ASYNC_LOCK_WAIT_MS = 2_000;

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/**
 * `lockState` for a caller that must not block. The lock file is a few bytes, so reading it
 * is cheap; what is slow is asking the OS when a PID's process started, so that is async,
 * and `checked` remembers a holder whose start time was already compared during this
 * acquisition, so it is asked at most once.
 */
async function lockStateAsync(
  file: string,
  options: AsyncLockOptions,
  checked: Set<string>,
): Promise<LockState> {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    return errorCode(err) === 'ENOENT' ? 'free' : 'held';
  }
  const info = parseInfo(text);
  if (info === null) {
    try {
      return Date.now() - statSync(file).mtimeMs > UNREADABLE_GRACE_MS ? 'stale' : 'held';
    } catch {
      return 'free';
    }
  }
  if (info.pid === process.pid && info.startedAt === ownStartTime()) return 'held';
  if (!alive(info.pid)) return 'stale';
  if (checked.has(info.token)) return 'held';
  checked.add(info.token);
  const started = await (options.startTimeOf ?? processStartTimeAsync)(info.pid);
  if (started !== null && Math.abs(started - info.startedAt) > START_TOLERANCE_MS) return 'stale';
  return 'held';
}

/**
 * Takes the lock like `acquireLock`, but waits with timers instead of blocking the thread,
 * so a server's event loop keeps running while it waits. It gives up with LockBusyError
 * after `waitMs` (2 s unless told otherwise).
 */
export async function acquireLockAsync(
  file: string,
  options: AsyncLockOptions = {},
): Promise<Lock> {
  ensureDir(path.dirname(file));
  const info: LockInfo = {
    pid: process.pid,
    startedAt: ownStartTime(),
    token: randomBytes(12).toString('hex'),
  };
  const deadline = Date.now() + (options.waitMs ?? ASYNC_LOCK_WAIT_MS);
  const poll = options.pollMs ?? 50;
  const checked = new Set<string>();
  let vanished = 0;
  for (;;) {
    if (tryCreate(file, info)) break;
    let seen: string;
    try {
      seen = readFileSync(file, 'utf8');
    } catch (err) {
      if (errorCode(err) === 'ENOENT' && ++vanished <= MAX_VANISHED) continue;
      if (Date.now() >= deadline) throw new LockBusyError(null);
      await sleep(poll);
      continue;
    }
    const state = await lockStateAsync(file, options, checked);
    if (state === 'free') continue;
    if (state === 'stale') {
      removeStale(file, seen);
      continue;
    }
    if (Date.now() >= deadline) throw new LockBusyError(parseInfo(seen));
    await sleep(poll);
  }
  return makeLock(file, info);
}

/** Runs a synchronous `fn` while holding the lock. */
export function withLock<T>(file: string, fn: () => T, options: LockOptions = {}): T {
  const lock = acquireLock(file, options);
  try {
    return fn();
  } finally {
    lock.release();
  }
}
