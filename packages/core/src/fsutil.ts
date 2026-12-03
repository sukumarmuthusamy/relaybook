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
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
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

/**
 * POSIX: creates `file`, empty and 0600, if nothing is there, so a writer that only opens it
 * later (SQLite) finds a private file and never makes one with its own default mode. Anything
 * already there, a link included, is left as it is; so is a failure, which the writer that
 * opens it next reports in its own words.
 */
export function createPrivateFile(file: string): void {
  if (!POSIX) return;
  try {
    closeSync(openSync(file, 'wx', FILE_MODE));
  } catch {
    // There already, or the folder is missing: either way, not this function's to report.
  }
}

/**
 * POSIX: takes the group and other bits off one file or folder that has them, keeping the
 * owner's. Only a real file or folder that this user owns: the path is opened without
 * following a link (O_NOFOLLOW), and anything else is left alone. A file with more than one
 * hard link is left alone too, because its mode is also the mode of a file somewhere else.
 * Returns true if it changed the mode.
 */
export function tightenMode(p: string): boolean {
  if (!POSIX) return false;
  let fd: number;
  try {
    fd = openSync(p, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return false; // gone, a link, or not readable by its owner: leave it
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() && !st.isDirectory()) return false;
    if (st.uid !== process.getuid?.()) return false;
    if (st.isFile() && st.nlink > 1) return false;
    if ((st.mode & 0o077) === 0) return false;
    fchmodSync(fd, st.mode & 0o700);
    return true;
  } catch {
    return false;
  } finally {
    closeSync(fd);
  }
}

/**
 * POSIX: `tightenMode` on a folder of the data folder and everything in it. A link is never
 * followed, whether it points at a file or a folder. Only what `lstat` shows open is opened
 * and checked again; a closed folder is still walked, since what is in it may be open.
 * Returns how many modes it changed.
 */
export function tightenTree(dir: string): number {
  if (!POSIX) return 0;
  let top;
  try {
    top = lstatSync(dir);
  } catch {
    return 0;
  }
  if (!top.isDirectory()) return 0;
  let n = loose(top) && tightenMode(dir) ? 1 : 0;
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return n;
  }
  for (const name of names) {
    const p = path.join(dir, name);
    let st;
    try {
      st = lstatSync(p);
    } catch {
      continue;
    }
    if (st.isDirectory()) n += tightenTree(p);
    else if (st.isFile() && loose(st) && tightenMode(p)) n++;
  }
  return n;
}

/** Whether a mode gives group or others any access. */
const loose = (st: { mode: number }): boolean => (st.mode & 0o077) !== 0;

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
