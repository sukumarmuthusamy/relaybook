// One file's history: its edits, the sessions that made them, and the commands those
// sessions ran that name the file.

import type { FileOp } from '../events.ts';
import { pathKey } from '../paths.ts';
import type { SqlValue } from '../store/driver.ts';
import type { Store } from '../store/store.ts';
import { eventFromRow } from '../store/store.ts';

export const MAX_FILE_ROWS = 200;

export interface FileEditRecord {
  at: number;
  tool: string;
  session: string;
  project: string | null;
  path: string;
  op: FileOp;
  reverted: boolean;
  /** The passage the edit is in, for relay_read. */
  ref: string | null;
}

export interface FileCommandRecord {
  at: number;
  tool: string;
  session: string;
  cmd: string;
  exit: number | null;
  isTest: boolean;
}

export interface FileHistory {
  query: string;
  paths: string[];
  edits: FileEditRecord[];
  sessions: {
    tool: string;
    session: string;
    project: string | null;
    edits: number;
    lastAt: number;
  }[];
  commands: FileCommandRecord[];
}

function num(v: SqlValue | undefined): number {
  return typeof v === 'number' ? v : typeof v === 'bigint' ? Number(v) : 0;
}
function str(v: SqlValue | undefined): string {
  return typeof v === 'string' ? v : '';
}

function baseName(p: string): string {
  const parts = p.split(/[\\/]/);
  return parts[parts.length - 1] ?? p;
}

export interface FileOptions {
  project?: string | null;
  allProjects?: boolean;
  platform?: NodeJS.Platform;
}

/**
 * Looks a file up by its path as stored (canonical and masked), or by a path ending
 * such as `src/calc.ts` or `calc.ts`, which matches every file with that ending.
 */
export function fileHistory(store: Store, file: string, options: FileOptions = {}): FileHistory {
  const db = store.db;
  const platform = options.platform ?? process.platform;
  const key = pathKey(file, platform);
  // Keys are case-folded where the file system ignores case (see pathKey).
  const folded = platform === 'win32' || platform === 'darwin' ? file.toLowerCase() : file;
  const tail = folded.replace(/^[\\/]+/, '');
  // An ending matches after a separator of either style. substr() compares exactly,
  // where LIKE would ignore ASCII case on every platform.
  const slash = `/${tail.replaceAll('\\', '/')}`;
  const back = `\\${tail.replaceAll('/', '\\')}`;
  const params: SqlValue[] = [key, slash.length, slash, back.length, back];
  let scope = '';
  if (options.allProjects !== true && options.project !== undefined) {
    if (options.project === null) scope = ' AND e.project IS NULL';
    else {
      scope = ' AND e.project = ?';
      params.push(options.project);
    }
  }
  const rows = db
    .prepare(
      'SELECT e.* FROM file_events f JOIN events e ON e.seq = f.seq ' +
        `WHERE (f.key = ? OR substr(f.key, -?) = ? OR substr(f.key, -?) = ?)${scope} ` +
        'ORDER BY e.at DESC, e.seq DESC LIMIT ?',
    )
    .all(...params, MAX_FILE_ROWS);

  const passageOf = db.prepare(
    'SELECT ref FROM passages WHERE tool = ? AND session = ? AND first_seq <= ? ORDER BY first_seq DESC LIMIT 1',
  );
  const edits: FileEditRecord[] = [];
  const paths = new Set<string>();
  const sessions = new Map<string, FileHistory['sessions'][number]>();
  for (const r of rows) {
    const e = eventFromRow(r);
    if (e?.kind !== 'file.edit') continue;
    const ref = passageOf.get(e.tool, e.session, num(r['seq']))?.['ref'];
    edits.push({
      at: e.at,
      tool: e.tool,
      session: e.session,
      project: e.project,
      path: e.path,
      op: e.op,
      reverted: e.reverted,
      ref: typeof ref === 'string' ? ref : null,
    });
    paths.add(e.path);
    const k = `${e.tool}\u0000${e.session}`;
    const s = sessions.get(k) ?? {
      tool: e.tool,
      session: e.session,
      project: e.project,
      edits: 0,
      lastAt: 0,
    };
    s.edits++;
    s.lastAt = Math.max(s.lastAt, e.at);
    sessions.set(k, s);
  }

  const commands: FileCommandRecord[] = [];
  const names = [...new Set([...paths].map(baseName))];
  const cmdRows = db.prepare(
    "SELECT * FROM events WHERE tool = ? AND session = ? AND kind = 'command' ORDER BY at DESC, seq DESC",
  );
  // The newest sessions first and each one's newest commands first, so a cap keeps the latest.
  const newest = [...sessions.values()].sort((a, b) => b.lastAt - a.lastAt);
  collect: for (const s of newest) {
    for (const r of cmdRows.all(s.tool, s.session)) {
      const e = eventFromRow(r);
      if (e?.kind !== 'command') continue;
      if (!names.some((n) => e.cmd.includes(n))) continue;
      commands.push({
        at: e.at,
        tool: e.tool,
        session: e.session,
        cmd: e.cmd,
        exit: e.exit,
        isTest: e.isTest,
      });
      if (commands.length >= MAX_FILE_ROWS) break collect;
    }
  }
  commands.sort((a, b) => b.at - a.at);
  return {
    query: file,
    paths: [...paths].sort(),
    edits,
    sessions: [...sessions.values()].sort((a, b) => b.lastAt - a.lastAt),
    commands,
  };
}

/** The sessions recorded for a project, newest first, with their counts. */
export function recentSessions(
  store: Store,
  limit = 20,
): { tool: string; session: string; project: string | null; lastAt: number; events: number }[] {
  return store.db
    .prepare('SELECT * FROM sessions ORDER BY last_at DESC, session LIMIT ?')
    .all(limit)
    .map((r) => ({
      tool: str(r['tool']),
      session: str(r['session']),
      project: typeof r['project'] === 'string' ? r['project'] : null,
      lastAt: num(r['last_at']),
      events: num(r['events']),
    }));
}
