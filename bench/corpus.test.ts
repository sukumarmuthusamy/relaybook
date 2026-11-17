import { parseLines } from '@relaybook/adapters';
import { homeAt, Logger, parseEvent, rebuild } from '@relaybook/core';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { claudeTranscript, corpus, queries, sessionEvents, sessionId } from './corpus.ts';
import { generate } from './generate.ts';
import { dropSyncSessions, syncOneSession, timing } from './run.ts';

const c = corpus();

describe('generated corpus', () => {
  it('is the same for the same seed and differs for another', () => {
    expect(sessionEvents(corpus(), 7, 200)).toEqual(sessionEvents(c, 7, 200));
    expect(sessionEvents(corpus(1), 7, 200)).not.toEqual(sessionEvents(c, 7, 200));
  });

  it('writes valid events, with unique ids, of the asked count', () => {
    const events = sessionEvents(c, 3, 200);
    expect(events).toHaveLength(200);
    expect(new Set(events.map((e) => e.id)).size).toBe(200);
    for (const e of events) expect(parseEvent(JSON.parse(JSON.stringify(e)))).toEqual(e);
    expect(events[0]?.kind).toBe('session.start');
    expect(new Set(events.map((e) => e.kind))).toEqual(
      new Set(['session.start', 'prompt', 'reply', 'tool.call', 'file.edit', 'command', 'usage']),
    );
  });

  it('writes a transcript the Claude Code adapter reads', () => {
    const session = sessionId(1, 1);
    let offset = 0;
    const lines = claudeTranscript(c, session, '/work/bench', 5)
      .trimEnd()
      .split('\n')
      .map((text) => {
        const line = { offset, text };
        offset += Buffer.byteLength(text) + 1;
        return line;
      });
    const r = parseLines(lines, {
      tool: 'claude-code',
      session,
      parent: null,
      startOffset: 0,
      project: () => 'p',
      mtimeMs: 0,
      now: Date.UTC(2027, 0, 1),
    });
    expect(r.bad).toBe(0);
    expect(r.holdFrom).toBeNull();
    const kinds = r.events.map((e) => e.kind);
    expect(kinds.filter((k) => k === 'prompt')).toHaveLength(5);
    expect(kinds.filter((k) => k === 'file.edit')).toHaveLength(5);
  });

  it('has a fixed query set, half of it in one project', () => {
    const q = queries(c);
    expect(q).toHaveLength(120);
    expect(q.filter((x) => x.project === null)).toHaveLength(60);
    expect(queries(corpus())).toEqual(q);
  });
});

describe('timing', () => {
  it('takes nearest-rank percentiles', () => {
    const t = timing(Array.from({ length: 100 }, (_, i) => i + 1));
    expect(t).toEqual({ count: 100, p50Ms: 50, p95Ms: 95, maxMs: 100 });
    expect(timing([3])).toEqual({ count: 1, p50Ms: 3, p95Ms: 3, maxMs: 3 });
  });
});

describe('sync of one new session', () => {
  it('measures new events on a reused store too', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'rb-bench-'));
    try {
      const home = homeAt(path.join(root, 'home'));
      generate(home.root, 3, 20, 7);
      const log = new Logger({ dir: home.logs, maxBytes: 100_000, keep: 1, mask: (t) => t });
      for (let run = 0; run < 2; run++) {
        // What bench/run.ts does on each run over the same store.
        dropSyncSessions(home, 7, 3);
        rebuild(home, log);
        const syncs = syncOneSession(home, root, corpus(7), 7, 3);
        expect(syncs.map((x) => x.events > 0)).toEqual([true, true]);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
