// Writes the generated history as a Relaybook journal. Usage:
//   node --conditions=source bench/generate.ts --home <dir> [--sessions 10000] [--events 200] [--seed n]
// The journal is written directly, without masking: the text is made up, and the
// benchmark measures indexing and search, not the masker.

import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { ensureHome, homeAt, journalFile } from '@relaybook/core';
import { corpus, DEFAULT_SEED, sessionEvents } from './corpus.ts';

export interface Generated {
  seed: number;
  sessions: number;
  eventsPerSession: number;
  events: number;
  journalBytes: number;
  ms: number;
}

export const MANIFEST = 'bench.json';

export function generate(
  root: string,
  sessions: number,
  eventsPerSession: number,
  seed = DEFAULT_SEED,
): Generated {
  const started = performance.now();
  rmSync(root, { recursive: true, force: true });
  const home = homeAt(root);
  ensureHome(home);
  mkdirSync(path.join(home.journal, 'claude-code'), { recursive: true });
  const c = corpus(seed);
  let events = 0;
  let journalBytes = 0;
  for (let i = 0; i < sessions; i++) {
    const list = sessionEvents(c, i, eventsPerSession);
    const text = list.map((e) => `${JSON.stringify(e)}\n`).join('');
    const first = list[0];
    if (first === undefined) continue;
    writeFileSync(journalFile(home.journal, 'claude-code', first.session), text, { mode: 0o600 });
    events += list.length;
    journalBytes += Buffer.byteLength(text);
  }
  const g: Generated = {
    seed,
    sessions,
    eventsPerSession,
    events,
    journalBytes,
    ms: Math.round(performance.now() - started),
  };
  writeFileSync(path.join(root, MANIFEST), `${JSON.stringify(g, null, 2)}\n`);
  return g;
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      home: { type: 'string' },
      sessions: { type: 'string', default: '10000' },
      events: { type: 'string', default: '200' },
      seed: { type: 'string', default: String(DEFAULT_SEED) },
    },
  });
  if (values.home === undefined) throw new Error('--home is required');
  const g = generate(
    path.resolve(values.home),
    Number(values.sessions),
    Number(values.events),
    Number(values.seed),
  );
  console.log(JSON.stringify(g));
}
