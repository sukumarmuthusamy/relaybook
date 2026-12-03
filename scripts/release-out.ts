// The output folder of scripts/pack-release.ts, and what the script may delete in it.
//
// The script owns an output folder only if it made it, or if it was empty when the script
// first used it: it then writes a marker file there. In a folder it owns it deletes only
// what it generates, `package/` and `relaybook-*.tgz`, and only when they are real folders and
// files, not links. Anything else is left alone. A folder that has other files and no marker
// is refused, and so is any path that is, or holds, a file system root, the home folder or
// this checkout, or is inside a .git folder, whatever links or other spellings lead there. On
// Windows and macOS, whose file systems ignore letter case by default, names are compared
// without it.

import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';

/** The marker file in an output folder the script owns. */
export const MARKER = '.relaybook-release';
const MARKER_TEXT = 'This folder holds relaybook packages built by scripts/pack-release.ts.\n';
/** What the script generates in its output folder, and so may delete there. */
export const STAGE = 'package';
const TARBALL = /^relaybook-[^/\\]+\.tgz$/;

/** What the checks protect, and the platform whose name rules apply. */
export interface Guard {
  root: string;
  home?: string;
  platform?: NodeJS.Platform;
}

const caseless = (platform: NodeJS.Platform): boolean =>
  platform === 'win32' || platform === 'darwin';
const fold = (name: string, platform: NodeJS.Platform): string =>
  caseless(platform) ? name.toLowerCase() : name;

/** The kind of thing the script generates that `name` is: its staging folder, a tarball, or neither. */
export function generated(
  name: string,
  platform: NodeJS.Platform = process.platform,
): 'stage' | 'tarball' | null {
  const n = fold(name, platform);
  if (n === STAGE) return 'stage';
  return TARBALL.test(n) ? 'tarball' : null;
}

/** True if any folder in `p` is named .git: Git's own data. */
export function inGitData(p: string, platform: NodeJS.Platform = process.platform): boolean {
  return p.split(/[\\/]/).some((seg) => fold(seg, platform) === '.git');
}

/** Reads `--out <dir>` or `--out=<dir>`. Throws on anything else, including a missing value. */
export function parseOutArg(args: readonly string[]): string | undefined {
  let values;
  try {
    ({ values } = parseArgs({
      args: [...args],
      options: { out: { type: 'string', multiple: true } },
      strict: true,
      allowPositionals: false,
    }));
  } catch (err) {
    throw new Error(
      `${err instanceof Error ? err.message : String(err)}\nusage: node scripts/pack-release.ts [--out <dir>]`,
      { cause: err },
    );
  }
  const outs = values.out;
  if (outs === undefined) return undefined;
  if (outs.length !== 1) throw new Error('--out was given more than once');
  const out = outs[0] ?? '';
  if (out.trim() === '') throw new Error('--out needs a folder, and it was empty');
  if (out.includes('\0')) throw new Error('--out has a NUL character');
  if (out.startsWith('-')) throw new Error(`--out ${out} looks like an option, not a folder`);
  return out;
}

/**
 * The real path of `p`: links, junctions, short names and letter case resolved as far as the
 * path exists, the rest joined on as given.
 */
export function canonical(p: string): string {
  const abs = path.resolve(p);
  const rest: string[] = [];
  let dir = abs;
  for (;;) {
    try {
      return path.join(realpathSync.native(dir), ...rest);
    } catch {
      const parent = path.dirname(dir);
      if (parent === dir) return abs;
      rest.unshift(path.basename(dir));
      dir = parent;
    }
  }
}

/** True if `outer` is `inner` or one of its parent folders. Both canonical. */
export function contains(
  outer: string,
  inner: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const norm = (p: string): string => {
    const s = path.resolve(p);
    return caseless(platform) ? s.toLowerCase() : s;
  };
  const rel = path.relative(norm(outer), norm(inner));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

const isLink = (p: string): boolean => {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
};

/** Why `out` may not be used, or [] if it may. Reads only; changes nothing. */
export function outProblems(out: string, guarded: Guard): string[] {
  const platform = guarded.platform ?? process.platform;
  const abs = path.resolve(out);
  const real = canonical(abs);
  const problems: string[] = [];
  if (path.parse(real).root === real) problems.push(`${abs} is a file system root`);
  if (inGitData(abs, platform) || inGitData(real, platform))
    problems.push(`${abs} is inside a .git folder`);
  const keep: [string, string][] = [
    ['this checkout', guarded.root],
    ['the home folder', guarded.home ?? homedir()],
  ];
  for (const [what, p] of keep)
    if (contains(real, canonical(p), platform)) problems.push(`${abs} is or holds ${what} (${p})`);
  if (problems.length > 0) return problems;

  let st;
  try {
    st = lstatSync(abs);
  } catch {
    return []; // not there yet: the script makes it
  }
  if (st.isSymbolicLink()) return [`${abs} is a link or junction; give the folder it points to`];
  if (!st.isDirectory()) return [`${abs} is not a folder`];
  const entries = readdirSync(abs);
  if (entries.length === 0) return [];
  const marker = path.join(abs, MARKER);
  let owned: boolean;
  try {
    owned = lstatSync(marker).isFile() && readFileSync(marker, 'utf8') === MARKER_TEXT;
  } catch {
    owned = false;
  }
  if (!owned)
    return [
      `${abs} is not empty and wasn't made by this script (no ${MARKER} file); remove it yourself, or use --out with a new or empty folder`,
    ];
  for (const name of entries) {
    const p = path.join(abs, name);
    if (generated(name, platform) !== null && isLink(p))
      problems.push(`${p} is a link or junction; remove it yourself`);
  }
  return problems;
}

/**
 * Makes `out` ready: checks it, claims it with the marker, and deletes the earlier
 * `package/` and `relaybook-*.tgz` in it. Returns the new, empty staging folder. Throws before
 * changing anything if `out` may not be used.
 */
export function prepareOut(out: string, guarded: Guard): string {
  const problems = outProblems(out, guarded);
  if (problems.length > 0) throw new Error(`won't use that output folder:\n${problems.join('\n')}`);
  const platform = guarded.platform ?? process.platform;
  const abs = path.resolve(out);
  mkdirSync(abs, { recursive: true });
  writeFileSync(path.join(abs, MARKER), MARKER_TEXT);
  for (const name of readdirSync(abs)) {
    const kind = generated(name, platform);
    if (kind === null) continue;
    const p = path.join(abs, name);
    const st = lstatSync(p);
    if (kind === 'stage' && st.isDirectory()) rmSync(p, { recursive: true });
    else if (kind === 'tarball' && st.isFile()) rmSync(p);
  }
  const stageDir = path.join(abs, STAGE);
  mkdirSync(stageDir); // throws if anything is still there
  return stageDir;
}
