// Search over passages: several ranked lanes fused by reciprocal rank fusion.
//
// - all: every term, by bm25
// - any: any term, by bm25
// - phrase: the terms next to each other
// - files: terms in the paths of edited files
// - recent: the candidates of the lanes above, newest first
// - project: in an all-projects search, the candidates from the current project
//
// A result's score is the sum of 1 / (K + rank) over the lanes it's in.

import type { RelayEvent } from '../events.ts';
import type { Row, SqlValue } from '../store/driver.ts';
import { didLine } from '../store/passage.ts';
import type { Store } from '../store/store.ts';
import { eventFromRow, scopeToken } from '../store/store.ts';
import { allOf, anyOf, phrase, terms } from './query.ts';

export const RRF_K = 60;
/** Candidates each lane contributes. */
export const LANE_DEPTH = 100;
export const DEFAULT_LIMIT = 10;
export const MAX_LIMIT = 50;

export type LaneName = 'all' | 'any' | 'phrase' | 'files' | 'recent' | 'project';

export interface SearchOptions {
  /** The current project. Searches stay in it unless `allProjects` is set. */
  project?: string | null;
  allProjects?: boolean;
  tool?: string;
  /** Only passages active at or after this time (ms). */
  since?: number;
  /** Only passages that started at or before this time (ms): what was on record then. */
  asof?: number;
  limit?: number;
  /** The largest `since` window given a rowid bound; WINDOW_CAP by default. */
  windowCap?: number;
  /** The match size above which a lane ranks newest first; RANK_LIMIT by default. */
  rankLimit?: number;
  /** Marks around matched words in snippets. */
  marks?: readonly [string, string];
}

export interface SearchHit {
  ref: string;
  at: number;
  lastAt: number;
  tool: string;
  project: string | null;
  session: string;
  prompt: string;
  did: string;
  snippet: string;
  score: number;
  lanes: LaneName[];
}

export interface SearchResult {
  terms: string[];
  /**
   * True when a passage in scope has every query term, or, when some terms are rare,
   * every rare one while each other term is somewhere in scope.
   */
  direct: boolean;
  /** Query terms that no passage in scope has. */
  missing: string[];
  hits: SearchHit[];
}

function num(v: SqlValue | undefined): number {
  return typeof v === 'number' ? v : typeof v === 'bigint' ? Number(v) : 0;
}
function str(v: SqlValue | undefined): string {
  return typeof v === 'string' ? v : '';
}

interface Filter {
  /** The scope token of the one project searched, or null for every project. */
  scope: string | null;
  /** Conditions on the passages table, which need a join. */
  sql: string;
  params: SqlValue[];
  /** True when a `since` window is set: its passages are the newest, so a scan goes newest first. */
  newestFirst: boolean;
}

/**
 * A `since` window of at most this many passages gets a rowid bound (see sinceBound).
 * Bigger windows hold most of the index, so a bound would save little.
 */
export const WINDOW_CAP = 100_000;

/**
 * The lowest rowid of a passage active since `since`, so a text match can start there
 * instead of at the oldest passage: FTS5 returns matches by rowid and the join to
 * `passages` runs for each one it looks at, so a common word that is mostly in old
 * passages cost one join per old match. Every passage in the window has a rowid at or
 * above its lowest, whatever order they were added in, so the bound never drops a
 * result. Null when the window is big; the largest number when it is empty.
 */
function sinceBound(store: Store, since: number, cap: number): number | null {
  const db = store.db;
  const n = num(
    db
      .prepare(
        'SELECT count(*) AS n FROM (SELECT 1 FROM passages INDEXED BY passages_last WHERE last_at >= ? LIMIT ?)',
      )
      .get(since, cap + 1)?.['n'],
  );
  if (n > cap) return null;
  if (n === 0) return Number.MAX_SAFE_INTEGER;
  const low = db
    .prepare('SELECT min(rowid) AS m FROM passages INDEXED BY passages_last WHERE last_at >= ?')
    .get(since)?.['m'];
  return typeof low === 'number' ? low : null;
}

function filterOf(store: Store, o: SearchOptions): Filter {
  const parts: string[] = [];
  const params: SqlValue[] = [];
  const scope = o.allProjects !== true && o.project !== undefined ? scopeToken(o.project) : null;
  if (o.tool !== undefined) {
    parts.push('p.tool = ?');
    params.push(o.tool);
  }
  if (o.since !== undefined) {
    parts.push('p.last_at >= ?');
    params.push(o.since);
    const low = sinceBound(store, o.since, o.windowCap ?? WINDOW_CAP);
    if (low !== null) {
      parts.push('passages_fts.rowid >= ?');
      params.push(low);
    }
  }
  if (o.asof !== undefined) {
    parts.push('p.first_at <= ?');
    params.push(o.asof);
  }
  return {
    scope,
    sql: parts.map((p) => ` AND ${p}`).join(''),
    params,
    newestFirst: o.since !== undefined,
  };
}

/**
 * A lane whose match could cover more passages than this is ranked newest first
 * instead of by bm25. bm25 scores every passage that matches, so its cost grows with
 * the match; FTS5 returns matches in rowid order and stops at the limit, and rowids
 * follow time. A word in that many passages says little about which one is meant.
 */
export const RANK_LIMIT = 10_000;

/** The FTS5 query for text in the given columns, kept to the filter's project. */
function ftsQuery(columns: string, query: string, f: Filter): string {
  const text = `${columns} : (${query})`;
  return f.scope === null ? text : `${text} AND scope : "${f.scope}"`;
}

interface Candidate {
  rowid: number;
  lastAt: number;
  project: string | null;
}

const BM25 = 'bm25(passages_fts, 1.0, 2.0, 0.0)';
const PICK = 'SELECT p.rowid AS rowid, p.last_at AS last_at, p.project AS project';

function lane(store: Store, match: string, f: Filter, newest: boolean): Candidate[] {
  // Without conditions on the passages table, FTS5 ranks on its own and only the top
  // rows are joined. A join under the ranking would read a passage row per match.
  let sql: string;
  if (f.sql === '' && newest)
    sql =
      `${PICK} FROM (SELECT rowid AS r FROM passages_fts WHERE passages_fts MATCH ? ` +
      'ORDER BY rowid DESC LIMIT ?) CROSS JOIN passages p ON p.rowid = r ORDER BY r DESC';
  else if (f.sql === '')
    sql =
      `${PICK} FROM (SELECT rowid AS r, ${BM25} AS s FROM passages_fts WHERE passages_fts MATCH ? ` +
      'ORDER BY s, rowid LIMIT ?) CROSS JOIN passages p ON p.rowid = r ORDER BY s, r';
  else
    sql =
      `${PICK} FROM passages_fts CROSS JOIN passages p ON p.rowid = passages_fts.rowid ` +
      `WHERE passages_fts MATCH ?${f.sql} ORDER BY ` +
      `${newest ? 'passages_fts.rowid DESC' : `${BM25}, p.rowid`} LIMIT ?`;
  return store.db
    .prepare(sql)
    .all(match, ...f.params, LANE_DEPTH)
    .map((r) => ({
      rowid: num(r['rowid']),
      lastAt: num(r['last_at']),
      project: typeof r['project'] === 'string' ? r['project'] : null,
    }));
}

/** How many passages in scope match, counting no further than `cap`. */
function countUpTo(store: Store, match: string, f: Filter, cap: number): number {
  const sql =
    f.sql === ''
      ? 'SELECT 1 FROM passages_fts WHERE passages_fts MATCH ? LIMIT ?'
      : 'SELECT 1 FROM passages_fts CROSS JOIN passages p ON p.rowid = passages_fts.rowid ' +
        `WHERE passages_fts MATCH ?${f.sql}${f.newestFirst ? ' ORDER BY passages_fts.rowid DESC' : ''} LIMIT ?`;
  return num(
    store.db.prepare(`SELECT count(*) AS n FROM (${sql})`).get(match, ...f.params, cap)?.['n'],
  );
}

function exists(store: Store, match: string, f: Filter): boolean {
  return countUpTo(store, match, f, 1) > 0;
}

/** How many passages have the term anywhere, from the FTS vocabulary. */
function docFrequency(store: Store, term: string): number {
  return num(store.db.prepare('SELECT doc FROM passages_vocab WHERE term = ?').get(term)?.['doc']);
}

/** A term in under this share of passages is rare: rare terms decide a direct match. */
export const RARE_SHARE = 0.05;
/** A term in more than this share of passages is too common to search the OR lanes by. */
export const COMMON_SHARE = 0.2;

interface TermStats {
  /**
   * Passages in the index, or more: rowids only grow, so deletes leave gaps until a
   * rebuild. Too high a count makes more terms rare and fewer common, so a direct
   * match needs more and the OR lanes drop less. It never makes a match direct.
   */
  total: number;
  df: ReadonlyMap<string, number>;
}

function termStats(store: Store, ts: readonly string[]): TermStats {
  const total = num(store.db.prepare('SELECT max(rowid) AS n FROM passages').get()?.['n']);
  return { total, df: new Map(ts.map((t) => [t, docFrequency(store, t)])) };
}

/** The query's rare terms. */
function rareTerms(ts: readonly string[], s: TermStats): string[] {
  return ts.filter((t) => (s.df.get(t) ?? 0) < s.total * RARE_SHARE);
}

/**
 * The terms the OR lanes search by. Those lanes rank every passage that has any of
 * their terms, so one term found nearly everywhere, such as "ts" from every .ts path,
 * makes them rank most of the index while adding little. Such terms are left out
 * when the query has others that some passage in scope has. A common term can be the
 * only one the scope has, so `present` is the terms found in scope, not in the whole
 * index. The all and phrase lanes keep every term.
 */
function selectiveTerms(ts: readonly string[], present: readonly string[], s: TermStats): string[] {
  const kept = present.filter((t) => (s.df.get(t) ?? 0) <= s.total * COMMON_SHARE);
  if (kept.length > 0) return kept;
  return [...(present.length > 0 ? present : ts)];
}

export function search(store: Store, text: string, options: SearchOptions = {}): SearchResult {
  const ts = terms(text);
  const limit = Math.min(Math.max(1, options.limit ?? DEFAULT_LIMIT), MAX_LIMIT);
  if (ts.length === 0) return { terms: ts, direct: false, missing: [], hits: [] };
  const f = filterOf(store, options);
  const stats = termStats(store, ts);
  const df = (t: string): number => stats.df.get(t) ?? 0;
  const inText = (q: string): string => ftsQuery('{body files}', q, f);
  // The terms some passage in scope has. A term in no passage at all needs no query.
  const found = ts.filter((t) => df(t) > 0 && exists(store, inText(allOf([t])), f));
  const some = selectiveTerms(ts, found, stats);

  // Upper bounds on each lane's match, from the vocabulary: an AND or a phrase matches
  // at most its rarest term, an OR at most the sum, and either at most the project.
  // Only a lane whose bound is over the limit has its match counted, up to the limit,
  // since common words can still match together, or in scope, in few passages.
  const inScope = f.scope === null ? Infinity : docFrequency(store, f.scope);
  const andSize = Math.min(inScope, ...ts.map(df));
  const orSize = Math.min(
    inScope,
    some.reduce((n, t) => n + df(t), 0),
  );
  const rankLimit = options.rankLimit ?? RANK_LIMIT;
  const tooMany = (match: string, bound: number): boolean =>
    bound > rankLimit && countUpTo(store, match, f, rankLimit + 1) > rankLimit;

  const lanes = new Map<LaneName, Candidate[]>();
  const every = inText(allOf(ts));
  const manyHaveAll = tooMany(every, andSize);
  lanes.set('all', lane(store, every, f, manyHaveAll));
  if (ts.length > 1) {
    const any = inText(anyOf(some));
    if (some.length > 1 || some.length < ts.length)
      lanes.set('any', lane(store, any, f, tooMany(any, orSize)));
    // A phrase matches no more passages than all its terms do.
    const near = inText(phrase(ts));
    lanes.set('phrase', lane(store, near, f, manyHaveAll && tooMany(near, andSize)));
  }
  const inPaths = ftsQuery('files', anyOf(some), f);
  lanes.set('files', lane(store, inPaths, f, tooMany(inPaths, orSize)));

  const pool = new Map<number, Candidate>();
  for (const list of lanes.values()) for (const c of list) pool.set(c.rowid, c);
  const byText = [...pool.values()];
  lanes.set(
    'recent',
    [...byText].sort((a, b) => b.lastAt - a.lastAt || a.rowid - b.rowid).slice(0, LANE_DEPTH),
  );
  if (options.allProjects === true && options.project !== undefined) {
    const here = (lanes.get('any') ?? lanes.get('all') ?? []).filter(
      (c) => c.project === options.project,
    );
    lanes.set('project', here);
  }

  const scores = new Map<number, { score: number; lanes: LaneName[] }>();
  for (const [name, list] of lanes) {
    list.forEach((c, i) => {
      const s = scores.get(c.rowid) ?? { score: 0, lanes: [] };
      s.score += 1 / (RRF_K + i + 1);
      s.lanes.push(name);
      scores.set(c.rowid, s);
    });
  }
  // The recent lane only reorders what the text lanes found; alone it isn't a match.
  const ranked = [...scores.entries()]
    .filter(([, s]) => s.lanes.some((l) => l !== 'recent' && l !== 'project'))
    .sort(
      ([ra, a], [rb, b]) =>
        b.score - a.score || (pool.get(rb)?.lastAt ?? 0) - (pool.get(ra)?.lastAt ?? 0) || ra - rb,
    )
    .slice(0, limit);

  // Every term must be somewhere in scope. Then either one passage has them all (the
  // all lane found it), or one has every rare term, the words that say what is meant.
  const missing = ts.filter((t) => !found.includes(t));
  const rare = rareTerms(ts, stats);
  const direct =
    missing.length === 0 &&
    ((lanes.get('all') ?? []).length > 0 ||
      (rare.length > 0 && rare.length < ts.length && exists(store, inText(allOf(rare)), f)));

  const ids = ranked.map(([rowid]) => rowid);
  const snippets = new Map<number, string>();
  const rows = new Map<number, Row>();
  if (ids.length > 0) {
    const marks = options.marks ?? ['«', '»'];
    const placeholders = ids.map(() => '?').join(', ');
    for (const r of store.db
      .prepare(
        `SELECT rowid, snippet(passages_fts, 0, ?, ?, '…', 16) AS s FROM passages_fts ` +
          `WHERE passages_fts MATCH ? AND rowid IN (${placeholders})`,
      )
      .all(marks[0], marks[1], `{body files} : (${anyOf(ts)})`, ...ids))
      snippets.set(num(r['rowid']), str(r['s']));
    for (const r of store.db
      .prepare(`SELECT * FROM passages WHERE rowid IN (${placeholders})`)
      .all(...ids))
      rows.set(num(r['rowid']), r);
  }

  const hits: SearchHit[] = [];
  for (const [rowid, s] of ranked) {
    const r = rows.get(rowid);
    if (r === undefined) continue;
    const files = str(r['files']);
    hits.push({
      ref: str(r['ref']),
      at: num(r['first_at']),
      lastAt: num(r['last_at']),
      tool: str(r['tool']),
      project: typeof r['project'] === 'string' ? r['project'] : null,
      session: str(r['session']),
      prompt: str(r['prompt']),
      did: didLine({
        files: files === '' ? [] : files.split('\n'),
        tools: num(r['tools']),
        commands: num(r['commands']),
        tests: num(r['tests']),
        failed: num(r['failed']),
      }),
      snippet: snippets.get(rowid) ?? '',
      score: s.score,
      lanes: s.lanes,
    });
  }
  return { terms: ts, direct, missing, hits };
}

export interface PassageRecord {
  ref: string;
  tool: string;
  session: string;
  project: string | null;
  at: number;
  lastAt: number;
  prompt: string;
  did: string;
  events: RelayEvent[];
}

const REF = /^[0-9a-f]{32}$/;

/** One passage in full: every event in it, still masked. */
export function readPassage(store: Store, ref: string): PassageRecord | null {
  if (!REF.test(ref)) return null;
  const db = store.db;
  const p = db.prepare('SELECT * FROM passages WHERE ref = ?').get(ref);
  if (p === undefined) return null;
  const tool = str(p['tool']);
  const session = str(p['session']);
  const firstSeq = num(p['first_seq']);
  const next = db
    .prepare(
      'SELECT first_seq FROM passages WHERE tool = ? AND session = ? AND first_seq > ? ORDER BY first_seq LIMIT 1',
    )
    .get(tool, session, firstSeq)?.['first_seq'];
  const end = next === undefined ? Number.MAX_SAFE_INTEGER : num(next);
  const events: RelayEvent[] = [];
  for (const r of db
    .prepare(
      'SELECT * FROM events WHERE tool = ? AND session = ? AND seq >= ? AND seq < ? ORDER BY seq',
    )
    .all(tool, session, firstSeq, end)) {
    const e = eventFromRow(r);
    if (e !== null) events.push(e);
  }
  const files = str(p['files']);
  return {
    ref,
    tool,
    session,
    project: typeof p['project'] === 'string' ? p['project'] : null,
    at: num(p['first_at']),
    lastAt: num(p['last_at']),
    prompt: str(p['prompt']),
    did: didLine({
      files: files === '' ? [] : files.split('\n'),
      tools: num(p['tools']),
      commands: num(p['commands']),
      tests: num(p['tests']),
      failed: num(p['failed']),
    }),
    events,
  };
}
