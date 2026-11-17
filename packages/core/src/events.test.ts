import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { EVENT_KINDS, eventId, mapText, parseEvent, type RelayEvent } from './events.ts';

const base = {
  v: 1 as const,
  id: eventId('claude-code', 's1', 0, 0),
  session: 's1',
  tool: 'claude-code' as const,
  project: 'C:\\work\\demo',
  at: 1_763_300_000_000,
  maskVersion: 1,
};

const samples: RelayEvent[] = [
  { ...base, kind: 'session.start', cwd: 'C:\\work\\demo', model: 'm', branch: null, parent: null },
  { ...base, kind: 'prompt', text: 'fix the test' },
  { ...base, kind: 'reply', text: 'done' },
  { ...base, kind: 'tool.call', name: 'Bash', summary: 'npm test (failed)' },
  { ...base, kind: 'file.edit', path: 'C:\\work\\demo\\a.ts', op: 'edit', reverted: false },
  { ...base, kind: 'command', cmd: 'npm test', exit: null, isTest: true },
  { ...base, kind: 'usage', inputTokens: 10, outputTokens: null, costUsd: null },
  { ...base, kind: 'stop', reason: 'unknown', detail: null, resetsAt: null, source: null },
];

describe('eventId', () => {
  it('is stable and 32 hex characters', () => {
    expect(eventId('claude-code', 's', 10, 0)).toBe(eventId('claude-code', 's', 10, 0));
    expect(eventId('claude-code', 's', 10, 0)).toMatch(/^[0-9a-f]{32}$/);
  });

  it('differs when any input differs', () => {
    fc.assert(
      fc.property(fc.string(), fc.nat(), fc.nat(), (session, offset, ordinal) => {
        const id = eventId('claude-code', session, offset, ordinal);
        expect(eventId('codex', session, offset, ordinal)).not.toBe(id);
        expect(eventId('claude-code', session, offset + 1, ordinal)).not.toBe(id);
        expect(eventId('claude-code', session, offset, ordinal + 1)).not.toBe(id);
        expect(eventId('claude-code', `${session}x`, offset, ordinal)).not.toBe(id);
      }),
    );
  });

  it("can't be forged by moving a separator between session and offset", () => {
    expect(eventId('claude-code', 'a1', 2, 0)).not.toBe(eventId('claude-code', 'a', 12, 0));
  });
});

describe('parseEvent', () => {
  it('covers every kind', () => {
    expect(samples.map((e) => e.kind).sort()).toEqual([...EVENT_KINDS].sort());
  });

  it.each(samples)('round-trips a $kind through JSON', (event) => {
    expect(parseEvent(JSON.parse(JSON.stringify(event)))).toEqual(event);
  });

  it('reads a stop written before it had a source', () => {
    const old: Record<string, unknown> = { ...samples[7] };
    delete old['source'];
    expect(parseEvent(old)).toEqual({ ...old, source: null });
    expect(parseEvent({ ...old, source: 'hook:Stop' })).toMatchObject({ source: 'hook:Stop' });
  });

  it('drops unknown fields', () => {
    const parsed = parseEvent({ ...samples[1], extra: 'x' });
    expect(parsed).not.toBeNull();
    expect(parsed).not.toHaveProperty('extra');
  });

  it.each([
    ['not an object', 'x'],
    ['an array', []],
    ['a future version', { ...samples[1], v: 2 }],
    ['an unknown kind', { ...samples[1], kind: 'commit' }],
    ['an unknown tool', { ...samples[1], tool: 'other' }],
    ['a bad id', { ...samples[1], id: 'nothex' }],
    ['an empty session', { ...samples[1], session: '' }],
    ['a negative time', { ...samples[1], at: -1 }],
    ['a fractional time', { ...samples[1], at: 1.5 }],
    ['missing mask version', { ...samples[1], maskVersion: undefined }],
    ['text that is not a string', { ...samples[1], text: 3 }],
    ['an unknown file op', { ...samples[4], op: 'rename' }],
    ['a non-integer exit code', { ...samples[5], exit: 1.5 }],
    ['a cost estimate', { ...samples[6], costUsd: 0.5 }],
    ['an unknown stop reason', { ...samples[7], reason: 'crash' }],
    ['a stop source that is free text', { ...samples[7], source: 'the user said stop' }],
    ['a stop source that is not a string', { ...samples[7], source: 1 }],
    ['a missing parent', { ...samples[0], parent: undefined }],
  ])('rejects %s', (_label, value) => {
    expect(parseEvent(value)).toBeNull();
  });

  it('never throws on arbitrary JSON', () => {
    fc.assert(
      fc.property(fc.jsonValue(), (value) => {
        expect(() => parseEvent(value)).not.toThrow();
      }),
    );
  });
});

describe('mapText', () => {
  it('rewrites every free-text field and nothing else', () => {
    for (const event of samples) {
      const mapped = mapText(event, (s) => `<${s}>`);
      expect(mapped.id).toBe(event.id);
      expect(mapped.session).toBe(event.session);
      expect(mapped.project).toBe(`<${String(event.project)}>`);
      const changed = Object.keys(event).filter(
        (k) =>
          (event as unknown as Record<string, unknown>)[k] !==
          (mapped as unknown as Record<string, unknown>)[k],
      );
      for (const k of changed) {
        expect(typeof (event as unknown as Record<string, unknown>)[k]).toBe('string');
      }
    }
  });

  it('reaches prompt text, command lines, summaries and paths', () => {
    const touched = samples.flatMap((event) => {
      const mapped = mapText(event, (s) => `<${s}>`) as unknown as Record<string, unknown>;
      const original = event as unknown as Record<string, unknown>;
      return Object.keys(original).filter((k) => k !== 'project' && original[k] !== mapped[k]);
    });
    expect(new Set(touched)).toEqual(
      new Set(['cwd', 'model', 'text', 'name', 'summary', 'path', 'cmd']),
    );
  });

  it('leaves nulls alone', () => {
    const stop: RelayEvent = {
      ...base,
      project: null,
      kind: 'stop',
      reason: 'user',
      detail: null,
      resetsAt: null,
      source: null,
    };
    const e = mapText(stop, (s) => `<${s}>`);
    expect(e).toEqual(stop);
  });
});
