// The few file operations `connect` needs, behind an interface so a test can make any one of
// them fail at a chosen step and check that every file ends up as it was.

import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  fchmodSync,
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
/** Whose file it is: the user's, in a project, or Relaybook's own, in its data folder. */
export type Access = 'project' | 'private';

const POSIX = process.platform !== 'win32';

/**
 * Writes `data` to a new temp file next to `file`, runs `check` with the temp file's path,
 * then renames the temp file over `file`. A link at `file` is replaced, never followed.
 */
function replaceFile(
  file: string,
  data: Buffer,
  access: Access,
  check: (tmp: string) => void,
): void {
  const tmp = path.join(
    path.dirname(file),
    `.${path.basename(file)}.${randomBytes(6).toString('hex')}.tmp`,
  );
  try {
    const fd = openSync(tmp, 'wx', access === 'private' ? 0o600 : 0o666);
    try {
      // The umask can only take bits away, so 0600 is never wider; this puts back owner bits
      // an unusual umask took.
      if (access === 'private' && POSIX) fchmodSync(fd, 0o600);
      let at = 0;
      while (at < data.length) at += writeSync(fd, data, at, data.length - at);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    check(tmp);
    retryBusy(() => {
      renameSync(tmp, file);
    });
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

export interface ConnectFs {
  /** The file's bytes, or null when it isn't there. */
  read(file: string): Buffer | null;
  kind(file: string): Kind;
  mkdirp(dir: string): void;
  /**
   * Writes through a temp file in the same folder and a rename. Just before the rename it
   * reads the target again and stops, writing nothing, if the target is no longer what
   * the caller saw (`expect` is its hash, or null for "not there").
   *
   * A `project` file is the user's: a new one gets the usual mode (the umask applies), and
   * one that is replaced keeps its own. A `private` file is Relaybook's, in its data folder:
   * the temp file is made 0600 on POSIX, so the file is never readable by others, even for a
   * moment, and a replaced one that was open is closed.
   */
  write(file: string, data: Buffer, expect: string | null, access?: Access): void;
  /** Copies a project file into the data folder: a `private` file, whatever the original's mode. */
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
  write(file, data, expect, access = 'project') {
    replaceFile(file, data, access, (tmp) => {
      const now = realFs.read(file);
      const have = now === null ? null : sha256(now);
      if (have !== expect)
        throw new ConnectError(
          `${path.basename(file)} changed while Relaybook was working on it, so it was left as it is.`,
          'Run the command again.',
        );
      // A project file that is replaced keeps its own mode.
      if (access === 'project' && now !== null && POSIX)
        chmodSync(tmp, statSync(file).mode & 0o777);
    });
  },
  copy(from, to) {
    const data = retryBusy(() => readFileSync(from));
    replaceFile(to, data, 'private', () => undefined);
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
