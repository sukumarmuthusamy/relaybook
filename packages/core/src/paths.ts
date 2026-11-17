// One way to store and compare paths.
//
// Every path Relaybook stores or compares goes through canonicalPath(), and every
// comparison goes through pathKey(). Paths recorded by a tool can come from another
// OS than the one reading them (a Windows transcript read in a Linux test), so the
// flavor is taken from the path itself, not from the host.

import { realpathSync } from 'node:fs';
import path from 'node:path';

export type PathFlavor = 'win32' | 'posix';

const WIN_DRIVE = /^[A-Za-z]:([\\/]|$)/;
const WIN_UNC = /^[\\/]{2}[^\\/?.]/;
const WIN_NAMESPACE = /^[\\/]{2}[?.][\\/]/;

/** The flavor of an absolute path, or of the host for a relative one. */
export function flavorOf(p: string, host: NodeJS.Platform = process.platform): PathFlavor {
  if (WIN_DRIVE.test(p) || WIN_UNC.test(p) || WIN_NAMESPACE.test(p)) return 'win32';
  if (p.startsWith('/')) return 'posix';
  return host === 'win32' ? 'win32' : 'posix';
}

/** True for a path that's absolute on Windows (drive, UNC, namespace) or on POSIX. */
function isAbsoluteAnywhere(p: string): boolean {
  return WIN_DRIVE.test(p) || WIN_UNC.test(p) || WIN_NAMESPACE.test(p) || p.startsWith('/');
}

/**
 * Drops the `\\?\` and `\\.\` prefixes. `\\?\UNC\server\share` becomes `\\server\share`.
 * Node adds the long-path prefix itself when it opens a file, so nothing is lost.
 */
function stripNamespace(p: string): string {
  if (!WIN_NAMESPACE.test(p)) return p;
  const rest = p.slice(4);
  if (/^UNC[\\/]/i.test(rest)) return `\\\\${rest.slice(4)}`;
  return rest;
}

/**
 * The pure part of canonicalization: absolute, normalized separators, `.` and `..`
 * resolved, no trailing separator, an upper-case drive letter, no namespace prefix.
 * It doesn't touch the file system.
 */
export function normalizePath(input: string, cwd: string = process.cwd()): string {
  // An absolute path says which OS it's from. A relative one belongs to the folder it's
  // relative to, which can be from another OS than the host.
  const flavor = isAbsoluteAnywhere(input) ? flavorOf(input) : flavorOf(cwd);
  if (flavor === 'win32') {
    const raw = stripNamespace(input).replace(/\//g, '\\');
    const base = flavorOf(cwd) === 'win32' ? stripNamespace(cwd).replace(/\//g, '\\') : null;
    // Relative, root-relative (`\foo`) and drive-relative (`C:foo`) paths need a Windows
    // cwd. Without one there's nothing to resolve against, so the path is only normalized.
    let p = base === null ? path.win32.normalize(raw) : path.win32.resolve(base, raw);
    if (/^[a-z]:/.test(p)) p = p.charAt(0).toUpperCase() + p.slice(1);
    return trimTrailing(p, 'win32');
  }
  const base = flavorOf(cwd) === 'posix' ? cwd : '/';
  return trimTrailing(path.posix.resolve(base, input), 'posix');
}

function trimTrailing(p: string, flavor: PathFlavor): string {
  if (flavor === 'posix') return p.length > 1 && p.endsWith('/') ? p.slice(0, -1) : p;
  if (/^[A-Z]:\\$/.test(p)) return p;
  // A UNC share root keeps its trailing separator: `\\server\share\`.
  if (/^\\\\[^\\]+\\[^\\]+\\$/.test(p)) return p;
  return p.length > 1 && p.endsWith('\\') ? p.slice(0, -1) : p;
}

export interface CanonicalOptions {
  cwd?: string;
  /** Resolves symlinks and junctions. Replaced in tests. */
  realpath?: (p: string) => string;
  host?: NodeJS.Platform;
}

/**
 * normalizePath(), then symlinks and junctions resolved for the longest part of the
 * path that exists on this machine. A path that doesn't exist, or that belongs to
 * another OS, keeps its normalized form.
 */
export function canonicalPath(input: string, options: CanonicalOptions = {}): string {
  const host = options.host ?? process.platform;
  const normalized = normalizePath(input, options.cwd ?? process.cwd());
  const flavor = flavorOf(normalized, host);
  const hostFlavor: PathFlavor = host === 'win32' ? 'win32' : 'posix';
  if (flavor !== hostFlavor) return normalized;
  const real = options.realpath ?? ((p: string) => realpathSync.native(p));
  const api = flavor === 'win32' ? path.win32 : path.posix;

  let existing = normalized;
  const rest: string[] = [];
  for (;;) {
    try {
      const resolved = normalizePath(real(existing), normalized);
      return rest.length === 0 ? resolved : api.join(resolved, ...rest.reverse());
    } catch {
      const parent = api.dirname(existing);
      if (parent === existing) return normalized;
      rest.push(api.basename(existing));
      existing = parent;
    }
  }
}

/** True where the default file system ignores case: Windows, and macOS (APFS default). */
export function caseInsensitive(
  flavor: PathFlavor,
  host: NodeJS.Platform = process.platform,
): boolean {
  return flavor === 'win32' || host === 'darwin';
}

/** The key two canonical paths are compared by. Never shown to a person. */
export function pathKey(canonical: string, host: NodeJS.Platform = process.platform): string {
  return caseInsensitive(flavorOf(canonical, host), host) ? canonical.toLowerCase() : canonical;
}

export function samePath(a: string, b: string, options: CanonicalOptions = {}): boolean {
  const host = options.host ?? process.platform;
  return pathKey(canonicalPath(a, options), host) === pathKey(canonicalPath(b, options), host);
}

/** True when `child` is `parent` or inside it. Both must be canonical. */
export function isInside(
  child: string,
  parent: string,
  host: NodeJS.Platform = process.platform,
): boolean {
  const c = pathKey(child, host);
  const p = pathKey(parent, host);
  if (c === p) return true;
  const sep = flavorOf(parent, host) === 'win32' ? '\\' : '/';
  return c.startsWith(p.endsWith(sep) ? p : p + sep);
}
