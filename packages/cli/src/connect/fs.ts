// The few file operations `connect` needs, behind an interface so a test can make any one of
// them fail at a chosen step and check that every file ends up as it was.

import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  copyFileSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  writeSync,
} from 'node:fs';
import path from 'node:path';
import { errorCode, retryBusy } from '@relaybook/core';
import { ConnectError, sha256 } from './jsonfile.ts';

export type Kind = 'file' | 'dir' | 'symlink' | 'missing';

export interface ConnectFs {
  /** The file's bytes, or null when it isn't there. */
  read(file: string): Buffer | null;
  kind(file: string): Kind;
  mkdirp(dir: string): void;
  /**
   * Writes through a temp file in the same folder and a rename. Just before the rename it
   * reads the target again and stops, writing nothing, if the target is no longer what
   * the caller saw (`expect` is its hash, or null for "not there").
   */
  write(file: string, data: Buffer, expect: string | null): void;
  copy(from: string, to: string): void;
  remove(file: string): void;
  /** Removes the folder if it is empty; says nothing if it isn't or isn't there. */
  rmdirIfEmpty(dir: string): void;
  realpath(p: string): string;
}

export const realFs: ConnectFs = {
  read(file) {
    try {
      return retryBusy(() => readFileSync(file));
    } catch (err) {
      if (errorCode(err) === 'ENOENT') return null;
      throw err;
    }
  },
  kind(file) {
    try {
      const s = lstatSync(file);
      return s.isSymbolicLink() ? 'symlink' : s.isDirectory() ? 'dir' : 'file';
    } catch (err) {
      if (errorCode(err) === 'ENOENT') return 'missing';
      throw err;
    }
  },
  mkdirp(dir) {
    mkdirSync(dir, { recursive: true });
  },
  write(file, data, expect) {
    const tmp = path.join(
      path.dirname(file),
      `.${path.basename(file)}.${randomBytes(6).toString('hex')}.tmp`,
    );
    try {
      // A new file gets the usual mode (the umask applies); a file that is replaced keeps its own.
      const fd = openSync(tmp, 'wx', 0o666);
      try {
        let at = 0;
        while (at < data.length) at += writeSync(fd, data, at, data.length - at);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      const now = realFs.read(file);
      const have = now === null ? null : sha256(now);
      if (have !== expect)
        throw new ConnectError(
          `${path.basename(file)} changed while Relaybook was working on it, so it was left as it is.`,
          'Run the command again.',
        );
      if (now !== null && process.platform !== 'win32') chmodSync(tmp, statSync(file).mode & 0o777);
      retryBusy(() => {
        renameSync(tmp, file);
      });
    } catch (err) {
      rmSync(tmp, { force: true });
      throw err;
    }
  },
  copy(from, to) {
    copyFileSync(from, to);
  },
  remove(file) {
    rmSync(file, { force: true });
  },
  rmdirIfEmpty(dir) {
    try {
      rmdirSync(dir);
    } catch {
      // Not empty, or gone: either way there is nothing to do.
    }
  },
  realpath(p) {
    return realpathSync(p);
  },
};
