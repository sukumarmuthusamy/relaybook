// Shared by the adapters' sync tests.

import type { Home } from '@relaybook/core';
import { search, Store } from '@relaybook/core';
import { readdirSync, statSync } from 'node:fs';
import path from 'node:path';

// Built from parts, so the repository holds no key shape.
export const FAKE_KEY = ['sk', 'proj', `T3Bl${'bkFJaB1cD2eF3gH4iJ5kL6mN7oP8qR9s'.repeat(2)}`].join(
  '-',
);

export function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = path.join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

/** Index content without row numbers, and the results of a fixed query set. */
export function snapshot(home: Home, queries: readonly string[]): unknown {
  const store = Store.open(home.index, { readOnly: true });
  try {
    const db = store.db;
    return {
      // Seqs depend on the order things were read in, so they're compared as event ids.
      sessions: db
        .prepare(
          'SELECT tool, session, project, cwd, model, branch, parent, first_at, last_at, events, ' +
            'stop_reason, stop_at, stop_source, ' +
            '(SELECT id FROM events WHERE seq = s.stop_seq) AS stop_id, ' +
            '(SELECT id FROM events WHERE seq = s.last_prompt_seq) AS last_prompt_id ' +
            'FROM sessions s ORDER BY tool, session',
        )
        .all(),
      events: db
        .prepare(
          'SELECT id, kind, tool, session, project, at, path, payload FROM events ORDER BY id',
        )
        .all(),
      passages: db
        .prepare(
          'SELECT ref, tool, session, project, first_at, last_at, prompt, body, files, tools, commands, tests, failed FROM passages ORDER BY ref',
        )
        .all(),
      search: queries.map((q) =>
        search(store, q, { allProjects: true }).hits.map((h) => [h.ref, h.did, h.lanes]),
      ),
    };
  } finally {
    store.close();
  }
}

/**
 * Rewrites every string in a JSONL text, keys included, with `fn`: moving a fixture's
 * folder without touching the JSON escaping by hand.
 */
export function mapJsonl(text: string, fn: (s: string) => string): string {
  const map = (v: unknown): unknown => {
    if (typeof v === 'string') return fn(v);
    if (Array.isArray(v)) return v.map(map);
    if (typeof v === 'object' && v !== null)
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [fn(k), map(x)]));
    return v;
  };
  return text
    .split('\n')
    .map((l) => (l.trim() === '' ? l : JSON.stringify(map(JSON.parse(l)))))
    .join('\n');
}
