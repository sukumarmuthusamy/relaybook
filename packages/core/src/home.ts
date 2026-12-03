// Where Relaybook keeps its data: RELAYBOOK_HOME, or ~/.relaybook.

import { homedir } from 'node:os';
import path from 'node:path';
import { ensureDir } from './fsutil.ts';
import { canonicalPath } from './paths.ts';

export interface Home {
  root: string;
  journal: string;
  index: string;
  cursors: string;
  config: string;
  logs: string;
  lock: string;
  tombstones: string;
  /** Where hooks leave one line per stop, until a sync moves them into the journal. */
  spool: string;
  /** The review logs, one file per project, and the lock their writers share. */
  reviews: string;
  reviewLock: string;
  /** `connect`'s records of what it changed in each project, and its backups. */
  connect: string;
}

export class HomeError extends Error {
  readonly fix: string;
  constructor(message: string, fix: string) {
    super(message);
    this.name = 'HomeError';
    this.fix = fix;
  }
}

export function homeAt(root: string): Home {
  const join = (...p: string[]): string => path.join(root, ...p);
  return {
    root,
    journal: join('journal'),
    index: join('index.db'),
    cursors: join('cursors.json'),
    config: join('config.json'),
    logs: join('logs'),
    lock: join('lock'),
    tombstones: join('tombstones.jsonl'),
    spool: join('spool'),
    reviews: join('reviews'),
    reviewLock: join('reviews', '.lock'),
    connect: join('connect'),
  };
}

/**
 * Finds the data folder. RELAYBOOK_HOME wins and must be an absolute path, so a command
 * run from another folder never creates a second store by accident.
 */
export function resolveHome(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): Home {
  const fromEnv = env['RELAYBOOK_HOME'];
  if (fromEnv !== undefined && fromEnv !== '') {
    if (!path.isAbsolute(fromEnv)) {
      throw new HomeError(
        `RELAYBOOK_HOME is a relative path: ${fromEnv}`,
        'Set RELAYBOOK_HOME to an absolute path, or unset it to use ~/.relaybook.',
      );
    }
    return homeAt(canonicalPath(fromEnv));
  }
  return homeAt(canonicalPath(path.join(home, '.relaybook')));
}

/** Creates the data folder and its subfolders, 0700 on POSIX. */
export function ensureHome(home: Home): void {
  ensureDir(home.root);
  ensureDir(home.journal);
  ensureDir(home.logs);
}
