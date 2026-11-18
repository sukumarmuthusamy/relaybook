// What `doctor` says about the hooks and the MCP server: read-only, and only about
// Relaybook's own entries. Nothing here changes a file.

import type { Home } from '@relaybook/core';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import type { Check } from '../doctor.ts';
import type { ConnectTool, FileKind } from './entries.ts';
import { EVENTS, FILES, isOurServer, ourHookEvent, SERVER_NAME } from './entries.ts';
import { isObject, parseJsonFile } from './jsonfile.ts';

interface Found {
  /** Events that have one of our hooks. */
  events: string[];
  /** Paths our hook entries point at. */
  hookFiles: string[];
  server: boolean;
  /** Paths of our MCP server entry. */
  serverFiles: string[];
  problems: string[];
}

function scan(tool: ConnectTool, projectDir: string): Found {
  const out: Found = { events: [], hookFiles: [], server: false, serverFiles: [], problems: [] };
  for (const spec of FILES[tool]) {
    const file = path.join(projectDir, ...spec.rel.split('/'));
    let bytes: Buffer;
    try {
      bytes = readFileSync(file);
    } catch {
      continue;
    }
    try {
      inspect(tool, spec.kind, parseJsonFile(bytes, spec.rel).value, out);
    } catch {
      out.problems.push(`${spec.rel} can not be read as JSON`);
    }
  }
  return out;
}

function inspect(
  tool: ConnectTool,
  kind: FileKind,
  obj: Record<string, unknown>,
  out: Found,
): void {
  if (kind === 'mcp') {
    const servers = obj['mcpServers'];
    const s = isObject(servers) ? servers[SERVER_NAME] : undefined;
    if (isOurServer(s)) {
      out.server = true;
      const args = (s as { args: string[] }).args;
      if (args[0] !== undefined) out.serverFiles.push(args[0]);
    }
    return;
  }
  const hooks = obj['hooks'];
  if (!isObject(hooks)) return;
  for (const event of EVENTS[tool]) {
    const groups = hooks[event];
    if (!Array.isArray(groups)) continue;
    for (const g of groups as unknown[]) {
      if (!isObject(g) || !Array.isArray(g['hooks'])) continue;
      for (const h of g['hooks'] as unknown[]) {
        if (ourHookEvent(tool, h) !== event) continue;
        out.events.push(event);
        const file = hookPathOf(tool, h);
        if (file !== null) out.hookFiles.push(file);
      }
    }
  }
}

function hookPathOf(tool: ConnectTool, h: unknown): string | null {
  if (!isObject(h)) return null;
  if (tool === 'claude-code') {
    const a = h['args'];
    return Array.isArray(a) && typeof a[0] === 'string' ? a[0] : null;
  }
  const m = /^node "([^"]+)"/.exec(typeof h['command'] === 'string' ? h['command'] : '');
  return m?.[1] ?? null;
}

/** One check for one tool in one project. */
export function checkConnection(tool: ConnectTool, projectDir: string): Check {
  const name = `connect ${tool}`;
  const f = scan(tool, projectDir);
  const fix = `relaybook connect ${tool} --write`;
  if (f.problems.length > 0)
    return {
      name,
      level: 'warn',
      detail: `${f.problems.join('; ')}.`,
      fix: 'Fix the file by hand; Relaybook does not edit a file it can not read.',
    };
  if (f.events.length === 0 && !f.server)
    return {
      name,
      level: 'ok',
      detail: `not connected in this project. To hand sessions off automatically: ${fix}`,
    };
  const want = EVENTS[tool];
  const missing = want.filter((e) => !f.events.includes(e));
  const needServer = tool === 'claude-code';
  if (missing.length > 0 || (needServer && !f.server))
    return {
      name,
      level: 'warn',
      detail: `partly connected: ${[
        ...(missing.length > 0 ? [`no hook for ${missing.join(', ')}`] : []),
        ...(needServer && !f.server ? ['no MCP server'] : []),
      ].join('; ')}.`,
      fix,
    };
  const gone = [...f.hookFiles, ...f.serverFiles].filter((p) => !existsSync(p));
  if (gone.length > 0)
    return {
      name,
      level: 'warn',
      detail: `a path it points at is gone: ${gone[0] ?? ''}.`,
      fix: `${fix} (updates the paths)`,
    };
  return {
    name,
    level: 'ok',
    detail: `${String(f.events.length)} hooks${needServer ? ' and the MCP server' : ''} registered in this project.`,
  };
}

const DAY = 86_400_000;

/** The spool: how much is waiting for a sync, and whether it has been waiting a while. */
export function checkSpool(home: Home, now: number): Check {
  const dir = home.spool;
  let waiting = 0;
  let oldest = now;
  try {
    for (const name of readdirSync(dir)) {
      if (!/\.jsonl(\.work)?$/.test(name)) continue;
      const file = path.join(dir, name);
      const st = statSync(file);
      if (st.size === 0) continue;
      waiting += readFileSync(file, 'utf8')
        .split('\n')
        .filter((l) => l !== '').length;
      oldest = Math.min(oldest, st.mtimeMs);
    }
  } catch {
    // No spool folder: no hook has run yet.
  }
  if (waiting === 0) return { name: 'spool', level: 'ok', detail: 'no hook lines waiting.' };
  if (now - oldest > DAY)
    return {
      name: 'spool',
      level: 'warn',
      detail: `${String(waiting)} hook line(s) have waited over a day for a sync.`,
      fix: 'relaybook sync',
    };
  return {
    name: 'spool',
    level: 'ok',
    detail: `${String(waiting)} hook line(s) waiting for the next sync.`,
  };
}

/** Hook failures logged in the last day, by code. A hook never fails the tool; this is how you'd know. */
export function checkHookLog(home: Home, now: number): Check {
  const file = path.join(home.logs, 'hook.jsonl');
  const counts = new Map<string, number>();
  try {
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (line === '') continue;
      try {
        const v = JSON.parse(line) as { at?: unknown; code?: unknown };
        if (typeof v.at === 'number' && now - v.at < DAY && typeof v.code === 'string')
          counts.set(v.code, (counts.get(v.code) ?? 0) + 1);
      } catch {
        // A cut line: skip it.
      }
    }
  } catch {
    return { name: 'hooks', level: 'ok', detail: 'no hook problems logged.' };
  }
  if (counts.size === 0)
    return { name: 'hooks', level: 'ok', detail: 'no hook problems in the last day.' };
  const list = [...counts].map(([c, n]) => `${c} x${String(n)}`).join(', ');
  return {
    name: 'hooks',
    level: 'warn',
    detail: `hook problems in the last day: ${list}.`,
    fix: 'Run `relaybook doctor` again after the next session; a code of "timeout" means the machine was slow, "input" that a tool sent something unexpected.',
  };
}

/** A connect or disconnect that could not put a file back leaves a marker until it is fixed. */
export function checkRestores(home: Home): Check {
  const dir = path.join(home.root, 'connect');
  const bad: string[] = [];
  try {
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.failed.json')) continue;
      const v = JSON.parse(readFileSync(path.join(dir, name), 'utf8')) as {
        files?: { file?: unknown; backup?: unknown }[];
      };
      for (const f of v.files ?? [])
        if (typeof f.file === 'string' && typeof f.backup === 'string' && existsSync(f.backup)) {
          let same = false;
          try {
            same = readFileSync(f.file).equals(readFileSync(f.backup));
          } catch {
            same = false;
          }
          if (!same) bad.push(`copy ${f.backup} over ${f.file}`);
        }
    }
  } catch {
    return { name: 'connect backups', level: 'ok', detail: 'nothing to restore.' };
  }
  if (bad.length === 0)
    return { name: 'connect backups', level: 'ok', detail: 'nothing to restore.' };
  return {
    name: 'connect backups',
    level: 'fail',
    detail: `a failed connect left ${String(bad.length)} file(s) not put back.`,
    fix: bad.join('; '),
  };
}
