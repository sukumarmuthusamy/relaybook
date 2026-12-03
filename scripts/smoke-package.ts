// Installs a packed relaybook tarball the way a user does and checks that the installed
// command works end to end.
//
//   node scripts/smoke-package.ts <relaybook-x.y.z.tgz> [--from <older.tgz>] [--work <dir> | --keep]
//
// It checks its arguments and that the tarballs exist before it creates anything. Everything
// happens under one work folder whose path has spaces in it: a new temporary one, deleted when
// every check passes unless --keep is given and kept after a failure, or the --work folder,
// which must be new or empty and is never deleted. The work folder holds the npm prefix, the
// npm caches, the home folder, the tools' config folders, Relaybook's data folder and the test
// projects. Nothing outside it is written, and only the tarballs and this repository's
// synthetic tool histories are read from outside it. The third-party dependencies are fetched from the npm registry into the work folder's own cache.
//
// With --from, the older tarball is installed and connected first, and the checks run after
// installing the new one over it, so an upgrade keeps every connected project working.
//
// It runs the installed `relaybook` through npm's own launcher (relaybook.cmd on Windows, the
// bin link elsewhere), and the hooks and the MCP server exactly as the tools' settings name them.

import type { SpawnSyncReturns } from 'node:child_process';
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { npm } from './pack-release.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURES = path.join(ROOT, 'packages', 'adapters', 'fixtures');
const MIN_NODE = [24, 15, 0] as const;
const WIN = process.platform === 'win32';
const MCP_TOOLS = 6;

type Json = Record<string, unknown>;

class SmokeError extends Error {}

function fail(message: string, r?: SpawnSyncReturns<string>): never {
  const detail =
    r === undefined
      ? ''
      : `\nexit ${String(r.status)}\nstdout:\n${r.stdout}\nstderr:\n${r.stderr}${r.error === undefined ? '' : `\nerror: ${r.error.message}`}`;
  throw new SmokeError(`${message}${detail}`);
}

function check(ok: boolean, message: string, r?: SpawnSyncReturns<string>): void {
  if (!ok) fail(message, r);
}

const readJson = (file: string): Json => JSON.parse(readFileSync(file, 'utf8')) as Json;
const sleep = (ms: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};
const nodeSupported = (): boolean => {
  const v = process.versions.node.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    const a = v[i] ?? 0;
    const b = MIN_NODE[i] ?? 0;
    if (a !== b) return a > b;
  }
  return true;
};

/** The version in a tarball's name: relaybook-<version>.tgz. */
function versionOf(tarball: string): string {
  const m = /^relaybook-(.+)\.tgz$/.exec(path.basename(tarball));
  if (m?.[1] === undefined) fail(`${tarball} is not named relaybook-<version>.tgz`);
  return m[1];
}

interface Layout {
  work: string;
  home: string;
  prefix: string;
  cache: string;
  npmrc: string;
  env: NodeJS.ProcessEnv;
  pkg: string;
  shim: string;
}

function layout(work: string): Layout {
  const home = path.join(work, 'home dir');
  const prefix = path.join(work, 'npm prefix');
  const cache = path.join(work, 'npm cache');
  const npmrc = path.join(work, 'empty npmrc');
  const tmp = path.join(work, 'tmp');
  for (const d of [home, prefix, cache, tmp]) mkdirSync(d, { recursive: true });
  writeFileSync(npmrc, '');
  // Only what a process needs to start; no npm_* or tool variables from the caller.
  const keep = new Set(['PATH', 'SYSTEMROOT', 'COMSPEC', 'PATHEXT', 'WINDIR', 'LANG', 'TERM']);
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (keep.has(k.toUpperCase())) env[k] = v;
  Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    XDG_DATA_HOME: path.join(home, '.local', 'share'),
    TMPDIR: tmp,
    TEMP: tmp,
    TMP: tmp,
    RELAYBOOK_HOME: path.join(work, 'relaybook home'),
    CLAUDE_CONFIG_DIR: path.join(work, 'claude config'),
    CODEX_HOME: path.join(work, 'codex home'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: npmrc,
    NO_COLOR: '1',
    npm_config_update_notifier: 'false',
  });
  const pkg = WIN
    ? path.join(prefix, 'node_modules', 'relaybook')
    : path.join(prefix, 'lib', 'node_modules', 'relaybook');
  const shim = WIN ? path.join(prefix, 'relaybook.cmd') : path.join(prefix, 'bin', 'relaybook');
  return { work, home, prefix, cache, npmrc, env, pkg, shim };
}

const npmFlags = (l: Layout, cache = l.cache): string[] => [
  '--cache',
  cache,
  '--userconfig',
  l.npmrc,
  '--no-audit',
  '--no-fund',
  '--loglevel',
  'error',
];

function install(l: Layout, tarball: string): void {
  const r = npm(['install', '--global', '--prefix', l.prefix, ...npmFlags(l), tarball], {
    env: l.env,
  });
  check(
    r.status === 0,
    `npm install -g ${path.basename(tarball)} failed`,
    r as SpawnSyncReturns<string>,
  );
}

/** A command line quoted for cmd.exe, which runs relaybook.cmd. */
const cmdLine = (file: string, args: readonly string[]): string =>
  [file, ...args].map((a) => (/[\s&()^]/.test(a) ? `"${a}"` : a)).join(' ');

/** Runs the installed relaybook in `cwd`. Waits and retries while another writer is busy. */
function relaybook(l: Layout, cwd: string, args: readonly string[]): SpawnSyncReturns<string> {
  for (let attempt = 0; ; attempt++) {
    const r = WIN
      ? spawnSync(cmdLine(l.shim, args), { cwd, env: l.env, shell: true, encoding: 'utf8' })
      : spawnSync(l.shim, args, { cwd, env: l.env, encoding: 'utf8' });
    if (r.status !== 3 || attempt >= 20) return r;
    sleep(500);
  }
}

function json(r: SpawnSyncReturns<string>, what: string): Json {
  try {
    return JSON.parse(r.stdout) as Json;
  } catch {
    return fail(`${what} did not print JSON`, r);
  }
}

function newProject(l: Layout, name: string): string {
  const dir = path.join(l.work, name);
  mkdirSync(dir, { recursive: true });
  const r = spawnSync('git', ['init', '-q'], { cwd: dir, env: l.env, encoding: 'utf8' });
  check(r.status === 0, `git init in ${name} failed`, r);
  return dir;
}

const same = (a: string, b: string): boolean =>
  existsSync(a) && existsSync(b) && realpathSync.native(a) === realpathSync.native(b);

/** The file system's own spelling of `p`, or null if it isn't there. */
const realOrNull = (p: string): string | null => {
  try {
    return realpathSync.native(p);
  } catch {
    return null;
  }
};

/**
 * In a tool's parsed config, points every absolute command argument that names a file in the
 * folder `dist` at the same file under `gone` instead, as if that install had been removed.
 * Paths are compared as the file system resolves them, so another spelling of the same file
 * (a drive letter in the other case, a link) still counts, and a file merely named alike
 * doesn't. Returns how many arguments it changed.
 */
export function repointArgs(config: unknown, dist: string, gone: string): number {
  const root = realOrNull(dist);
  if (root === null) return 0;
  let n = 0;
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) {
      for (const x of v) walk(x);
      return;
    }
    if (typeof v !== 'object' || v === null) return;
    const o = v as Json;
    const args = o['args'];
    if (typeof o['command'] === 'string' && Array.isArray(args))
      args.forEach((a: unknown, i) => {
        if (typeof a !== 'string' || !path.isAbsolute(a)) return;
        const real = realOrNull(a);
        if (real === null) return;
        const rel = path.relative(root, real);
        if (rel === '' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel))
          return;
        args[i] = path.join(gone, rel);
        n++;
      });
    for (const x of Object.values(o)) walk(x);
  };
  walk(config);
  return n;
}

/** Every hook command object in a tool's settings file. */
function hookCommands(v: unknown, out: Json[] = []): Json[] {
  if (Array.isArray(v)) for (const x of v) hookCommands(x, out);
  else if (typeof v === 'object' && v !== null) {
    const o = v as Json;
    if (o['type'] === 'command') out.push(o);
    else for (const x of Object.values(o)) hookCommands(x, out);
  }
  return out;
}

function hookInput(project: string, event: string): string {
  return JSON.stringify({
    session_id: `smoke-${event.toLowerCase()}`,
    cwd: project,
    hook_event_name: event,
    transcript_path: path.join(project, 'none.jsonl'),
    source: 'startup',
    reason: 'other',
    error: 'unknown',
  });
}

/** Runs every hook in a project's settings as the tool would. Returns how many ran. */
function runHooks(l: Layout, project: string, expectOk: boolean): number {
  const hookFile = path.join(l.pkg, 'dist', 'hooks', 'hook.js');
  let n = 0;
  const claude = hookCommands(readJson(path.join(project, '.claude', 'settings.local.json')));
  for (const h of claude) {
    const args = h['args'] as string[];
    const [file = '', , event = ''] = args;
    check(h['command'] === 'node', `a Claude Code hook runs ${String(h['command'])}`);
    if (expectOk) check(same(file, hookFile), `a Claude Code hook runs ${file}, not ${hookFile}`);
    const r = spawnSync('node', args, {
      cwd: project,
      env: l.env,
      input: hookInput(project, event),
      encoding: 'utf8',
    });
    n++;
    if (!expectOk) {
      check(r.status !== 0, `the ${event} hook passed with its files gone`, r);
      return n;
    }
    check(r.status === 0, `the Claude Code ${event} hook failed`, r);
    if (event === 'SessionStart') {
      if (r.stdout !== '') json(r, 'the SessionStart hook');
    } else check(r.stdout === '', `the Claude Code ${event} hook printed something`, r);
  }
  const codexFile = path.join(project, '.codex', 'hooks.json');
  if (existsSync(codexFile))
    for (const h of hookCommands(readJson(codexFile))) {
      const cmd = String(h['command']);
      const event = cmd.split(' ').at(-1) ?? '';
      // Codex runs the command through a shell; so does this.
      const r = spawnSync(cmd, {
        cwd: project,
        env: l.env,
        shell: true,
        input: hookInput(project, event),
        encoding: 'utf8',
      });
      n++;
      check(r.status === 0, `the Codex ${event} hook failed: ${cmd}`, r);
      if (event !== 'SessionStart') check(r.stdout === '', `the Codex ${event} hook printed`, r);
    }
  return n;
}

function mcpHandshake(l: Layout, project: string, version: string): string[] {
  const server = (readJson(path.join(project, '.mcp.json'))['mcpServers'] as Json)[
    'relaybook'
  ] as Json;
  const args = server['args'] as string[];
  check(server['command'] === 'node', `.mcp.json runs ${String(server['command'])}`);
  check(
    same(args[0] ?? '', path.join(l.pkg, 'dist', 'bin.js')),
    `.mcp.json runs ${String(args[0])}`,
  );
  const input = [
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'smoke', version: '0' },
      },
    },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
  ]
    .map((m) => JSON.stringify(m))
    .join('\n');
  const r = spawnSync('node', args, {
    cwd: project,
    env: l.env,
    input: `${input}\n`,
    encoding: 'utf8',
  });
  check(r.status === 0, 'the MCP server failed', r);
  const replies = r.stdout
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as { id?: number; result?: Json });
  const info = replies.find((m) => m.id === 1)?.result?.['serverInfo'] as Json | undefined;
  check(info?.['name'] === 'relaybook', 'the MCP server is not named relaybook', r);
  check(
    info?.['version'] === version,
    `the MCP server says version ${String(info?.['version'])}`,
    r,
  );
  const tools = (replies.find((m) => m.id === 2)?.result?.['tools'] ?? []) as { name: string }[];
  check(tools.length === MCP_TOOLS, `the MCP server lists ${String(tools.length)} tools`, r);
  return tools.map((t) => t.name);
}

function connect(l: Layout, project: string, tool: string, want: string): void {
  const r = relaybook(l, project, ['connect', tool, '--write', '--json']);
  check(r.status === 0, `connect ${tool} --write failed`, r);
  const status = json(r, 'connect')['status'];
  check(status === want, `connect ${tool} --write says ${String(status)}, not ${want}`, r);
}

function doctor(l: Layout, project: string): Map<string, string> {
  const r = relaybook(l, project, ['doctor', '--json']);
  const checks = (json(r, 'doctor')['checks'] ?? []) as { name: string; level: string }[];
  const levels = new Map(checks.map((c) => [c.name, c.level]));
  const fails = checks.filter((c) => c.level === 'fail').map((c) => c.name);
  // Below the supported Node version, doctor fails its node check, and only that one.
  const allowed = nodeSupported() ? [] : ['node'];
  check(
    fails.every((f) => allowed.includes(f)) && r.status === (fails.length === 0 ? 0 : 4),
    `doctor failed: ${fails.join(', ')}`,
    r,
  );
  return levels;
}

function steps(tarball: string, from: string | undefined, work: string): string[] {
  const version = versionOf(tarball);
  const l = layout(work);
  const done: string[] = [];
  const ok = (s: string): void => {
    done.push(s);
    process.stdout.write(`ok   ${s}\n`);
  };
  cpSync(path.join(FIXTURES, 'claude-code', '2.1.318'), String(l.env['CLAUDE_CONFIG_DIR']), {
    recursive: true,
  });
  cpSync(path.join(FIXTURES, 'codex', '0.169.0-alpha.11.1'), String(l.env['CODEX_HOME']), {
    recursive: true,
  });
  const project = newProject(l, 'my project');

  if (from !== undefined) {
    install(l, from);
    const old = relaybook(l, project, ['--version']);
    check(
      old.stdout.trim() === versionOf(from),
      `the older install says ${old.stdout.trim()}`,
      old,
    );
    connect(l, project, 'claude-code', 'connected');
    connect(l, project, 'codex', 'connected');
    ok(`installed ${versionOf(from)} and connected both tools`);
  }

  install(l, tarball);
  check(existsSync(l.shim), `npm made no launcher at ${l.shim}`);
  check(existsSync(path.join(l.pkg, 'dist', 'bin.js')), 'dist/bin.js is not installed');
  check(
    existsSync(path.join(l.pkg, 'dist', 'hooks', 'hook.js')),
    'dist/hooks/hook.js is not installed',
  );
  if (!WIN) {
    const mode = statSync(realpathSync(l.shim)).mode;
    check((mode & 0o111) !== 0, `the installed command is not executable (${mode.toString(8)})`);
  }
  ok(`npm install -g ${path.basename(tarball)} into a prefix with spaces`);

  const ls = npm(['ls', '--global', '--prefix', l.prefix, '--all', '--json'], { env: l.env });
  const tree = JSON.parse(ls.stdout) as { dependencies?: Record<string, Json> };
  const own = tree.dependencies?.['relaybook']?.['dependencies'] as Json | undefined;
  check(
    JSON.stringify(Object.keys(own ?? {}).sort()) === '["@modelcontextprotocol/server","zod"]',
    `relaybook depends on ${Object.keys(own ?? {}).join(', ')}`,
  );
  check(!ls.stdout.includes('@relaybook/'), 'a @relaybook/* package was installed');
  ok('dependencies: @modelcontextprotocol/server and zod, nothing else of ours');

  const v = relaybook(l, project, ['--version']);
  check(
    v.status === 0 && v.stdout.trim() === version,
    `relaybook --version says ${v.stdout.trim()}`,
    v,
  );
  ok(`relaybook --version is ${version}`);
  for (const args of [['--help'], ['rules', '--help']]) {
    const r = relaybook(l, project, args);
    check(r.status === 0 && r.stdout.length > 0, `relaybook ${args.join(' ')} failed`, r);
  }
  ok('relaybook --help and rules --help');

  const state = from === undefined ? 'connected' : 'already';
  connect(l, project, 'claude-code', state);
  connect(l, project, 'codex', state);
  ok(
    from === undefined
      ? 'connect claude-code and codex --write'
      : 'after the upgrade, both tools are already connected with the same paths',
  );

  const tools = mcpHandshake(l, project, version);
  ok(`MCP from .mcp.json: serverInfo ${version}, tools ${tools.join(', ')}`);

  const ran = runHooks(l, project, true);
  ok(`${String(ran)} configured hooks ran: exit 0, nothing printed on stop`);

  const s = relaybook(l, project, ['sync', '--json']);
  check(s.status === 0, 'sync failed', s);
  const search = relaybook(l, project, ['search', 'calc', '--all', '--json']);
  const hits = (json(search, 'search')['hits'] ?? []) as unknown[];
  check(
    search.status === 0 && hits.length > 0,
    'search found nothing in the synced fixtures',
    search,
  );
  ok(`sync and search on synthetic histories: ${String(hits.length)} hit(s)`);

  for (const args of [
    ['rules', 'init'],
    ['rules', 'sync', '--write'],
    ['rules', 'check'],
  ]) {
    const r = relaybook(l, project, args);
    check(r.status === 0, `relaybook ${args.join(' ')} failed`, r);
  }
  check(existsSync(path.join(project, 'CLAUDE.md')), 'rules sync wrote no CLAUDE.md');
  ok('rules init, sync --write and check');

  const levels = doctor(l, project);
  for (const name of ['sqlite', 'index', 'connect claude-code', 'connect codex', 'rules'])
    check(levels.get(name) === 'ok', `doctor ${name} is ${String(levels.get(name))}`);
  ok(
    `doctor: sqlite, index, both connections and rules ok${nodeSupported() ? '' : ' (node fails: below 24.15.0)'}`,
  );

  // A project still pointing at an install that is gone: doctor says so, connect repairs it.
  const moved = newProject(l, 'moved install project');
  connect(l, moved, 'claude-code', 'connected');
  const dist = path.join(l.pkg, 'dist');
  const gone = path.join(l.work, 'old install', 'dist');
  for (const f of ['.mcp.json', path.join('.claude', 'settings.local.json')]) {
    const p = path.join(moved, f);
    const config = readJson(p);
    // The MCP server's bin.js, or every hook's hook.js: each must be a file of this install.
    const expected = f === '.mcp.json' ? 1 : hookCommands(config).length;
    const n = repointArgs(config, dist, gone);
    check(
      n > 0 && n === expected,
      `${f} names ${String(n)} file(s) in ${dist}, not ${String(expected)}`,
    );
    check(repointArgs(config, dist, gone) === 0, `${f} still names a file in ${dist}`);
    writeFileSync(p, `${JSON.stringify(config, null, 2)}\n`);
  }
  check(doctor(l, moved).get('connect claude-code') !== 'ok', 'doctor missed the missing files');
  connect(l, moved, 'claude-code', 'connected');
  check(doctor(l, moved).get('connect claude-code') === 'ok', 'connect did not repair the paths');
  runHooks(l, moved, true);
  ok('a project pointing at a removed install: doctor reports it, connect --write repairs it');

  // npx installs into a temporary cache: connect warns, and refuses to write.
  const npxProject = newProject(l, 'npx project');
  const npxCache = path.join(l.work, 'npx cache');
  const exec = (args: string[]): SpawnSyncReturns<string> =>
    npm(
      ['exec', '--yes', ...npmFlags(l, npxCache), '--package', tarball, '--', 'relaybook', ...args],
      { cwd: npxProject, env: l.env },
    ) as SpawnSyncReturns<string>;
  const dry = exec(['connect', 'claude-code']);
  check(
    dry.status === 0 && dry.stdout.includes('temporary npx folder'),
    'npx dry run did not warn',
    dry,
  );
  const refused = exec(['connect', 'claude-code', '--write']);
  check(refused.status === 2, 'npx connect --write was not refused with exit 2', refused);
  check(refused.stderr.includes('npm install -g relaybook'), 'the refusal gives no fix', refused);
  for (const f of ['.mcp.json', '.claude', '.codex'])
    check(!existsSync(path.join(npxProject, f)), `npx connect --write left ${f}`);
  ok('npx: connect warns, connect --write exits 2 and writes nothing');

  for (const tool of ['claude-code', 'codex']) {
    const r = relaybook(l, project, ['disconnect', tool, '--write', '--json']);
    check(
      r.status === 0 && json(r, 'disconnect')['status'] === 'disconnected',
      `disconnect ${tool}`,
      r,
    );
  }
  check(!existsSync(path.join(project, '.mcp.json')), 'disconnect left .mcp.json');
  check(
    !existsSync(path.join(project, '.codex', 'hooks.json')),
    'disconnect left .codex/hooks.json',
  );
  ok('disconnect claude-code and codex --write');

  // Uninstalled, a connected project's hooks fail; installed again, the same paths work.
  const un = npm(['uninstall', '--global', '--prefix', l.prefix, ...npmFlags(l), 'relaybook'], {
    env: l.env,
  });
  check(un.status === 0, 'npm uninstall -g failed', un as SpawnSyncReturns<string>);
  runHooks(l, moved, false);
  install(l, tarball);
  runHooks(l, moved, true);
  ok('after uninstall the hooks fail; reinstalled, the same paths work again');
  return done;
}

const USAGE =
  'usage: node scripts/smoke-package.ts <relaybook-x.y.z.tgz> [--from <older.tgz>] [--work <dir> | --keep]';

export interface SmokeArgs {
  tarball: string;
  from?: string;
  /** A folder given with --work: new or empty, and never deleted. */
  work?: string;
  /** Keep the temporary work folder even when every check passes. */
  keep: boolean;
}

const sameFile = (a: string, b: string): boolean => {
  const ka = realpathSync.native(a);
  const kb = realpathSync.native(b);
  return WIN || process.platform === 'darwin' ? ka.toLowerCase() === kb.toLowerCase() : ka === kb;
};

/**
 * Reads and checks the arguments, before anything is created or written. Throws on a missing,
 * empty, repeated, option-like or conflicting argument, and on a tarball that isn't there or
 * isn't named relaybook-<version>.tgz.
 */
export function parseSmokeArgs(args: readonly string[], cwd = process.cwd()): SmokeArgs {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...args],
      options: {
        from: { type: 'string', multiple: true },
        work: { type: 'string', multiple: true },
        keep: { type: 'boolean', multiple: true },
      },
      strict: true,
      allowPositionals: true,
    });
  } catch (err) {
    throw new Error(`${err instanceof Error ? err.message : String(err)}\n${USAGE}`, {
      cause: err,
    });
  }
  const { values, positionals } = parsed;
  if (positionals.length !== 1)
    throw new Error(`give exactly one tarball, not ${String(positionals.length)}\n${USAGE}`);
  const one = (name: string, v: string[] | undefined): string | undefined => {
    if (v === undefined) return undefined;
    if (v.length !== 1) throw new Error(`--${name} was given more than once`);
    const s = v[0] ?? '';
    if (s.trim() === '') throw new Error(`--${name} needs a value, and it was empty`);
    if (s.startsWith('-')) throw new Error(`--${name} ${s} looks like an option`);
    if (s.includes('\0')) throw new Error(`--${name} has a NUL character`);
    return path.resolve(cwd, s);
  };
  if ((values.keep?.length ?? 0) > 1) throw new Error('--keep was given more than once');
  const keep = values.keep !== undefined;
  const work = one('work', values.work);
  if (keep && work !== undefined)
    throw new Error('--keep is for the temporary work folder; a --work folder is always kept');
  const tarballs: [string, string][] = [['tarball', positionals[0] ?? '']];
  const from = one('from', values.from);
  if (from !== undefined) tarballs.push(['--from', from]);
  for (const [what, t] of tarballs) {
    if (t.trim() === '' || t.startsWith('-')) throw new Error(`${what} "${t}" is not a file`);
    const file = path.resolve(cwd, t);
    if (!/^relaybook-.+\.tgz$/.test(path.basename(file)))
      throw new Error(`${what} ${file} is not named relaybook-<version>.tgz`);
    let st;
    try {
      st = statSync(file);
    } catch {
      throw new Error(`${what} ${file} doesn't exist`);
    }
    if (!st.isFile()) throw new Error(`${what} ${file} is not a file`);
  }
  const tarball = path.resolve(cwd, positionals[0] ?? '');
  if (from !== undefined && sameFile(tarball, from))
    throw new Error('--from is the same file as the tarball; give the older version');
  return {
    tarball,
    ...(from === undefined ? {} : { from }),
    ...(work === undefined ? {} : { work }),
    keep,
  };
}

export interface Work {
  dir: string;
  /** True for the temporary folder this script made, the only one it may delete. */
  owned: boolean;
}

/**
 * The work folder: a new temporary one, or the --work folder, which must be new or empty
 * (and not a link or junction), so no file of the caller's can be overwritten.
 */
export function prepareWork(work: string | undefined, temp = tmpdir()): Work {
  if (work === undefined)
    return { dir: mkdtempSync(path.join(temp, 'relaybook smoke ')), owned: true };
  let st;
  try {
    st = lstatSync(work);
  } catch {
    mkdirSync(work, { recursive: true });
    return { dir: work, owned: false };
  }
  if (st.isSymbolicLink()) throw new Error(`--work ${work} is a link or junction`);
  if (!st.isDirectory()) throw new Error(`--work ${work} is not a folder`);
  if (readdirSync(work).length > 0)
    throw new Error(`--work ${work} is not empty; give a new or empty folder`);
  return { dir: work, owned: false };
}

/**
 * Deletes the work folder only if this script made it, every check passed and --keep wasn't
 * given. Returns what happened, for the log.
 */
export function finishWork(w: Work, passed: boolean, keep: boolean): string {
  if (!w.owned) return `kept ${w.dir} (given with --work)`;
  if (!passed) return `kept ${w.dir} for the failure's evidence`;
  if (keep) return `kept ${w.dir} (--keep)`;
  try {
    rmSync(w.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    return `removed ${w.dir}`;
  } catch (err) {
    return `couldn't remove ${w.dir}: ${err instanceof Error ? err.message : String(err)}`;
  }
}

function main(): void {
  let args: SmokeArgs;
  try {
    args = parseSmokeArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 2;
    return;
  }
  let w: Work;
  try {
    w = prepareWork(args.work);
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 2;
    return;
  }
  const npmV = npm(['--version']).stdout.trim();
  process.stdout.write(
    `relaybook package check: ${process.platform} ${process.arch}, Node ${process.versions.node}, npm ${npmV}, SQLite ${process.versions['sqlite'] ?? '?'}\nwork folder: ${w.dir}\n`,
  );
  if (!nodeSupported())
    process.stdout.write('note: this Node is older than 24.15.0, which Relaybook requires\n');
  let passed = false;
  try {
    const done = steps(args.tarball, args.from, w.dir);
    process.stdout.write(`${String(done.length)} checks passed\n`);
    passed = true;
  } catch (err) {
    process.stderr.write(`FAIL ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  }
  process.stdout.write(`${finishWork(w, passed, args.keep)}\n`);
}

if (import.meta.main) main();
