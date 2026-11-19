import {
  appendReviewRecords,
  estimateTokens,
  homeAt,
  Masker,
  OPEN,
  ProjectResolver,
  recordBase,
} from '@relaybook/core';
import type { ReviewEnv } from '@relaybook/core';
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CopyResult } from './clipboard.ts';
import { runFile, runHandoff } from './commands.ts';
import { createContext } from './context.ts';
import type { Io } from './io.ts';
import { CliError, EXIT } from './io.ts';
import { main } from './main.ts';

const FIXTURE = path.join(import.meta.dirname, '../../adapters/fixtures/claude-code/2.1.318');
const NEWEST = '0f33c8fe-bca8-48cc-b147-cc71d02040a5';
const OLDER = '5959ae9d-0375-4871-b06c-8bbf10932000';
/** The fixture sessions' working folder; the project id is this path. */
const DEMO = String.raw`C:\work\demo`;

let root: string;
let env: NodeJS.ProcessEnv;
beforeAll(async () => {
  root = mkdtempSync(path.join(tmpdir(), 'rb-cli-handoff-'));
  cpSync(FIXTURE, path.join(root, 'claude'), { recursive: true });
  env = {
    RELAYBOOK_HOME: path.join(root, 'home'),
    CLAUDE_CONFIG_DIR: path.join(root, 'claude'),
    // Every tool's folder points into the test folder, so no test reads real history.
    CODEX_HOME: path.join(root, 'codex'),
    HOME: path.join(root, 'user'),
    USERPROFILE: path.join(root, 'user'),
    NO_COLOR: '1',
    PATH: process.env['PATH'] ?? '',
    SYSTEMROOT: process.env['SYSTEMROOT'] ?? '',
  };
  await run(['sync'], root);
});
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

interface Run {
  code: number;
  out: string;
  err: string;
}

function ioFor(cwd: string, sink: { out: string; err: string }): Io {
  return {
    out: (t) => (sink.out += t),
    err: (t) => (sink.err += t),
    env,
    cwd,
    tty: false,
    now: () => Date.UTC(2026, 10, 18),
  };
}

async function run(args: string[], cwd: string = DEMO): Promise<Run> {
  const sink = { out: '', err: '' };
  const code = await main(args, ioFor(cwd, sink));
  return { code, ...sink };
}

const json = (r: Run): Record<string, unknown> => JSON.parse(r.out) as Record<string, unknown>;

describe('relaybook handoff', () => {
  it('prints the newest session with its source, state and why it was chosen', async () => {
    const r = await run(['handoff']);
    expect(r.code).toBe(EXIT.ok);
    expect(r.out).toContain(`Source: claude-code session ${NEWEST}, branch master`);
    expect(r.out).toMatch(
      /Last activity: 2026-11-17 22:34 UTC \(\d+ min ago\), idle, no stop record; newest in this project/,
    );
    expect(r.out).toContain('Stop reason: unknown (no stop record)');
    expect(r.out).toContain('Files edited (3): demo.ipynb, config.env, calc.js');
    expect(r.out).toContain('Uncommitted files: git not available');
    // A terminal gets the text itself, not the fenced form a model gets.
    expect(r.out).not.toContain(OPEN);
    expect(r.err).toBe('');
  });

  it('uses the ambiguity window in config.json: a wide one lists, a narrow one chooses', async () => {
    const file = path.join(root, 'home', 'config.json');
    try {
      writeFileSync(file, JSON.stringify({ schema: 1, handoff: { ambiguityMinutes: 1440 } }));
      const wide = await run(['handoff', '--json']);
      expect(json(wide)['status']).toBe('ambiguous');
      writeFileSync(file, JSON.stringify({ schema: 1, handoff: { ambiguityMinutes: 1 } }));
      expect(json(await run(['handoff', '--json']))['status']).toBe('chosen');
    } finally {
      rmSync(file, { force: true });
    }
    expect(json(await run(['handoff', '--json']))['status']).toBe('chosen');
  });

  it('gives the packet as data with --json', async () => {
    const j = json(await run(['handoff', '--json']));
    expect(j['status']).toBe('chosen');
    expect(j['packet']).toMatchObject({
      v: 1,
      from: { tool: 'claude-code', session: NEWEST },
      state: 'idle',
      chosen: { by: 'newest', skippedActive: 0 },
    });
    expect((j['candidates'] as unknown[]).length).toBe(2);
  });

  it('lists the candidates, and takes one by prefix', async () => {
    const list = await run(['handoff', '--list']);
    expect(list.out).toContain(`claude-code ${NEWEST}`);
    expect(list.out).toContain(`claude-code ${OLDER}`);
    expect(list.out).toContain('relaybook handoff --session <session id>');
    expect(json(await run(['handoff', '--list', '--json']))['status']).toBe('list');
    const one = await run(['handoff', '--session', OLDER.slice(0, 8)]);
    expect(one.out).toContain(`Source: claude-code session ${OLDER}`);
    expect(one.out).toContain('chosen with --session');
  });

  it('says so, with a success exit, when the project has no earlier session', async () => {
    const r = await run(['handoff'], root);
    expect(r.code).toBe(EXIT.ok);
    expect(r.out).toBe('No earlier session in this project to hand off from.\n');
    expect(json(await run(['handoff', '--json'], root))).toEqual({
      status: 'none',
      candidates: [],
    });
  });

  it('keeps to the budget', async () => {
    const small = await run(['handoff', '--budget', '300']);
    expect(estimateTokens(small.out.trimEnd())).toBeLessThanOrEqual(300);
    expect(small.out).toContain('Source: claude-code session');
  });

  it('refuses bad options with a fix line and the usage exit code', async () => {
    for (const args of [
      ['handoff', '--session', 'abc'],
      ['handoff', '--session', 'zzzzzzzz-nope'],
      ['handoff', '--session', '../etc'],
      ['handoff', '--budget', '10'],
      ['handoff', '--budget', '99999'],
      ['handoff', '--budget', 'lots'],
      ['handoff', '--tool', 'nope'],
      ['handoff', '--list', '--copy'],
      ['handoff', '--nope'],
    ]) {
      const r = await run(args);
      expect(r.code, args.join(' ')).toBe(EXIT.usage);
      expect(r.err).toMatch(/^relaybook: .+\n {2}Fix: .+\n$/);
    }
    const j = json(await run(['handoff', '--session', 'abc', '--json']));
    expect(j).toMatchObject({ error: { code: 'session' } });
  });

  it('reports a missing index with a fix', async () => {
    const sink = { out: '', err: '' };
    const io: Io = {
      ...ioFor(DEMO, sink),
      env: { ...env, RELAYBOOK_HOME: path.join(root, 'empty') },
    };
    expect(await main(['handoff'], io)).toBe(EXIT.error);
    expect(sink.err).toContain('Run `relaybook sync`');
  });
});

describe('relaybook handoff --copy', () => {
  const ctx = (): ReturnType<typeof createContext> =>
    createContext(ioFor(DEMO, { out: '', err: '' }));
  const base = { list: false, copy: true, budget: 1_500 };

  it('copies the fenced packet with a lead line, and says what it did', async () => {
    let copied = '';
    const out = await runHandoff(ctx(), base, (text) => {
      copied = text;
      return { ok: true, via: 'test-tool' } satisfies CopyResult;
    });
    const lines = copied.split('\n');
    expect(lines[0]).toMatch(/^Handoff from Relaybook: where an earlier session/);
    expect(lines.filter((l) => l.startsWith(OPEN))).toHaveLength(1);
    expect(copied).toContain(`Source: claude-code session ${NEWEST}`);
    expect(out.text.at(-1)).toMatch(
      /^Copied to the clipboard with test-tool \(about \d+ tokens\)\.$/,
    );
    expect(out.json).toMatchObject({ copied: true, via: 'test-tool' });
    // The screen shows the plain text; only the clipboard gets the fence.
    expect(out.text.join('\n')).not.toContain(OPEN);
  });

  it('copies nothing when no packet was built', async () => {
    let called = false;
    const sink = { out: '', err: '' };
    const c = createContext(ioFor(path.join(root, 'elsewhere'), sink));
    const out = await runHandoff(c, base, () => {
      called = true;
      return { ok: true, via: 'x' };
    });
    expect(called).toBe(false);
    expect(out.exit).toBe(EXIT.usage);
    expect(out.text.join('\n')).toContain('Nothing was copied');
  });

  it('turns a failing clipboard into a fix line', async () => {
    for (const reason of ['none', 'failed'] as const) {
      const err = await runHandoff(ctx(), base, () => ({ ok: false, reason })).catch(
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(CliError);
      expect((err as CliError).code).toBe('clipboard');
      expect((err as CliError).fix).toContain('relaybook handoff');
    }
  });
});

describe('relaybook file', () => {
  it('shows the edits of a file in this project, and the commands that named it', async () => {
    const r = await run(['file', 'calc.js']);
    expect(r.code).toBe(EXIT.ok);
    expect(r.out).toMatch(/^3 edits of calc\.js in 2 sessions, newest first:/);
    expect(r.out).toContain('claude-code  0f33c8fe  edit  C:\\work\\demo\\calc.js');
    expect(r.out).toContain('Commands in those sessions that name the file:');
    const j = json(await run(['file', 'calc.js', '--json']));
    expect(j).toMatchObject({ scope: 'project', query: 'calc.js' });
    expect((j['edits'] as unknown[]).length).toBe(3);
  });

  it('says when a file has no history, and how to widen the search', async () => {
    const r = await run(['file', 'nothing.ts']);
    expect(r.out).toBe(
      'No edits of nothing.ts are on record in this project.\nAdd --all to look in every project.\n',
    );
    const here = await run(['file', 'calc.js'], root);
    expect(here.out).toContain('No edits of calc.js are on record in this project.');
    const all = await run(['file', 'calc.js', '--all'], root);
    expect(all.out).toMatch(/^3 edits of calc\.js/);
  });

  it('needs a path', async () => {
    const r = await run(['file']);
    expect(r.code).toBe(EXIT.usage);
    expect(runFile).toBeTypeOf('function');
  });
});

describe('search --limit', () => {
  it('is a usage error above 50, not clamped', async () => {
    for (const n of ['51', '100', '999']) {
      const r = await run(['search', 'calc', '--limit', n]);
      expect(r.code, n).toBe(EXIT.usage);
      expect(r.err).toContain('--limit takes a number from 1 to 50');
    }
    expect((await run(['search', 'calc', '--limit', '50'])).code).toBe(EXIT.ok);
  });
});

describe('relaybook handoff with open review findings', () => {
  it('ends the packet with the findings, and leaves out the resolved ones', async () => {
    const dir = path.join(root, 'with-reviews');
    cpSync(path.join(root, 'home'), dir, { recursive: true });
    const masker = new Masker();
    const project = masker.mask(new ProjectResolver().resolve(DEMO).id);
    const renv: ReviewEnv = {
      home: homeAt(dir),
      masker,
      project,
      now: () => Date.UTC(2026, 10, 17),
    };
    const rid = 'rABCDEFGH';
    const entry = (n: number, severity: 'high' | 'low', text: string) => ({
      fid: `${rid}-${n.toString(16).padStart(10, '0')}`,
      severity,
      file: 'src/x.ts',
      line: n,
      text,
    });
    const open = entry(1, 'high', 'null deref in parse');
    const done = entry(2, 'low', 'fixed already');
    await appendReviewRecords(renv, () => ({
      records: [
        {
          ...recordBase(renv, rid),
          kind: 'review.request',
          project,
          branch: 'feature/x',
          base: { ref: 'main', sha: 'a'.repeat(40) },
          head: 'b'.repeat(40),
          dirty: false,
          from: null,
          toTool: 'codex',
          briefPath: '/work/.relaybook/local/REVIEW.md',
          brief: '# brief',
        },
        {
          ...recordBase(renv, rid),
          kind: 'review.findings',
          reviewer: 'codex',
          client: 'c',
          findings: [open, done],
        },
        { ...recordBase(renv, rid), kind: 'finding.resolve', fid: done.fid, commit: null },
      ],
      result: undefined,
    }));
    const saved = env;
    env = { ...env, RELAYBOOK_HOME: dir };
    try {
      const r = await run(['handoff']);
      expect(r.code).toBe(EXIT.ok);
      expect(r.out).toContain(`Source: claude-code session ${NEWEST}`);
      expect(r.out.trimEnd().split('\n').slice(-2)).toEqual([
        'Open review findings: 1 high',
        '- [high] src/x.ts:1 (branch feature/x) null deref in parse',
      ]);
      expect(r.out).not.toContain('fixed already');
    } finally {
      env = saved;
    }
  });
});
