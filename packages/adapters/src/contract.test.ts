// The contract every adapter meets on its fixtures.

import type { Adapter, Line, RelayEvent } from '@relaybook/core';
import { isTool, parseEvent, readNewLines } from '@relaybook/core';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { claudeCodeAdapter, codexAdapter } from './index.ts';

interface Case {
  name: string;
  adapter: Adapter;
}

const CASES: Case[] = [
  {
    name: 'claude-code 2.1.318',
    adapter: claudeCodeAdapter(path.join(import.meta.dirname, '../fixtures/claude-code/2.1.318')),
  },
  {
    name: 'codex 0.169.0-alpha.11.1',
    adapter: codexAdapter(path.join(import.meta.dirname, '../fixtures/codex/0.169.0-alpha.11.1')),
  },
];

function parseAll(
  adapter: Adapter,
  lines: readonly Line[],
  session: string,
  parent: string | null,
  startOffset = 0,
  live = false,
  known?: { project: string | null },
) {
  const now = Date.UTC(2100, 0, 1);
  return adapter.parse(lines, {
    tool: adapter.tool,
    session,
    parent,
    startOffset,
    project: (cwd) => cwd,
    // A live file was just written to, so a call may still be waiting for its result.
    // Otherwise the file is long quiet, and nothing is.
    mtimeMs: live ? now : 0,
    now: Date.UTC(2100, 0, 1),
    // What sync passes for a read that starts past the first line.
    ...(known === undefined || startOffset === 0 ? {} : { known }),
  });
}

describe.each(CASES)('adapter contract: $name', ({ adapter }) => {
  const files = adapter.discover();

  it('finds its fixtures, sorted by path within each session, with unique sessions', () => {
    expect(isTool(adapter.tool)).toBe(true);
    expect(files.length).toBeGreaterThan(0);
    expect(new Set(files.map((f) => f.session)).size).toBe(files.length);
    for (const f of files) {
      expect(path.isAbsolute(f.path)).toBe(true);
      expect(existsSync(f.path)).toBe(true);
    }
    expect(adapter.discover()).toEqual(files);
  });

  it.each(files.map((f) => [path.basename(f.path), f] as const))(
    '%s: valid events of its own session, with unique and stable ids',
    (_name, f) => {
      const lines = readNewLines(f.path, undefined).lines;
      const r = parseAll(adapter, lines, f.session, f.parent);
      expect(r.bad).toBe(0);
      expect(r.holdFrom).toBeNull();
      expect(r.events.length).toBeGreaterThan(0);
      for (const e of r.events) {
        expect(parseEvent(e)).toEqual(e);
        expect(e.tool).toBe(adapter.tool);
        expect(e.session).toBe(f.session);
      }
      expect(new Set(r.events.map((e) => e.id)).size).toBe(r.events.length);
      expect(parseAll(adapter, lines, f.session, f.parent).events).toEqual(r.events);
      const start = r.events.find((e) => e.kind === 'session.start');
      expect(start).toMatchObject({ parent: f.parent });
    },
  );

  it.each(files.map((f) => [path.basename(f.path), f] as const))(
    '%s: reading in two parts gives the same events as one read',
    (_name, f) => {
      const lines = readNewLines(f.path, undefined).lines;
      const whole = parseAll(adapter, lines, f.session, f.parent).events;
      // The index keeps the first event with an id, as this does.
      const byId = (list: readonly RelayEvent[]): Map<string, RelayEvent> => {
        const out = new Map<string, RelayEvent>();
        for (const e of list) if (!out.has(e.id)) out.set(e.id, e);
        return out;
      };
      for (let cut = 1; cut < lines.length; cut++) {
        // The first read sees a live file cut at a line, as a sync during a session does,
        // and the second read starts where the first one asked to.
        const a = parseAll(adapter, lines.slice(0, cut), f.session, f.parent, 0, true);
        const from = a.holdFrom ?? lines[cut]?.offset ?? 0;
        const rest = lines.filter((l) => l.offset >= from);
        const project = whole.find((e) => e.kind === 'session.start')?.project ?? null;
        const b = parseAll(adapter, rest, f.session, f.parent, from, false, { project }).events;
        const parts = byId([...a.events, ...b]);
        expect([...parts.keys()].sort(), `cut at line ${String(cut)}`).toEqual(
          whole.map((e) => e.id).sort(),
        );
        for (const e of whole) {
          // The session start may not know the model when the first part has no reply.
          if (e.kind === 'session.start') continue;
          expect(parts.get(e.id), `cut ${String(cut)} ${e.kind}`).toEqual(e);
        }
      }
    },
  );
});
