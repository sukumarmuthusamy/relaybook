import { parseLines } from '@relaybook/adapters';
import { parseEvent } from '@relaybook/core';
import { describe, expect, it } from 'vitest';
import { claudeTranscript, corpus, queries, sessionEvents, sessionId } from './corpus.ts';
import { timing } from './run.ts';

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
