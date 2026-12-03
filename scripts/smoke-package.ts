// Installs a packed relaybook tarball the way a user does and checks that the installed
// command works end to end.
//
//   node scripts/smoke-package.ts <relaybook-x.y.z.tgz> [--from <older.tgz>] [--work <dir>]
//
// Everything happens under one work folder (a new temporary one unless --work is given) whose
// path has spaces in it: the npm prefix, the npm caches, the home folder, the tools' config
// folders, Relaybook's data folder and the test projects. Nothing outside it is read or
// written, except the synthetic tool histories copied from this repository's fixtures. The
// third-party dependencies are fetched from the npm registry into the work folder's own cache.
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
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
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
  const gone = path.join(l.work, 'old install', 'dist');
  for (const f of ['.mcp.json', path.join('.claude', 'settings.local.json')]) {
    const p = path.join(moved, f);
    const text = readFileSync(p, 'utf8');
    const dist = JSON.stringify(path.join(realpathSync.native(l.pkg), 'dist')).slice(1, -1);
    check(text.includes(dist), `${f} does not name ${dist}`);
    writeFileSync(p, text.replaceAll(dist, JSON.stringify(gone).slice(1, -1)));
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

function main(): void {
  const args = process.argv.slice(2);
  const opt = (name: string): string | undefined => {
    const i = args.indexOf(name);
    return i === -1 ? undefined : args[i + 1];
  };
  const tarball = args[0];
  if (tarball === undefined || tarball.startsWith('--')) {
    process.stderr.write(
      'usage: smoke-package.ts <relaybook-x.y.z.tgz> [--from <older.tgz>] [--work <dir>]\n',
    );
    process.exitCode = 2;
    return;
  }
  const from = opt('--from');
  const workArg = opt('--work');
  const work =
    workArg === undefined
      ? mkdtempSync(path.join(tmpdir(), 'relaybook smoke '))
      : path.resolve(workArg);
  mkdirSync(work, { recursive: true });
  const npmV = npm(['--version']).stdout.trim();
  process.stdout.write(
    `relaybook package check: ${process.platform} ${process.arch}, Node ${process.versions.node}, npm ${npmV}, SQLite ${process.versions['sqlite'] ?? '?'}\nwork folder: ${work}\n`,
  );
  if (!nodeSupported())
    process.stdout.write('note: this Node is older than 24.15.0, which Relaybook requires\n');
  try {
    const done = steps(
      path.resolve(tarball),
      from === undefined ? undefined : path.resolve(from),
      work,
    );
    process.stdout.write(`${String(done.length)} checks passed\n`);
  } catch (err) {
    process.stderr.write(`FAIL ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  }
}

if (import.meta.main) main();
