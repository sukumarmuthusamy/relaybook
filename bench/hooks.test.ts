import { describe, expect, it } from 'vitest';
import type { Row } from './hooks.ts';
import { rowLine } from './hooks.ts';

const row = (o: Partial<Row>): Row => ({
  name: 'stop',
  runs: 10,
  p50: 20,
  p95: 30,
  max: 40,
  exits: [0],
  stdoutChars: 0,
  gate: null,
  overhead: 12.5,
  ok: null,
  ...o,
});

describe('the hook bench report line', () => {
  it('shows the overhead of a row that is reported and not judged', () => {
    const line = rowLine(row({ name: 'stop + start the background sync' }));
    expect(line).toContain('+12.5 over bare');
    expect(line).toContain('reported');
    expect(line).not.toContain('gate');
  });

  it('shows the gate on judged rows, and nothing for bare node itself', () => {
    expect(rowLine(row({ gate: 'fast', ok: true }))).toContain('+12.5 over bare  gate met');
    expect(rowLine(row({ gate: 'fast', ok: false }))).toContain('gate MISSED');
    expect(rowLine(row({ gate: 'start', ok: null }))).toContain('gate reported');
    const bare = rowLine(row({ name: 'bare node', overhead: 0 }));
    expect(bare).not.toContain('over bare');
  });
});
