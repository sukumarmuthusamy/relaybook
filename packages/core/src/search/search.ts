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
import { eventFromRow } from '../store/store.ts';
import { allOf, anyOf, inFiles, phrase, terms } from './query.ts';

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
  /** False when no passage in scope has all of the query's rare terms. */
  direct: boolean;
  /** Rare terms that no passage in scope has. */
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
  sql: string;
  params: SqlValue[];
}

function filterOf(o: SearchOptions): Filter {
  const parts: string[] = [];
  const params: SqlValue[] = [];
  if (o.allProjects !== true && o.project !== undefined) {
    if (o.project === null) parts.push('p.project IS NULL');
    else {
      parts.push('p.project = ?');
      params.push(o.project);
    }
  }
  if (o.tool !== undefined) {
    parts.push('p.tool = ?');
    params.push(o.tool);
  }
  if (o.since !== undefined) {
    parts.push('p.last_at >= ?');
    params.push(o.since);
  }
  if (o.asof !== undefined) {
    parts.push('p.first_at <= ?');
    params.push(o.asof);
  }
  return { sql: parts.map((p) => ` AND ${p}`).join(''), params };
}

interface Candidate {
  rowid: number;
  lastAt: number;
  project: string | null;
}

function lane(store: Store, match: string, f: Filter, depth = LANE_DEPTH): Candidate[] {
  const rows = store.db
    .prepare(
      'SELECT p.rowid AS rowid, p.last_at AS last_at, p.project AS project FROM passages_fts ' +
        'JOIN passages p ON p.rowid = passages_fts.rowid ' +
        `WHERE passages_fts MATCH ?${f.sql} ORDER BY bm25(passages_fts, 1.0, 2.0), p.rowid LIMIT ?`,
    )
    .all(match, ...f.params, depth);
  return rows.map((r) => ({
    rowid: num(r['rowid']),
    lastAt: num(r['last_at']),
    project: typeof r['project'] === 'string' ? r['project'] : null,
  }));
}

function exists(store: Store, match: string, f: Filter): boolean {
  return (
    store.db
      .prepare(
        'SELECT 1 AS x FROM passages_fts JOIN passages p ON p.rowid = passages_fts.rowid ' +
          `WHERE passages_fts MATCH ?${f.sql} LIMIT 1`,
      )
      .get(match, ...f.params) !== undefined
  );
}

/** How many passages have the term anywhere, from the FTS vocabulary. */
function docFrequency(store: Store, term: string): number {
  return num(store.db.prepare('SELECT doc FROM passages_vocab WHERE term = ?').get(term)?.['doc']);
}

/**
 * The query's rare terms: those in under 5% of passages, or else the single rarest.
 * They decide whether there's a direct match.
 */
function rareTerms(store: Store, ts: readonly string[]): string[] {
  const total = num(store.db.prepare('SELECT count(*) AS n FROM passages').get()?.['n']);
  const df = ts.map((t) => ({ t, n: docFrequency(store, t) }));
  const rare = df.filter((d) => d.n < total * 0.05).map((d) => d.t);
  if (rare.length > 0) return rare;
  const rarest = [...df].sort((a, b) => a.n - b.n)[0];
  return rarest === undefined ? [] : [rarest.t];
}

export function search(store: Store, text: string, options: SearchOptions = {}): SearchResult {
  const ts = terms(text);
  const limit = Math.min(Math.max(1, options.limit ?? DEFAULT_LIMIT), MAX_LIMIT);
  if (ts.length === 0) return { terms: ts, direct: false, missing: [], hits: [] };
  const f = filterOf(options);

  const lanes = new Map<LaneName, Candidate[]>();
  lanes.set('all', lane(store, allOf(ts), f));
  if (ts.length > 1) {
    lanes.set('any', lane(store, anyOf(ts), f));
    lanes.set('phrase', lane(store, phrase(ts), f));
  }
  lanes.set('files', lane(store, inFiles(ts), f));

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

  const rare = rareTerms(store, ts);
  const missing = rare.filter((t) => !exists(store, allOf([t]), f));
  const direct = missing.length === 0 && exists(store, allOf(rare), f);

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
      .all(marks[0], marks[1], anyOf(ts), ...ids))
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
