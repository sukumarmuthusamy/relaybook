// Finding the project a rules source belongs to, and checking that every path Relaybook
// would read or write is a plain file in a plain folder inside it. No git is started: a
// repository's own config is never consulted (see D2 in the plan for why).

import { canonicalPath, errorCode, pathKey } from '@relaybook/core';
import { lstatSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

export const RULES_FOLDER = '.relaybook';
export const SOURCE_NAME = 'rules.md';
export const SOURCE_REL = `${RULES_FOLDER}/${SOURCE_NAME}`;

/** A problem a person can act on: what happened and one line to fix it. */
export class RulesError extends Error {
  readonly fix: string;
  constructor(message: string, fix: string) {
    super(message);
    this.name = 'RulesError';
    this.fix = fix;
  }
}

export type EntryKind = 'missing' | 'file' | 'dir' | 'link' | 'other';

/** What a path is, without following a link (a junction counts as a link). */
export function entryKind(p: string): EntryKind {
  try {
    const s = lstatSync(p);
    return s.isSymbolicLink() ? 'link' : s.isDirectory() ? 'dir' : s.isFile() ? 'file' : 'other';
  } catch (err) {
    const code = errorCode(err);
    if (code === 'ENOENT' || code === 'ENOTDIR') return 'missing';
    throw new RulesError(
      `${path.basename(p)} could not be read (${code ?? 'unknown error'}).`,
      'Check the permissions of the project folder.',
    );
  }
}

const describeKind = (k: EntryKind): string =>
  k === 'link' ? 'a link' : k === 'dir' ? 'a folder' : k === 'file' ? 'a file' : 'not a plain file';

/**
 * The places Relaybook's own data folder may be: where it resolved to, the RELAYBOOK_HOME
 * the user set, and `~/.relaybook`. The first is the real folder; the others are the names
 * it is reached by, which matter when the folder is a link.
 */
export function dataFolders(env: NodeJS.ProcessEnv, resolved: string): string[] {
  const set = env['RELAYBOOK_HOME'];
  const user = env['HOME'] ?? env['USERPROFILE'] ?? homedir();
  return [
    resolved,
    ...(set !== undefined && path.isAbsolute(set) ? [set] : []),
    path.join(user, RULES_FOLDER),
  ];
}

/**
 * Whether `folder` (a `.relaybook` in some folder) is Relaybook's own data folder. It is
 * compared by where it sits, with the folder above it resolved, so a data folder that is a
 * link is still recognised.
 */
export function isDataFolder(folder: string, places: readonly string[]): boolean {
  const key = pathKey(folder);
  return places.some(
    (p) =>
      key === pathKey(p) ||
      key === pathKey(path.join(canonicalPath(path.dirname(p)), path.basename(p))),
  );
}

/**
 * The project root for sync, diff, check and doctor: the first folder, walking up from the
 * working folder, that holds `.relaybook/rules.md`. The walk stops after the first folder
 * with a `.git` entry. Null when there is none. Relaybook's own data folder is never a
 * project's `.relaybook`, so a folder with no git above it can't reach it by walking up.
 */
export function findRulesRoot(cwd: string, places: readonly string[]): string | null {
  let dir = canonicalPath(cwd);
  for (;;) {
    const folder = path.join(dir, RULES_FOLDER);
    const kind = isDataFolder(folder, places) ? 'missing' : entryKind(folder);
    if (kind !== 'missing') {
      if (kind !== 'dir')
        throw new RulesError(
          `${RULES_FOLDER} in ${dir} is ${describeKind(kind)}, so Relaybook did not use it.`,
          `Replace it with a real folder, or remove it, then run the command again.`,
        );
      if (entryKind(path.join(folder, SOURCE_NAME)) !== 'missing') return dir;
    }
    if (entryKind(path.join(dir, '.git')) !== 'missing') return null;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** Where `rules init` puts the source: the first folder up with a `.git` entry, else here. */
export function initRoot(cwd: string): string {
  const start = canonicalPath(cwd);
  let dir = start;
  for (;;) {
    if (entryKind(path.join(dir, '.git')) !== 'missing') return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return start;
    dir = parent;
  }
}

/** The names in a folder, or none when it can't be listed. */
export function folderNames(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/** Whether `inner` lies inside `outer`; both are real paths. */
export function isInside(outer: string, inner: string): boolean {
  const rel = path.relative(pathKey(outer), pathKey(inner));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}
