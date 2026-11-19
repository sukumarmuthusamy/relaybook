// Building a handoff: choose the session to hand off from, then gather its packet.
//
// The choice is deterministic and never a silent guess. Candidates are the top-level
// sessions of this project from the enabled tools, minus the session that's asking.
// They're ordered by last activity, then tool, then session id. When the newest two are
// close together, or more than one may still be running, there's no packet: the caller
// gets the candidate list and picks one with an explicit session id.

import { statSync } from 'node:fs';
import type { Adapter } from '../adapter.ts';
import type { CursorMap } from '../cursors.ts';
import { loadCursors } from '../cursors.ts';
import type { MaskedEvent, RelayEvent, StopReason, Tool } from '../events.ts';
import { isTool, STOP_REASONS } from '../events.ts';
import type { Home } from '../home.ts';
import type { Masker } from '../mask/masker.ts';
import { Tombstones } from '../offrecord.ts';
import { canonicalPath, pathKey } from '../paths.ts';
import { ProjectResolver } from '../project.ts';
import type { Row, SqlValue } from '../store/driver.ts';
import { eventFromRow, Store } from '../store/store.ts';
import type { AsyncGit } from './git.ts';
import { gitState, runGitHardened } from './git.ts';
import type { GitPrefetch } from './prefetch.ts';
import type { LiveRead } from './live.ts';
import { LIVE_READ_CAP, liveRead } from './live.ts';
import type {
  FileTouched,
  HandoffCandidate,
  HandoffPacket,
  HandoffResult,
  HandoffState,
  LastTest,
  StopInfo,
} from './packet.ts';

/** Two candidates this close together are too close to choose between. */
export const AMBIGUITY_WINDOW_MS = 15 * 60_000;
/** Activity this recent, with no stop record after it, means a session may still be running. */
export const ACTIVE_WINDOW_MS = 5 * 60_000;
/** Candidates whose unread lines are looked at, newest first by the index. */
export const LIVE_CANDIDATES = 5;
/** Candidates listed at most. Only the newest can be chosen, so the rest aren't looked at. */
export const MAX_CANDIDATES = 20;
/** The shortest session id prefix taken for an explicit choice. */
export const MIN_PREFIX = 8;
/** Characters kept of an ask in a packet; the renderer may keep fewer. */
export const MAX_ASK = 400;
/** Commits are looked for from this long before a session's first record to after its last. */
const COMMIT_SLACK_MS = 60_000;

export class HandoffError extends Error {
  readonly code: 'session-short' | 'session-unknown' | 'session-ambiguous';
  readonly fix: string;
  readonly matches: HandoffCandidate[];
  constructor(
    code: HandoffError['code'],
    message: string,
    fix: string,
    matches: HandoffCandidate[] = [],
  ) {
    super(message);
    this.name = 'HandoffError';
    this.code = code;
    this.fix = fix;
    this.matches = matches;
  }
}

export interface HandoffOptions {
  home: Home;
  /** The enabled adapters: only their tools are candidates. */
  adapters: readonly Adapter[];
  masker: Masker;
  /** The folder the handoff is for. Its project picks the candidates. */
  cwd: string;
  /** An explicit choice: a full session id, or a unique prefix of at least 8 characters. */
  session?: string;
  /** The session that's asking, left out of the candidates. */
  exclude?: { tool: Tool; session: string };
  /** Only candidates from this tool. */
  tool?: Tool;
  now?: () => number;
  git?: AsyncGit;
  /**
   * Git work for `cwd` that was started earlier. It's used for the asking folder when `git`
   * isn't replaced, and ignored for any other folder.
   */
  prefetch?: GitPrefetch;
  projects?: ProjectResolver;
  liveReadCap?: number;
  ambiguityWindowMs?: number;
  /**
   * Leave sessions that may still be active out of the automatic choice. For a caller
   * that can't say which session is asking, such as an MCP tool: the asking session is
   * active and the newest, so choosing by recency would hand it its own packet. They're
   * still listed, and an explicit `session` can take one.
   */
  skipActive?: boolean;
}

function num(v: SqlValue | undefined): number {
  return typeof v === 'number' ? v : typeof v === 'bigint' ? Number(v) : 0;
}
function nnum(v: SqlValue | undefined): number | null {
  return v === null || v === undefined ? null : num(v);
}
function nstr(v: SqlValue | undefined): string | null {
  return typeof v === 'string' ? v : null;
}

/** One line, at most `max` characters, cut at a word where it can be. */
export function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (flat.length <= max) return flat;
  const cut = flat.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return `${space > max * 0.6 ? cut.slice(0, space) : cut}…`;
}

interface SessionRow {
  tool: Tool;
  session: string;
  project: string | null;
  cwd: string | null;
  branch: string | null;
  firstAt: number;
  lastAt: number;
  stopReason: string | null;
  stopAt: number | null;
  stopSource: string | null;
  stopSeq: number | null;
  lastPromptSeq: number | null;
}

function sessionRow(r: Row): SessionRow | null {
  const tool = r['tool'];
  if (!isTool(tool)) return null;
  return {
    tool,
    session: nstr(r['session']) ?? '',
    project: nstr(r['project']),
    cwd: nstr(r['cwd']),
    branch: nstr(r['branch']),
    firstAt: num(r['first_at']),
    lastAt: num(r['last_at']),
    stopReason: nstr(r['stop_reason']),
    stopAt: nnum(r['stop_at']),
    stopSource: nstr(r['stop_source']),
    stopSeq: nnum(r['stop_seq']),
    lastPromptSeq: nnum(r['last_prompt_seq']),
  };
}

/** A candidate with what's needed to order it and, if chosen, to build its packet. */
interface Candidate {
  row: SessionRow;
  adapter: Adapter;
  live: LiveRead | null;
  lastAt: number;
  stop: StopInfo | null;
  state: HandoffState;
  firstAsk: string | null;
}

const isStopReason = (v: string | null): v is StopReason =>
  v !== null && (STOP_REASONS as readonly string[]).includes(v);

class Builder {
  private readonly o: HandoffOptions;
  private readonly store: Store;
  private readonly now: number;
  private readonly projects: ProjectResolver;
  private readonly cursors: CursorMap;
  private readonly tombstones: Tombstones;
  private readonly adapters: Map<Tool, Adapter>;

  constructor(o: HandoffOptions, store: Store) {
    this.o = o;
    this.store = store;
    this.now = (o.now ?? Date.now)();
    this.projects = o.projects ?? new ProjectResolver();
    this.cursors = loadCursors(o.home.cursors);
    this.tombstones = new Tombstones(o.home.tombstones);
    this.adapters = new Map(
      o.adapters.filter((a) => o.tool === undefined || a.tool === o.tool).map((a) => [a.tool, a]),
    );
  }

  /** The current folder's project, as the index stores it. */
  currentProject(): string {
    return this.o.masker.mask(this.projects.resolve(this.o.cwd).id);
  }

  private allowed(r: SessionRow): boolean {
    if (!this.adapters.has(r.tool)) return false;
    if (this.tombstones.has(r.tool, r.session)) return false;
    const ex = this.o.exclude;
    return ex?.tool !== r.tool || ex.session !== r.session;
  }

  /**
   * Top-level sessions of a project, newest first by the index, at most `limit` of the
   * ones that are allowed. The index is read a page at a time, so a project with a
   * thousand sessions costs about what one with a page does.
   */
  projectSessions(project: string, limit = Number.POSITIVE_INFINITY): SessionRow[] {
    const PAGE = 50;
    const query = this.store.db.prepare(
      'SELECT * FROM sessions WHERE project = ? AND parent IS NULL ORDER BY last_at DESC, tool, session LIMIT ? OFFSET ?',
    );
    const out: SessionRow[] = [];
    for (let offset = 0; out.length < limit; offset += PAGE) {
      const rows = query.all(project, PAGE, offset);
      for (const row of rows) {
        const r = sessionRow(row);
        if (r !== null && this.allowed(r)) out.push(r);
        if (out.length >= limit) break;
      }
      if (rows.length < PAGE) break;
    }
    return out;
  }

  /** Top-level sessions in any project whose id starts with `prefix`. */
  sessionsByPrefix(prefix: string): SessionRow[] {
    return this.store.db
      .prepare(
        'SELECT * FROM sessions WHERE substr(session, 1, ?) = ? AND parent IS NULL ORDER BY last_at DESC, tool, session',
      )
      .all(prefix.length, prefix)
      .map(sessionRow)
      .filter((r): r is SessionRow => r !== null && this.allowed(r));
  }

  private event(seq: number | null): RelayEvent | null {
    if (seq === null) return null;
    const row = this.store.db.prepare('SELECT * FROM events WHERE seq = ?').get(seq);
    return row === undefined ? null : eventFromRow(row);
  }

  /**
   * Marks a SessionEnd `other` that came right after a normal end of a turn. Only that case:
   * the newest stop is SessionEnd `other`, and the stop before it in the session, made after
   * the newest prompt, is a Stop hook `done`. Anything else stays as it is.
   */
  private withNormalTurn(
    stop: StopInfo | null,
    r: SessionRow,
    live: readonly MaskedEvent[],
  ): StopInfo | null {
    if (stop?.reason !== 'unknown' || stop.detail !== 'other' || stop.source !== 'hook:SessionEnd')
      return stop;
    const stops: { at: number; reason: StopReason; source: string | null }[] = [];
    const rows = this.store.db
      .prepare(
        "SELECT * FROM events WHERE tool = ? AND session = ? AND kind = 'stop' ORDER BY at DESC, seq DESC LIMIT 4",
      )
      .all(r.tool, r.session);
    for (const row of rows.reverse()) {
      const e = eventFromRow(row);
      if (e?.kind === 'stop') stops.push({ at: e.at, reason: e.reason, source: e.source });
    }
    const promptRow = this.store.db
      .prepare(
        "SELECT MAX(at) AS at FROM events WHERE tool = ? AND session = ? AND kind = 'prompt'",
      )
      .get(r.tool, r.session);
    let promptAt = nnum(promptRow?.['at']);
    for (const e of live) {
      if (e.kind === 'stop') stops.push({ at: e.at, reason: e.reason, source: e.source });
      else if (e.kind === 'prompt') promptAt = Math.max(promptAt ?? e.at, e.at);
    }
    stops.sort((a, b) => a.at - b.at); // stable: records that share a time keep their order
    const newest = stops.at(-1);
    const before = stops.at(-2);
    if (newest?.at !== stop.at || newest.source !== stop.source || before === undefined)
      return stop;
    if (before.reason !== 'done' || before.source !== 'hook:Stop') return stop;
    if (promptAt !== null && before.at <= promptAt) return stop;
    return { ...stop, afterNormalTurn: true };
  }

  private firstPrompt(r: SessionRow): string | null {
    const row = this.store.db
      .prepare(
        "SELECT * FROM events WHERE tool = ? AND session = ? AND kind = 'prompt' ORDER BY seq LIMIT 1",
      )
      .get(r.tool, r.session);
    const e = row === undefined ? null : eventFromRow(row);
    return e?.kind === 'prompt' ? e.text : null;
  }

  /** Builds a candidate: the index's view, with the live read on top when asked. */
  candidate(r: SessionRow, withLive: boolean): Candidate | null {
    const adapter = this.adapters.get(r.tool);
    if (adapter === undefined) return null;
    let live: LiveRead | null = null;
    if (withLive) {
      live = liveRead({
        adapter,
        session: r.session,
        cursors: this.cursors,
        store: this.store,
        masker: this.o.masker,
        project: (cwd) => this.projects.resolve(cwd).id,
        known: r.project,
        now: this.now,
        cap: this.o.liveReadCap ?? LIVE_READ_CAP,
      });
      if (live?.offRecord === true) return null;
    }
    let lastAt = r.lastAt;
    let stop: StopInfo | null = null;
    if (r.stopAt !== null && isStopReason(r.stopReason)) {
      const e = this.event(r.stopSeq);
      stop = {
        reason: r.stopReason,
        detail: e?.kind === 'stop' ? e.detail : null,
        resetsAt: e?.kind === 'stop' ? e.resetsAt : null,
        source: r.stopSource,
        at: r.stopAt,
      };
    }
    let firstAsk = this.firstPrompt(r);
    for (const e of live?.events ?? []) {
      lastAt = Math.max(lastAt, e.at);
      if (e.kind === 'stop' && (stop === null || e.at >= stop.at))
        stop = {
          reason: e.reason,
          detail: e.detail,
          resetsAt: e.resetsAt,
          source: e.source,
          at: e.at,
        };
      if (e.kind === 'prompt') firstAsk ??= e.text;
    }
    const state: HandoffState =
      stop !== null && stop.at >= lastAt
        ? 'stopped'
        : this.now - lastAt <= ACTIVE_WINDOW_MS
          ? 'may-be-active'
          : 'idle';
    return { row: r, adapter, live, lastAt, stop, state, firstAsk };
  }

  async packet(
    c: Candidate,
    by: 'explicit' | 'newest',
    nextAt: number | null,
    skippedActive: number,
  ): Promise<HandoffPacket> {
    const { row: r, live } = c;
    const liveEvents: readonly MaskedEvent[] = live?.events ?? [];
    let latestAsk: string | null = null;
    const latest = this.event(r.lastPromptSeq);
    if (latest?.kind === 'prompt') latestAsk = latest.text;
    for (const e of liveEvents) if (e.kind === 'prompt') latestAsk = e.text;

    const files = new Map<string, FileTouched>();
    const addEdit = (path: string, op: FileTouched['lastOp'], at: number): void => {
      const f = files.get(path);
      if (f === undefined) files.set(path, { path, edits: 1, lastOp: op, lastAt: at });
      else {
        f.edits++;
        if (at >= f.lastAt) {
          f.lastAt = at;
          f.lastOp = op;
        }
      }
    };
    let lastTest: LastTest | null = null;
    const db = this.store.db;
    for (const row of db
      .prepare(
        "SELECT * FROM events WHERE tool = ? AND session = ? AND kind IN ('file.edit', 'command') ORDER BY seq",
      )
      .all(r.tool, r.session)) {
      const e = eventFromRow(row);
      if (e?.kind === 'file.edit') addEdit(e.path, e.op, e.at);
      else if (e?.kind === 'command' && e.isTest) lastTest = { cmd: e.cmd, exit: e.exit, at: e.at };
    }
    let cwd = r.cwd;
    let branch = r.branch;
    for (const e of liveEvents) {
      if (e.kind === 'file.edit') addEdit(e.path, e.op, e.at);
      else if (e.kind === 'command' && e.isTest) lastTest = { cmd: e.cmd, exit: e.exit, at: e.at };
      else if (e.kind === 'session.start') {
        cwd ??= e.cwd;
        branch ??= e.branch;
      }
    }
    const firstAt = Math.min(r.firstAt, ...liveEvents.map((e) => e.at));
    const git = await this.git(cwd, r.project, firstAt, c.lastAt);
    const mask = (s: string): string => this.o.masker.mask(s);
    return {
      v: 1,
      from: { tool: r.tool, session: r.session, project: r.project, cwd, branch },
      firstAt,
      lastAt: c.lastAt,
      state: c.state,
      chosen: { by, nextAt, skippedActive },
      stop: this.withNormalTurn(c.stop, r, liveEvents),
      firstAsk: c.firstAsk === null ? null : oneLine(c.firstAsk, MAX_ASK),
      latestAsk: latestAsk === null ? null : oneLine(latestAsk, MAX_ASK),
      files: [...files.values()].sort((a, b) => b.lastAt - a.lastAt || (a.path < b.path ? -1 : 1)),
      commits:
        git.commits?.map((x) => ({ sha: x.sha, subject: mask(x.subject), at: x.at })) ?? null,
      lastTest,
      uncommitted: git.uncommitted?.map((u) => ({ path: mask(u.path), status: u.status })) ?? null,
      coverage: { liveRead: live !== null, partial: live?.partial ?? false },
    };
  }

  /**
   * Git state for the session's folder, when it still exists and is in the session's
   * project. The folder is the session's, as recorded; if masking changed it, it can't be
   * used, and git is "not available".
   */
  private async git(
    cwd: string | null,
    project: string | null,
    from: number,
    to: number,
  ): Promise<{ uncommitted: HandoffPacket['uncommitted']; commits: HandoffPacket['commits'] }> {
    const none = { uncommitted: null, commits: null };
    if (cwd === null || project === null) return none;
    try {
      if (!statSync(cwd).isDirectory()) return none;
    } catch {
      return none;
    }
    const here = pathKey(canonicalPath(this.o.cwd)) === pathKey(canonicalPath(cwd));
    const id = here ? this.currentProject() : this.o.masker.mask(this.projects.resolve(cwd).id);
    if (id !== project) return none;
    const ahead =
      here && this.o.git === undefined && this.o.prefetch?.cwd === this.o.cwd
        ? this.o.prefetch
        : undefined;
    return gitState(
      this.o.git ?? runGitHardened,
      cwd,
      from - COMMIT_SLACK_MS,
      to + COMMIT_SLACK_MS,
      ahead,
    );
  }
}

const order = (a: Candidate, b: Candidate): number =>
  b.lastAt - a.lastAt ||
  (a.row.tool < b.row.tool ? -1 : a.row.tool > b.row.tool ? 1 : 0) ||
  (a.row.session < b.row.session ? -1 : a.row.session > b.row.session ? 1 : 0);

const listed = (c: Candidate): HandoffCandidate => ({
  tool: c.row.tool,
  session: c.row.session,
  lastAt: c.lastAt,
  state: c.state,
  firstAsk: c.firstAsk === null ? null : oneLine(c.firstAsk, 120),
});

/**
 * Chooses the session to hand off from and builds its packet. Reads the index
 * read-only, the unread lines of the newest candidates, and git; writes nothing.
 * Throws a HandoffError for an explicit session id that matches no session or several,
 * and a StoreError when there's no index.
 */
function gather(b: Builder): Candidate[] {
  const rows = b.projectSessions(b.currentProject(), MAX_CANDIDATES);
  const candidates: Candidate[] = [];
  rows.forEach((r, i) => {
    const c = b.candidate(r, i < LIVE_CANDIDATES);
    if (c !== null) candidates.push(c);
  });
  return candidates.sort(order);
}

/** The candidates in this project, in the order a handoff would choose between them. */
export function listHandoffCandidates(o: HandoffOptions): HandoffCandidate[] {
  const store = Store.open(o.home.index, { readOnly: true });
  try {
    return gather(new Builder(o, store)).map(listed);
  } finally {
    store.close();
  }
}

export async function buildHandoff(opts: HandoffOptions): Promise<HandoffResult> {
  // The folder's project is found with its git calls started together, not one after the other.
  const projects = opts.projects ?? new ProjectResolver();
  if (opts.prefetch !== undefined) projects.seed(opts.cwd, await opts.prefetch.project);
  else await projects.prime(opts.cwd);
  const o: HandoffOptions = { ...opts, projects };
  const store = Store.open(o.home.index, { readOnly: true });
  try {
    const b = new Builder(o, store);
    if (o.session !== undefined) return await explicit(b, o.session);
    const candidates = gather(b);
    const pool =
      o.skipActive === true ? candidates.filter((c) => c.state !== 'may-be-active') : candidates;
    const skipped = candidates.length - pool.length;
    const [first, second] = pool;
    if (first === undefined)
      return skipped > 0
        ? { status: 'ambiguous', candidates: candidates.map(listed) }
        : { status: 'none', candidates: [] };
    const window = o.ambiguityWindowMs ?? AMBIGUITY_WINDOW_MS;
    const active = pool.filter((c) => c.state === 'may-be-active').length;
    if ((second !== undefined && first.lastAt - second.lastAt <= window) || active > 1)
      return { status: 'ambiguous', candidates: candidates.map(listed) };
    return {
      status: 'chosen',
      packet: await b.packet(first, 'newest', second?.lastAt ?? null, skipped),
      candidates: candidates.map(listed),
    };
  } finally {
    store.close();
  }
}

async function explicit(b: Builder, id: string): Promise<HandoffResult> {
  const rows = b.sessionsByPrefix(id);
  const exact = rows.filter((r) => r.session === id);
  const matches = exact.length > 0 ? exact : rows;
  const fix = 'Run `relaybook handoff --list` to see the sessions in this project.';
  if (exact.length === 0 && id.length < MIN_PREFIX)
    throw new HandoffError(
      'session-short',
      `A session id prefix needs at least ${String(MIN_PREFIX)} characters.`,
      fix,
    );
  const built = matches
    .map((r) => b.candidate(r, true))
    .filter((c): c is Candidate => c !== null)
    .sort(order);
  const [only, other] = built;
  if (only === undefined)
    throw new HandoffError('session-unknown', `No session ${id} is on record.`, fix);
  if (other !== undefined)
    throw new HandoffError(
      'session-ambiguous',
      `${String(built.length)} sessions start with ${id}.`,
      'Give more of the id.',
      built.map(listed),
    );
  return {
    status: 'chosen',
    packet: await b.packet(only, 'explicit', null, 0),
    candidates: [listed(only)],
  };
}
