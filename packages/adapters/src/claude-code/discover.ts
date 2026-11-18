// Finding Claude Code transcripts: <root>/projects/<folder>/<session>.jsonl, and each
// session's subagents in <session>/subagents/agent-<id>.jsonl. The folder name is a
// lossy encoding of the cwd, so it's never decoded; the cwd comes from the records.

import type { SourceFile } from '@relaybook/core';
import { errorCode } from '@relaybook/core';
import type { Dirent } from 'node:fs';
import { readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

/** Where Claude Code keeps its data: CLAUDE_CONFIG_DIR, or ~/.claude. */
export function claudeRoot(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  const dir = env['CLAUDE_CONFIG_DIR'];
  return dir !== undefined && dir !== '' ? dir : path.join(home, '.claude');
}

const SESSION = /^([A-Za-z0-9][A-Za-z0-9-]{0,127})\.jsonl$/;
const AGENT = /^agent-([A-Za-z0-9-]{1,64})\.jsonl$/;

/** Entries of a folder; a missing or unreadable folder has none. Links aren't followed. */
function entries(dir: string): Dirent[] {
  try {
    return readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
  } catch (err) {
    const code = errorCode(err);
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EACCES' || code === 'EPERM') return [];
    throw err;
  }
}

/** The session id of a subagent: its parent's id and the agent id. */
export function subagentSession(parent: string, agentId: string): string {
  return `${parent}.agent-${agentId}`;
}

export function discoverTranscripts(root: string): SourceFile[] {
  const out: SourceFile[] = [];
  const projects = path.join(root, 'projects');
  for (const p of entries(projects)) {
    if (!p.isDirectory()) continue;
    const dir = path.join(projects, p.name);
    for (const f of entries(dir)) {
      const m = SESSION.exec(f.name);
      if (!f.isFile() || m?.[1] === undefined) continue;
      const session = m[1];
      out.push({ path: path.join(dir, f.name), session, parent: null });
      const subagents = path.join(dir, session, 'subagents');
      for (const a of entries(subagents)) {
        const am = AGENT.exec(a.name);
        if (!a.isFile() || am?.[1] === undefined) continue;
        out.push({
          path: path.join(subagents, a.name),
          session: subagentSession(session, am[1]),
          parent: session,
        });
      }
    }
  }
  return out;
}

/**
 * The transcript of one top-level session, without listing every file: one look per
 * project folder. Null when no folder has it, or for a subagent's id.
 */
export function findTranscript(root: string, session: string): SourceFile | null {
  if (!SESSION.test(`${session}.jsonl`)) return null;
  const projects = path.join(root, 'projects');
  for (const p of entries(projects)) {
    if (!p.isDirectory()) continue;
    const file = path.join(projects, p.name, `${session}.jsonl`);
    try {
      if (statSync(file).isFile()) return { path: file, session, parent: null };
    } catch {
      // Not in this folder.
    }
  }
  return null;
}
