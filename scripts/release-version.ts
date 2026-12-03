// Keeps Relaybook's one release version in step everywhere it is written:
//
//   node scripts/release-version.ts check        fails if any place disagrees
//   node scripts/release-version.ts set <x.y.z>  writes the version to every place
//
// The root package.json holds the version. These must equal it:
// - each workspace package's version, and its dependencies on the other workspace packages
// - the same fields in package-lock.json
// - `VERSION` in packages/core/src/index.ts, which `relaybook --version` and the MCP server's
//   serverInfo print
// The spikes are experiments, not part of the release, and keep their own version.

import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const WORKSPACES = ['core', 'adapters', 'mcp', 'hooks', 'cli'] as const;
export const VERSION_FILE = 'packages/core/src/index.ts';
const VERSION_LINE = /^export const VERSION = '([^']*)';$/m;
/** x.y.z with an optional pre-release part, as npm accepts it. */
export const VERSION_FORMAT = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

type Json = Record<string, unknown>;
const readJson = (file: string): Json => JSON.parse(readFileSync(file, 'utf8')) as Json;
const writeJson = (file: string, v: Json): void => {
  writeFileSync(file, `${JSON.stringify(v, null, 2)}\n`);
};
const obj = (v: unknown): Json =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Json) : {};
const internal = (deps: unknown): [string, unknown][] =>
  Object.entries(obj(deps)).filter(([n]) => n.startsWith('@relaybook/'));

/** The version the root package.json holds. */
export function rootVersion(root = ROOT): string {
  const v = readJson(path.join(root, 'package.json'))['version'];
  if (typeof v !== 'string') throw new Error('package.json has no version');
  return v;
}

/** The version `VERSION` in core is set to, or null when the line isn't there. */
export function sourceVersion(root = ROOT): string | null {
  return VERSION_LINE.exec(readFileSync(path.join(root, VERSION_FILE), 'utf8'))?.[1] ?? null;
}

/** Every place that disagrees with the root version, one line each (empty when all agree). */
export function versionProblems(root = ROOT): string[] {
  const want = rootVersion(root);
  const problems: string[] = [];
  if (!VERSION_FORMAT.test(want)) problems.push(`package.json: ${want} is not x.y.z`);
  const source = sourceVersion(root);
  if (source !== want) problems.push(`${VERSION_FILE}: VERSION is ${String(source)}`);
  const lock = obj(readJson(path.join(root, 'package-lock.json'))['packages']);
  if (obj(lock[''])['version'] !== want)
    problems.push(`package-lock.json: root version is ${String(obj(lock[''])['version'])}`);
  for (const w of WORKSPACES) {
    const rel = `packages/${w}/package.json`;
    for (const [where, pkg] of [
      [rel, readJson(path.join(root, rel))],
      [`package-lock.json packages/${w}`, obj(lock[`packages/${w}`])],
    ] as const) {
      if (pkg['version'] !== want) problems.push(`${where}: version is ${String(pkg['version'])}`);
      for (const [n, v] of internal(pkg['dependencies']))
        if (v !== want) problems.push(`${where}: ${n} is ${String(v)}`);
    }
  }
  return problems;
}

/** Writes `version` to every place `versionProblems` checks. */
export function setVersion(version: string, root = ROOT): void {
  if (!VERSION_FORMAT.test(version)) throw new Error(`${version} is not x.y.z`);
  const bump = (pkg: Json): void => {
    pkg['version'] = version;
    const deps = obj(pkg['dependencies']);
    for (const [n] of internal(deps)) deps[n] = version;
  };
  const rootFile = path.join(root, 'package.json');
  const rootPkg = readJson(rootFile);
  rootPkg['version'] = version;
  writeJson(rootFile, rootPkg);
  const lockFile = path.join(root, 'package-lock.json');
  const lock = readJson(lockFile);
  const packages = obj(lock['packages']);
  lock['version'] = version;
  obj(packages[''])['version'] = version;
  for (const w of WORKSPACES) {
    const file = path.join(root, 'packages', w, 'package.json');
    const pkg = readJson(file);
    bump(pkg);
    writeJson(file, pkg);
    bump(obj(packages[`packages/${w}`]));
  }
  writeJson(lockFile, lock);
  const src = path.join(root, VERSION_FILE);
  const text = readFileSync(src, 'utf8');
  if (!VERSION_LINE.test(text)) throw new Error(`${VERSION_FILE} has no VERSION line`);
  writeFileSync(src, text.replace(VERSION_LINE, `export const VERSION = '${version}';`));
}

function main(): void {
  const [mode, value] = process.argv.slice(2);
  if (mode === 'set' && value !== undefined) {
    setVersion(value);
  } else if (mode !== 'check') {
    process.stderr.write('usage: release-version.ts check | set <x.y.z>\n');
    process.exitCode = 2;
    return;
  }
  const problems = versionProblems();
  if (problems.length > 0) {
    process.stderr.write(`${problems.join('\n')}\n`);
    process.exitCode = 1;
    return;
  }
  process.stdout.write(`version ${rootVersion()}: ok\n`);
}

if (import.meta.main) main();
