// What `connect` adds to a tool's project files, and how it finds its own entries again.
//
// An entry is Relaybook's when its shape says so: the MCP server is named `relaybook` and
// runs `<something>/bin.js mcp`; a hook runs `<something>/hook.js <tool> <event>`. The test
// is on shape, not on the exact path, so an entry left by an older install (another path)
// is updated in place instead of being added a second time. No marker key is added to a
// file: a tool that validates its settings could refuse an unknown key.
//
// Everything here is a pure function on parsed JSON. The caller parses, calls, serializes.

import path from 'node:path';
import type { JsonObject } from './jsonfile.ts';
import { ConnectError, isObject } from './jsonfile.ts';

export type ConnectTool = 'claude-code' | 'codex';
export type FileKind = 'mcp' | 'claude-settings' | 'codex-hooks';

export const SERVER_NAME = 'relaybook';

/** Hook events registered per tool, with the `timeout` seconds written for each. */
export const EVENTS: Record<ConnectTool, readonly string[]> = {
  'claude-code': ['SessionStart', 'Stop', 'StopFailure', 'SessionEnd'],
  codex: ['SessionStart', 'Stop', 'SessionEnd'],
};

export interface EntryPaths {
  /** Absolute path of the hook entry (`hook.js`). */
  hook: string;
  /** Absolute path of the command line entry (`bin.js`). */
  cli: string;
  /** `timeout` in seconds for each event. */
  timeout: Readonly<Record<string, number>>;
}

export interface Edit {
  /** What was added or updated, one short label each. */
  changes: string[];
  /** Containers this edit created, so a disconnect can remove the empty ones. */
  created: string[];
}

const base = (p: string): string => p.split(/[\\/]/).at(-1) ?? '';
const strings = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((x) => typeof x === 'string');

// -- identification -----------------------------------------------------------------

export function isOurServer(v: unknown): boolean {
  if (!isObject(v) || v['command'] !== 'node' || !strings(v['args'])) return false;
  const [file, sub, ...rest] = v['args'];
  return (
    file !== undefined && /^bin\.(js|ts)$/.test(base(file)) && sub === 'mcp' && rest.length === 0
  );
}

/** The event of a hook entry that is Relaybook's, or null. */
export function ourHookEvent(tool: ConnectTool, v: unknown): string | null {
  if (!isObject(v) || v['type'] !== 'command') return null;
  if (tool === 'claude-code') {
    if (v['command'] !== 'node' || !strings(v['args']) || v['args'].length !== 3) return null;
    const [file, t, event] = v['args'] as [string, string, string];
    return /^hook\.(js|ts)$/.test(base(file)) && t === tool && EVENTS[tool].includes(event)
      ? event
      : null;
  }
  const parsed = parseCodexCommand(v['command']);
  return parsed !== null &&
    /^hook\.(js|ts)$/.test(base(parsed.file)) &&
    EVENTS[tool].includes(parsed.event)
    ? parsed.event
    : null;
}

// -- Codex's command string ---------------------------------------------------------
//
// Codex runs a hook's `command` through a shell, so the path in it has to survive that
// shell. Adding double quotes isn't enough: inside them a POSIX shell still expands `$()`,
// backticks and `$VAR`, cmd.exe still expands `%VAR%`, and PowerShell still expands `$` and
// backticks. So it's done per platform:
// - POSIX: the path goes in single quotes, where nothing is special but the quote itself,
//   written as '\''. Any path can be carried this way.
// - Windows: which shell runs it isn't known, and cmd.exe and PowerShell quote differently,
//   so the path goes in double quotes and a path with a character either shell would act
//   on inside them (% ! $ ` ") is refused. Everything else (spaces, & ^ ( ) ; ' [ ]) is
//   literal in both.
// A control character (a line break, NUL, ...) is refused on every platform.

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;
const WINDOWS_ACTIVE = /["%!$`]/;

/** The shell command that runs the hook entry for `event`, or a ConnectError. */
export function codexCommand(
  hook: string,
  event: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (CONTROL.test(hook))
    throw new ConnectError(
      'The hook path contains a control character, such as a line break.',
      'Install Relaybook in a folder whose path has only ordinary characters.',
    );
  if (platform === 'win32') {
    if (WINDOWS_ACTIVE.test(hook))
      throw new ConnectError(
        'The hook path contains one of the characters " % ! $ `, which a Windows shell would act on.',
        'Install Relaybook in a folder whose path has none of them, then run the command again.',
      );
    return `node "${hook}" codex ${event}`;
  }
  return `node '${hook.replaceAll("'", `'\\''`)}' codex ${event}`;
}

/** The hook path and event in a command that `codexCommand` wrote (either quoting). */
export function parseCodexCommand(cmd: unknown): { file: string; event: string } | null {
  if (typeof cmd !== 'string') return null;
  const win = /^node "([^"]+)" codex ([A-Za-z]+)$/.exec(cmd);
  if (win?.[1] !== undefined && win[2] !== undefined) return { file: win[1], event: win[2] };
  const posix = /^node '((?:[^']|'\\'')+)' codex ([A-Za-z]+)$/.exec(cmd);
  if (posix?.[1] !== undefined && posix[2] !== undefined)
    return { file: posix[1].replaceAll("'\\''", "'"), event: posix[2] };
  return null;
}

// -- what to write ------------------------------------------------------------------

export function serverEntry(p: EntryPaths): JsonObject {
  return { type: 'stdio', command: 'node', args: [p.cli, 'mcp'], env: {} };
}

export function hookEntry(tool: ConnectTool, event: string, p: EntryPaths): JsonObject {
  const timeout = p.timeout[event] ?? 5;
  if (tool === 'claude-code')
    return { type: 'command', command: 'node', args: [p.hook, tool, event], timeout };
  return { type: 'command', command: codexCommand(p.hook, event), timeout };
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

function container(obj: JsonObject, key: string, make: () => unknown, label: string, edit: Edit) {
  const have = obj[key];
  if (have === undefined) {
    const v = make();
    obj[key] = v;
    edit.created.push(label);
    return v;
  }
  return have;
}

function refuse(file: string, what: string): never {
  throw new ConnectError(
    `${file}: ${what}, so Relaybook did not touch it.`,
    `Fix ${file} by hand (or remove that part), then run the command again.`,
  );
}

// -- connect ------------------------------------------------------------------------

/** Adds or updates the `relaybook` server in `.mcp.json`. */
function connectMcp(obj: JsonObject, p: EntryPaths, file: string, edit: Edit): void {
  const servers = container(obj, 'mcpServers', () => ({}), 'mcpServers', edit);
  if (!isObject(servers)) return refuse(file, '`mcpServers` is not an object');
  const have = servers[SERVER_NAME];
  const want = serverEntry(p);
  if (have === undefined) {
    servers[SERVER_NAME] = want;
    edit.changes.push(`mcpServers.${SERVER_NAME}`);
  } else if (!isOurServer(have)) {
    throw new ConnectError(
      `${file} already has an MCP server named "${SERVER_NAME}" that Relaybook did not write.`,
      `Rename or remove that entry in ${file}, then run the command again.`,
    );
  } else if (!same(have, want)) {
    servers[SERVER_NAME] = want;
    edit.changes.push(`mcpServers.${SERVER_NAME} (updated)`);
  }
}

/** Adds or updates one hook per event, and approves the MCP server for this project. */
function connectHooks(
  tool: ConnectTool,
  obj: JsonObject,
  p: EntryPaths,
  file: string,
  edit: Edit,
  approve: boolean,
): void {
  const hooks = container(obj, 'hooks', () => ({}), 'hooks', edit);
  if (!isObject(hooks)) return refuse(file, '`hooks` is not an object');
  for (const event of EVENTS[tool]) {
    const groups = container(hooks, event, () => [], `hooks.${event}`, edit);
    if (!Array.isArray(groups)) return refuse(file, `\`hooks.${event}\` is not a list`);
    const want = hookEntry(tool, event, p);
    let found = false;
    for (const g of groups as unknown[]) {
      if (!isObject(g)) continue;
      const list = g['hooks'];
      if (!Array.isArray(list)) continue;
      for (let i = 0; i < list.length; i++) {
        if (ourHookEvent(tool, list[i]) !== event) continue;
        if (found) {
          list.splice(i--, 1);
          edit.changes.push(`hooks.${event} (duplicate removed)`);
        } else {
          found = true;
          if (!same(list[i], want)) {
            list[i] = want;
            edit.changes.push(`hooks.${event} (updated)`);
          }
        }
      }
    }
    if (!found) {
      (groups as unknown[]).push({ hooks: [want] });
      edit.changes.push(`hooks.${event}`);
    }
  }
  if (!approve) return;
  const enabled = container(obj, 'enabledMcpjsonServers', () => [], 'enabledMcpjsonServers', edit);
  if (!strings(enabled)) return refuse(file, '`enabledMcpjsonServers` is not a list of names');
  if (!enabled.includes(SERVER_NAME)) {
    enabled.push(SERVER_NAME);
    edit.changes.push(`enabledMcpjsonServers.${SERVER_NAME}`);
  }
}

/** Applies Relaybook's entries to one parsed file. Mutates `obj`. Throws ConnectError. */
export function connectEdit(
  tool: ConnectTool,
  kind: FileKind,
  obj: JsonObject,
  p: EntryPaths,
  file: string,
): Edit {
  const edit: Edit = { changes: [], created: [] };
  if (kind === 'mcp') connectMcp(obj, p, file, edit);
  else connectHooks(tool, obj, p, file, edit, kind === 'claude-settings');
  return edit;
}

// -- disconnect ---------------------------------------------------------------------

/**
 * Removes Relaybook's entries from one parsed file. Mutates `obj`. `created` lists the
 * containers connect made, which are removed when they end up empty; `approved` says
 * whether connect added the server's name to `enabledMcpjsonServers` (a name the user
 * already had stays). Returns the labels of what was removed.
 */
export function disconnectEdit(
  tool: ConnectTool,
  kind: FileKind,
  obj: JsonObject,
  created: readonly string[],
  approved: boolean,
): string[] {
  const removed: string[] = [];
  const dropEmpty = (parent: JsonObject, key: string, label: string): void => {
    const v = parent[key];
    const empty = Array.isArray(v) ? v.length === 0 : isObject(v) && Object.keys(v).length === 0;
    if (empty && created.includes(label)) Reflect.deleteProperty(parent, key);
  };
  if (kind === 'mcp') {
    const servers = obj['mcpServers'];
    if (isObject(servers) && isOurServer(servers[SERVER_NAME])) {
      Reflect.deleteProperty(servers, SERVER_NAME);
      removed.push(`mcpServers.${SERVER_NAME}`);
      dropEmpty(obj, 'mcpServers', 'mcpServers');
    }
    return removed;
  }
  const hooks = obj['hooks'];
  if (isObject(hooks)) {
    for (const event of EVENTS[tool]) {
      const groups = hooks[event];
      if (!Array.isArray(groups)) continue;
      for (let gi = 0; gi < groups.length; gi++) {
        const g: unknown = groups[gi];
        if (!isObject(g) || !Array.isArray(g['hooks'])) continue;
        const list = g['hooks'] as unknown[];
        for (let i = 0; i < list.length; i++)
          if (ourHookEvent(tool, list[i]) === event) {
            list.splice(i--, 1);
            removed.push(`hooks.${event}`);
          }
        if (list.length === 0 && Object.keys(g).every((k) => k === 'hooks' || k === 'matcher'))
          groups.splice(gi--, 1);
      }
      if (groups.length === 0) Reflect.deleteProperty(hooks, event);
    }
    if (Object.keys(hooks).length === 0 && created.includes('hooks'))
      Reflect.deleteProperty(obj, 'hooks');
  }
  if (kind === 'claude-settings' && approved && Array.isArray(obj['enabledMcpjsonServers'])) {
    const list = obj['enabledMcpjsonServers'] as unknown[];
    const at = list.indexOf(SERVER_NAME);
    if (at >= 0) {
      list.splice(at, 1);
      removed.push(`enabledMcpjsonServers.${SERVER_NAME}`);
      dropEmpty(obj, 'enabledMcpjsonServers', 'enabledMcpjsonServers');
    }
  }
  return removed;
}

/** The files `connect` edits for a tool, relative to the project folder. */
export const FILES: Record<ConnectTool, readonly { rel: string; kind: FileKind }[]> = {
  'claude-code': [
    { rel: '.mcp.json', kind: 'mcp' },
    { rel: path.posix.join('.claude', 'settings.local.json'), kind: 'claude-settings' },
  ],
  codex: [{ rel: path.posix.join('.codex', 'hooks.json'), kind: 'codex-hooks' }],
};

/** What to add to Codex's project `config.toml` by hand: Relaybook has no TOML writer. */
export function codexMcpSnippet(p: EntryPaths): string[] | null {
  // A TOML literal string has no escapes, so a quote or a control character can't be carried.
  if (p.cli.includes("'") || CONTROL.test(p.cli)) return null;
  return [`[mcp_servers.${SERVER_NAME}]`, `command = 'node'`, `args = ['${p.cli}', 'mcp']`];
}
