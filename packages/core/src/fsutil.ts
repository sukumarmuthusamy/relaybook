// File helpers for Relaybook-managed storage.
//
// Folders are created 0700 and files 0600, and the mode is set again on every write,
// because a umask or an editor can widen it. On Windows these modes mean nothing:
// access comes from the folder's ACL, which `doctor` checks.

import { randomBytes } from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  closeSync,
  fstatSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs';
import path from 'node:path';

export const DIR_MODE = 0o700;
export const FILE_MODE = 0o600;

const POSIX = process.platform !== 'win32';

export function errorCode(err: unknown): string | undefined {
  if (typeof err === 'object' && err !== null && 'code' in err && typeof err.code === 'string') {
    return err.code;
  }
  return undefined;
}

/** Errors Windows returns while another process (an editor, a scanner) has the file open. */
const TRANSIENT = new Set(['EBUSY', 'EPERM', 'EACCES']);

function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Runs `fn`, retrying with backoff on EBUSY, EPERM and EACCES on Windows. Elsewhere those
 * errors are real permission problems, so they're thrown straight away.
 */
export function retryBusy<T>(
  fn: () => T,
  attempts = 6,
  platform: NodeJS.Platform = process.platform,
): T {
  for (let i = 1; ; i++) {
    try {
      return fn();
    } catch (err) {
      const code = errorCode(err);
      if (platform !== 'win32' || code === undefined || !TRANSIENT.has(code) || i >= attempts)
        throw err;
      pause(10 * 2 ** i);
    }
  }
}

export function ensureDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: DIR_MODE });
  if (POSIX) chmodSync(dir, DIR_MODE);
}

function secure(file: string): void {
  if (POSIX) chmodSync(file, FILE_MODE);
}

/** Writes a whole file through a temp file and a rename, so readers never see half of it. */
export function writeFileAtomic(file: string, data: string | Uint8Array): void {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    const fd = openSync(tmp, 'w', FILE_MODE);
    try {
      writeAll(fd, typeof data === 'string' ? Buffer.from(data, 'utf8') : data);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    secure(tmp);
    retryBusy(() => {
      renameSync(tmp, file);
    });
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

/** Appends to a file opened in append mode, creating it 0600 if needed. */
export function appendFileSecure(file: string, data: string): void {
  ensureDir(path.dirname(file));
  retryBusy(() => {
    appendFileSync(file, data, { mode: FILE_MODE });
  });
  secure(file);
}

export function writeAll(fd: number, buf: Uint8Array): void {
  let written = 0;
  while (written < buf.length) written += writeSync(fd, buf, written, buf.length - written);
}

/** True when the file is missing, empty, or ends with a newline. */
export function endsWithNewline(file: string): boolean {
  let fd: number;
  try {
    fd = openSync(file, 'r');
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return true;
    throw err;
  }
  try {
    const { size } = fstatSync(fd);
    if (size === 0) return true;
    const last = Buffer.alloc(1);
    readSync(fd, last, 0, 1, size - 1);
    return last[0] === 0x0a;
  } finally {
    closeSync(fd);
  }
}
