// Builds the `relaybook` npm package from source: one package, with the command line and the
// hook bundled by esbuild.
//
//   node scripts/pack-release.ts [--out <dir>]
//
// Writes <out>/package/ (what goes in the package) and <out>/relaybook-<version>.tgz, and
// prints the tarball's path. <out> defaults to dist/release. It reads only source files, never
// an earlier build, and stages into a new, empty <out>/package/, so nothing stale can get in.
// <out> must be new, empty, or made by this script earlier; see release-out.ts for what it
// may delete there.
//
// The package:
//   package.json, README.md, LICENSE, CHANGELOG.md
//   dist/bin.js            the `relaybook` command, and the chunks it loads on demand
//   dist/hooks/hook.js     the hook entry `connect` writes into a tool's settings, and its chunks
// `connect` writes the paths of dist/bin.js and dist/hooks/hook.js into a project's tool
// settings, so they must stay the same from one release to the next.
//
// Only this repository's code is bundled. The third-party runtime packages (the MCP SDK and
// zod) stay ordinary dependencies, loaded only by `relaybook mcp`; the script fails if any
// other code would be bundled, so the package needs no third-party licence notices of its own.
// The workspace packages stay private and are never published.

import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BuildOptions, Metafile } from 'esbuild';
import { build } from 'esbuild';
import { bundleHook, foreignInputs, inputsOf } from './bundle-hook.ts';
import { parseOutArg, prepareOut } from './release-out.ts';
import { rootVersion, versionProblems, WORKSPACES } from './release-version.ts';

export const PACKAGE_NAME = 'relaybook';
export const REPOSITORY = 'https://github.com/sukumarmuthusamy/relaybook';
/** Files copied from the repository root into the package. */
export const DOCS = ['README.md', 'LICENSE', 'CHANGELOG.md'] as const;
/** The files every package must have. */
export const REQUIRED = ['package.json', ...DOCS, 'dist/bin.js', 'dist/hooks/hook.js'] as const;
/** Every file the package may hold. */
const ALLOWED =
  /^(?:package\.json|README\.md|LICENSE|CHANGELOG\.md|dist\/(?:bin|chunk-[A-Z0-9]+)\.js|dist\/hooks\/(?:hook|chunk-[A-Z0-9]+)\.js)$/;

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

type Json = Record<string, unknown>;
const readJson = (file: string): Json => JSON.parse(readFileSync(file, 'utf8')) as Json;
const record = (v: unknown): Record<string, string> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, string>) : {};

/**
 * The third-party runtime dependencies of the workspace packages, which the package depends
 * on. Each must be an exact version, the same wherever it is listed.
 */
export function runtimeDependencies(root = ROOT): Record<string, string> {
  const deps: Record<string, string> = {};
  for (const w of WORKSPACES) {
    const pkg = readJson(path.join(root, 'packages', w, 'package.json'));
    for (const [name, version] of Object.entries(record(pkg['dependencies']))) {
      if (name.startsWith('@relaybook/')) continue;
      if (!/^\d+\.\d+\.\d+$/.test(version))
        throw new Error(`packages/${w}: ${name} must be an exact version, not ${version}`);
      if (deps[name] !== undefined && deps[name] !== version)
        throw new Error(`${name} is ${deps[name]} in one package and ${version} in another`);
      deps[name] = version;
    }
  }
  return Object.fromEntries(Object.entries(deps).sort(([a], [b]) => a.localeCompare(b)));
}

/** The package's package.json. */
export function releaseManifest(version: string, root = ROOT): Json {
  const repo = readJson(path.join(root, 'package.json'));
  return {
    name: PACKAGE_NAME,
    version,
    description: repo['description'],
    keywords: ['claude-code', 'codex', 'mcp', 'handoff', 'ai', 'cli'],
    homepage: `${REPOSITORY}#readme`,
    bugs: { url: `${REPOSITORY}/issues` },
    repository: { type: 'git', url: `git+${REPOSITORY}.git` },
    license: repo['license'],
    type: 'module',
    engines: repo['engines'],
    bin: { relaybook: 'dist/bin.js' },
    files: ['dist', ...DOCS],
    dependencies: runtimeDependencies(root),
  };
}

/** Problems with a manifest the package would publish (empty when it is right). */
export function manifestProblems(m: Json, version: string, root = ROOT): string[] {
  const problems: string[] = [];
  const expect = (key: string, want: unknown): void => {
    if (JSON.stringify(m[key]) !== JSON.stringify(want))
      problems.push(`package.json ${key} is ${JSON.stringify(m[key])}`);
  };
  expect('name', PACKAGE_NAME);
  expect('version', version);
  expect('license', 'Apache-2.0');
  expect('type', 'module');
  expect('bin', { relaybook: 'dist/bin.js' });
  expect('engines', readJson(path.join(root, 'package.json'))['engines']);
  expect('dependencies', runtimeDependencies(root));
  for (const key of ['private', 'bundleDependencies', 'bundledDependencies', 'scripts'])
    if (key in m) problems.push(`package.json has ${key}`);
  for (const key of ['repository', 'homepage', 'bugs'])
    if (!(key in m)) problems.push(`package.json has no ${key}`);
  return problems;
}

export interface PackedFile {
  path: string;
  size: number;
  mode: number;
}

/**
 * Problems with the list of files in a package (empty when it is right): a file outside the
 * allowed list, a required file missing, or on a POSIX system a command that isn't executable.
 */
export function contentProblems(
  files: readonly PackedFile[],
  platform: NodeJS.Platform = process.platform,
): string[] {
  const problems: string[] = [];
  const names = new Set(files.map((f) => f.path));
  for (const f of files) if (!ALLOWED.test(f.path)) problems.push(`unexpected file ${f.path}`);
  for (const r of REQUIRED) if (!names.has(r)) problems.push(`missing ${r}`);
  if (platform !== 'win32')
    for (const f of files)
      if ((f.path === 'dist/bin.js' || f.path === 'dist/hooks/hook.js') && (f.mode & 0o111) === 0)
        problems.push(`${f.path} is not executable (mode ${f.mode.toString(8)})`);
  return problems;
}

/** Text that must never be in a package file: this checkout's path and the home folder's. */
export function leakProblems(name: string, text: string, root = ROOT): string[] {
  const needles = new Set<string>([
    root,
    root.replaceAll('\\', '/'),
    homedir(),
    homedir().replaceAll('\\', '/'),
  ]);
  return [...needles]
    .filter((n) => n.length > 3 && text.includes(n))
    .map((n) => `${name} contains ${JSON.stringify(n)}`);
}

/** The entry `connect` runs, and the package that only `relaybook mcp` may load. */
const CLI_ENTRY = 'packages/cli/src/bin.ts';
const MCP_PACKAGE = 'packages/mcp/';

/** esbuild's options for the command line bundle. */
export function cliBuildOptions(distDir: string, root: string, deps: readonly string[]) {
  return {
    absWorkingDir: root,
    entryPoints: [CLI_ENTRY],
    outdir: distDir,
    entryNames: '[name]',
    chunkNames: 'chunk-[hash]',
    bundle: true,
    splitting: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    conditions: ['source'],
    external: deps.flatMap((n) => [n, `${n}/*`]),
    sourcemap: false,
    minify: false,
    legalComments: 'none',
    metafile: true,
    logLevel: 'warning',
  } satisfies BuildOptions;
}

export interface StartupGraph {
  /** The files every command but `mcp` can load, relative to the output folder: bin.js first. */
  startup: string[];
  problems: string[];
}

/**
 * Reads esbuild's own record of the bundle, not the chunks' text or names. Starting at bin.js,
 * it follows every import, static and dynamic, except the dynamic import of the MCP package:
 * what that reaches is loaded only by `relaybook mcp`. Any runtime dependency reached on the
 * way is a problem, and so is a bundle that doesn't load the MCP package dynamically at all.
 */
export function startupGraph(
  meta: Metafile,
  root: string,
  distDir: string,
  deps: readonly string[],
): StartupGraph {
  const rel = (key: string): string =>
    path.relative(distDir, path.resolve(root, key)).replaceAll('\\', '/');
  const outputs = Object.entries(meta.outputs);
  const entry = outputs.find(([, o]) => o.entryPoint === CLI_ENTRY);
  if (entry === undefined) return { startup: [], problems: [`no output for ${CLI_ENTRY}`] };
  const isDep = (p: string): boolean => deps.some((d) => p === d || p.startsWith(`${d}/`));
  const problems: string[] = [];
  const seen = new Set<string>();
  const lazyMcp = new Set<string>();
  const walk = (key: string): void => {
    if (seen.has(key)) return;
    seen.add(key);
    for (const imp of meta.outputs[key]?.imports ?? []) {
      if (imp.external === true) {
        if (isDep(imp.path))
          problems.push(
            `dist/${rel(key)} loads ${imp.path} for every command; only relaybook mcp may load it`,
          );
        continue;
      }
      const target = meta.outputs[imp.path];
      if (imp.kind === 'dynamic-import' && target?.entryPoint?.startsWith(MCP_PACKAGE) === true) {
        lazyMcp.add(imp.path);
        continue;
      }
      walk(imp.path);
    }
  };
  walk(entry[0]);
  if (lazyMcp.size === 0)
    problems.push('bin.js does not load the MCP package with a dynamic import');
  return { startup: [...seen].map(rel), problems };
}

/** Bundles the command line into `distDir`. Returns the files every command but mcp loads. */
export async function bundleCli(distDir: string, root = ROOT): Promise<string[]> {
  const deps = Object.keys(runtimeDependencies(root));
  const result = await build(cliBuildOptions(distDir, root, deps));
  const foreign = foreignInputs(inputsOf(result.metafile));
  if (foreign.length > 0)
    throw new Error(
      `the command line bundle would include code from outside packages/: ${foreign.join(', ')}`,
    );
  const graph = startupGraph(result.metafile, root, distDir, deps);
  if (graph.problems.length > 0)
    throw new Error(`the command line bundle is not right:\n${graph.problems.join('\n')}`);
  return graph.startup;
}

/**
 * Writes the package's files into `stageDir`, which must be new or empty. Returns the files
 * every command but mcp loads, relative to dist/.
 */
export async function stage(stageDir: string, version: string, root = ROOT): Promise<string[]> {
  if (existsSync(stageDir) && readdirSync(stageDir).length > 0)
    throw new Error(`${stageDir} is not empty; stage into a new or empty folder`);
  const dist = path.join(stageDir, 'dist');
  mkdirSync(dist, { recursive: true });
  const startup = await bundleCli(dist, root);
  await bundleHook(path.join(dist, 'hooks'), root);
  for (const f of DOCS) cpSync(path.join(root, f), path.join(stageDir, f));
  writeFileSync(
    path.join(stageDir, 'package.json'),
    `${JSON.stringify(releaseManifest(version, root), null, 2)}\n`,
  );
  // npm makes a bin executable when it installs one; this makes the packed modes right too.
  chmodSync(path.join(dist, 'bin.js'), 0o755);
  chmodSync(path.join(dist, 'hooks', 'hook.js'), 0o755);
  return startup;
}

/**
 * Runs npm with the same Node that runs this script, without a shell: through the npm
 * command line script that came with this Node.
 */
export function npm(
  args: readonly string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; input?: string } = {},
): { status: number | null; stdout: string; stderr: string } {
  const dir = path.dirname(process.execPath);
  const candidates = [
    process.env['npm_execpath'],
    path.join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(dir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ].filter((p): p is string => p !== undefined && p.endsWith('npm-cli.js') && existsSync(p));
  const cli = candidates[0];
  if (cli === undefined)
    throw new Error(`npm's npm-cli.js was not found next to ${process.execPath}`);
  const r = spawnSync(process.execPath, [cli, ...args], {
    cwd: opts.cwd,
    env: opts.env ?? process.env,
    input: opts.input,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.error !== undefined) throw r.error;
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

export interface Packed {
  tarball: string;
  version: string;
  size: number;
  unpackedSize: number;
  files: PackedFile[];
}

/** Packs `stageDir` into `dest` and checks the result. Throws with every problem found. */
export function pack(stageDir: string, dest: string, version: string, root = ROOT): Packed {
  const r = npm(['pack', '--json', '--ignore-scripts', '--pack-destination', dest], {
    cwd: stageDir,
  });
  if (r.status !== 0) throw new Error(`npm pack failed:\n${r.stderr}`);
  const [info] = JSON.parse(r.stdout) as {
    filename: string;
    size: number;
    unpackedSize: number;
    files: PackedFile[];
  }[];
  if (info === undefined) throw new Error('npm pack printed no result');
  const problems = [
    ...manifestProblems(readJson(path.join(stageDir, 'package.json')), version, root),
    ...contentProblems(info.files),
  ];
  for (const f of info.files)
    problems.push(...leakProblems(f.path, readFileSync(path.join(stageDir, f.path), 'utf8'), root));
  const dist = path.join(stageDir, 'dist');
  if (!readFileSync(path.join(dist, 'bin.js'), 'utf8').startsWith('#!/usr/bin/env node\n'))
    problems.push('dist/bin.js does not start with #!/usr/bin/env node');
  if (problems.length > 0) throw new Error(`the package is not right:\n${problems.join('\n')}`);
  return {
    tarball: path.join(dest, info.filename),
    version,
    size: info.size,
    unpackedSize: info.unpackedSize,
    files: info.files,
  };
}

/** Builds and checks the package for the version in the repository. */
export async function packRelease(
  out: string,
  root = ROOT,
): Promise<Packed & { startup: string[] }> {
  const problems = versionProblems(root);
  if (problems.length > 0) throw new Error(`the version isn't in step:\n${problems.join('\n')}`);
  const version = rootVersion(root);
  const stageDir = prepareOut(out, { root });
  const startup = await stage(stageDir, version, root);
  return { ...pack(stageDir, path.dirname(stageDir), version, root), startup };
}

async function main(): Promise<void> {
  const out = parseOutArg(process.argv.slice(2)) ?? path.join(ROOT, 'dist', 'release');
  const p = await packRelease(path.resolve(out));
  process.stderr.write(
    `relaybook ${p.version}: ${String(p.files.length)} files, ${String(p.size)} bytes packed, ${String(p.unpackedSize)} unpacked\n`,
  );
  process.stdout.write(`${p.tarball}\n`);
}

if (import.meta.main)
  main().catch((err: unknown) => {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
