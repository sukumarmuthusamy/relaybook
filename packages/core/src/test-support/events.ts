// Builds sessions of events for tests. The events stand in for masked ones.

import type { FileOp, MaskedEvent, RelayEvent, Tool } from '../events.ts';
import { eventId } from '../events.ts';

type Body<K extends RelayEvent['kind']> = Omit<
  Extract<RelayEvent, { kind: K }>,
  'v' | 'id' | 'session' | 'tool' | 'project' | 'at' | 'maskVersion' | 'kind'
>;

export class SessionBuilder {
  readonly session: string;
  readonly tool: Tool;
  readonly project: string | null;
  readonly events: MaskedEvent[] = [];
  at: number;
  private n = 0;

  constructor(
    session: string,
    options: { tool?: Tool; project?: string | null; at?: number } = {},
  ) {
    this.session = session;
    this.tool = options.tool ?? 'claude-code';
    this.project = options.project === undefined ? 'proj-a' : options.project;
    this.at = options.at ?? Date.UTC(2026, 10, 1);
  }

  add<K extends RelayEvent['kind']>(kind: K, body: Body<K>): MaskedEvent {
    const n = this.n++;
    this.at += 1_000;
    const e = {
      v: 1,
      id: eventId(this.tool, this.session, n, 0),
      session: this.session,
      tool: this.tool,
      project: this.project,
      at: this.at,
      maskVersion: 1,
      kind,
      ...body,
    } as unknown as MaskedEvent;
    this.events.push(e);
    return e;
  }

  start(parent: string | null = null, cwd: string | null = '/work/a'): this {
    this.add('session.start', { cwd, model: 'model-x', branch: 'main', parent });
    return this;
  }
  prompt(text: string): this {
    this.add('prompt', { text });
    return this;
  }
  reply(text: string): this {
    this.add('reply', { text });
    return this;
  }
  call(name: string, summary: string): this {
    this.add('tool.call', { name, summary });
    return this;
  }
  edit(path: string, op: FileOp = 'edit'): this {
    this.add('file.edit', { path, op, reverted: false });
    return this;
  }
  cmd(cmd: string, isTest = false, exit: number | null = null): this {
    this.add('command', { cmd, exit, isTest });
    return this;
  }
  stop(
    reason: Extract<RelayEvent, { kind: 'stop' }>['reason'] = 'unknown',
    source: string | null = null,
  ): this {
    this.add('stop', { reason, detail: null, resetsAt: null, source });
    return this;
  }
  usage(): this {
    this.add('usage', { inputTokens: 10, outputTokens: 20, costUsd: null });
    return this;
  }
}
