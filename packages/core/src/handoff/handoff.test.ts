import fc from 'fast-check';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Adapter } from '../adapter.ts';
import type { RelayEvent, Tool } from '../events.ts';
import { eventId } from '../events.ts';
import type { Home } from '../home.ts';
import { homeAt } from '../home.ts';
import { Logger } from '../log.ts';
import { Masker } from '../mask/masker.ts';
import { Tombstones } from '../offrecord.ts';
import { ProjectResolver } from '../project.ts';
import { Store } from '../store/store.ts';
import { sync } from '../sync.ts';
import type { HandoffOptions } from './build.ts';
import { buildHandoff, HandoffError } from './build.ts';
import { GitPrefetch } from './prefetch.ts';
import type { AsyncGit } from './git.ts';
import type { HandoffResult } from './packet.ts';

const T0 = Date.UTC(2026, 10, 10, 9);
const MIN = 60_000;
const ID_A = 'aaaaaaaa-1111-7000-8000-000000000001';
const ID_B = 'bbbbbbbb-2222-7000-8000-000000000002';
const ID_C = 'cccccccc-3333-7000-8000-000000000003';

let root: string;
let home: Home;
let work: string;
let masker: Masker;
let log: Logger;
const projects = new ProjectResolver(() => null);

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'rb-handoff-'));
  home = homeAt(path.join(root, 'home'));
  work = path.join(root, 'work');
  mkdirSync(work, { recursive: true });
  masker = new Masker();
  log = new Logger({ dir: home.logs, maxBytes: 100_000, keep: 1, mask: (t) => masker.mask(t) });
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/**
 * Transcripts of `<minutes> <kind> <text>` lines, so a test controls each record's time.
 * Kinds: start, prompt, reply, edit (a path), test (`<exit> <command>`), stop (a reason).
 */
function lineAdapter(tool: Tool, dir: string): Adapter {
  mkdirSync(dir, { recursive: true });
  const file = (s: string): string => path.join(dir, `${s}.txt`);
  return {
    tool,
    discover: () =>
      readdirSync(dir)
        .filter((f) => f.endsWith('.txt'))
        .sort()
        .map((f) => ({ path: path.join(dir, f), session: f.slice(0, -4), parent: null })),
    sessionFile: (s) => (existsSync(file(s)) ? { path: file(s), session: s, parent: null } : null),
    parse(lines, ctx) {
      const events: RelayEvent[] = [];
      let bad = 0;
      for (const l of lines) {
        const m = /^(\d+) (\w+)(?: (.*))?$/.exec(l.text);
        if (m?.[1] === undefined || m[2] === undefined) {
          bad++;
          continue;
        }
        const rest = m[3] ?? '';
        const base = {
          v: 1 as const,
          id: eventId(tool, ctx.session, l.offset, 0),
          session: ctx.session,
          tool,
          project: ctx.project(work),
          at: T0 + Number(m[1]) * MIN,
          maskVersion: 0,
        };
        switch (m[2]) {
          case 'start':
            events.push({
              ...base,
              kind: 'session.start',
              cwd: work,
              model: null,
              branch: 'main',
              parent: null,
            });
            break;
          case 'prompt':
            events.push({ ...base, kind: 'prompt', text: rest });
            break;
          case 'reply':
            events.push({ ...base, kind: 'reply', text: rest });
            break;
          case 'edit':
            events.push({
              ...base,
              kind: 'file.edit',
              path: path.join(work, rest),
              op: 'edit',
              reverted: false,
            });
            break;
          case 'test': {
            const [exit, ...cmd] = rest.split(' ');
            events.push({
              ...base,
              kind: 'command',
              cmd: cmd.join(' '),
              exit: Number(exit),
              isTest: true,
            });
            break;
          }
          case 'stop':
            events.push({
              ...base,
              kind: 'stop',
              reason: 'limit',
              detail: null,
              resetsAt: null,
              source: 'hook:StopFailure',
            });
            break;
          case 'done':
            events.push({
              ...base,
              kind: 'stop',
              reason: 'done',
              detail: null,
              resetsAt: null,
              source: 'hook:Stop',
            });
            break;
          case 'ended':
            events.push({
              ...base,
              kind: 'stop',
              reason: 'unknown',
              detail: rest === '' ? 'other' : rest,
              resetsAt: null,
              source: 'hook:SessionEnd',
            });
            break;
          default:
            bad++;
        }
      }
      return { events, holdFrom: null, bad, skipped: 0, unknown: 0 };
    },
  };
}

function setup(): { cc: Adapter; codex: Adapter } {
  return {
    cc: lineAdapter('claude-code', path.join(root, 'cc')),
    codex: lineAdapter('codex', path.join(root, 'codex')),
  };
}

function put(tool: Tool, session: string, lines: string[]): void {
  const dir = path.join(root, tool === 'codex' ? 'codex' : 'cc');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, `${session}.txt`), `${lines.join('\n')}\n`);
}
function append(tool: Tool, session: string, lines: string[]): void {
  const dir = path.join(root, tool === 'codex' ? 'codex' : 'cc');
  appendFileSync(path.join(dir, `${session}.txt`), `${lines.join('\n')}\n`);
}

const noGit: AsyncGit = () => Promise.resolve(null);

function run(
  adapters: Adapter[],
  o: Partial<HandoffOptions> = {},
  syncFirst = true,
): Promise<HandoffResult> {
  if (syncFirst) sync({ home, adapters, masker, log, projects, now: () => T0 + 1000 * MIN });
  return buildHandoff({
    home,
    adapters,
    masker,
    cwd: work,
    now: () => T0 + 1000 * MIN,
    projects,
    git: noGit,
    ...o,
  });
}

const chosen = (r: HandoffResult) => {
  if (r.status !== 'chosen') throw new Error(`expected a packet, got ${r.status}`);
  return r.packet;
};

describe('choosing the session', () => {
  it('takes the newest session in the project and says why', async () => {
    const { cc, codex } = setup();
    put('claude-code', ID_A, ['0 start', '1 prompt fix the parser', '10 reply done']);
    put('codex', ID_B, ['0 start', '290 prompt add tests', '300 reply ok']);
    const r = await run([cc, codex]);
    const p = chosen(r);
    expect(p.from).toMatchObject({ tool: 'codex', session: ID_B, branch: 'main' });
    expect(p.chosen).toEqual({ by: 'newest', nextAt: T0 + 10 * MIN, skippedActive: 0 });
    expect(p.firstAsk).toBe('add tests');
    expect(r.candidates.map((c) => c.session)).toEqual([ID_B, ID_A]);
  });

  it('gives no packet when the two newest are close, and lists them', async () => {
    const { cc, codex } = setup();
    put('claude-code', ID_A, ['0 start', '1 prompt one', '100 reply a']);
    put('codex', ID_B, ['0 start', '1 prompt two', '110 reply b']);
    const r = await run([cc, codex]);
    expect(r.status).toBe('ambiguous');
    expect(r.candidates).toHaveLength(2);
    // A narrower window tells them apart.
    const narrow = await run([cc, codex], { ambiguityWindowMs: 5 * MIN }, false);
    expect(narrow.status).toBe('chosen');
  });

  it('gives no packet when more than one session may still be running', async () => {
    const { cc, codex } = setup();
    // Now is minute 1000. Both sessions were active a minute ago; one is much older, one is the
    // newest by far, so only the active count makes it ambiguous.
    put('claude-code', ID_A, ['0 start', '1 prompt one', '999 reply a']);
    put('codex', ID_B, ['0 start', '1 prompt two', '700 reply b']);
    put('claude-code', ID_C, ['0 start', '1 prompt three', '998 reply c']);
    const r = await run([cc, codex], { ambiguityWindowMs: 0 });
    expect(r.status).toBe('ambiguous');
  });

  it('says what state the session is in, and never says stopped without a stop record', async () => {
    const { cc } = setup();
    put('claude-code', ID_A, ['0 start', '1 prompt one', '990 reply a']);
    expect(chosen(await run([cc])).state).toBe('idle');
    // Five minutes or less: may still be active.
    const live = await run([cc], { now: () => T0 + 993 * MIN }, false);
    expect(chosen(live).state).toBe('may-be-active');
    append('claude-code', ID_A, ['991 stop']);
    const stopped = chosen(await run([cc]));
    expect(stopped.state).toBe('stopped');
    expect(stopped.stop).toMatchObject({ reason: 'limit', source: 'hook:StopFailure' });
    // More work after the stop record: not stopped any more.
    append('claude-code', ID_A, ['992 prompt more']);
    expect(chosen(await run([cc])).state).toBe('idle');
  });

  describe('a session end after a turn that ended normally', () => {
    const stopOf = async (lines: string[]) => {
      const { cc } = setup();
      put('claude-code', ID_A, lines);
      return chosen(await run([cc])).stop;
    };

    it('is marked when the stop before it, after the newest prompt, is a normal end', async () => {
      const stop = await stopOf(['0 start', '1 prompt one', '10 reply a', '11 done', '12 ended']);
      expect(stop).toMatchObject({
        source: 'hook:SessionEnd',
        detail: 'other',
        afterNormalTurn: true,
      });
    });

    it('is left as it is when the turn did not end normally before it', async () => {
      // No stop before the session end.
      expect(await stopOf(['0 start', '1 prompt one', '12 ended'])).not.toHaveProperty(
        'afterNormalTurn',
      );
      // A prompt came after the normal end, so the last turn never finished.
      expect(
        await stopOf(['0 start', '1 prompt one', '11 done', '12 prompt two', '13 ended']),
      ).not.toHaveProperty('afterNormalTurn');
      // The stop before it was a limit, not a normal end.
      expect(await stopOf(['0 start', '1 prompt one', '11 stop', '12 ended'])).not.toHaveProperty(
        'afterNormalTurn',
      );
    });

    it('is left as it is for any session end reason but other', async () => {
      expect(
        await stopOf(['0 start', '1 prompt one', '11 done', '12 ended clear']),
      ).not.toHaveProperty('afterNormalTurn');
    });

    it('is not added to a plain stop', async () => {
      const plain = await stopOf(['0 start', '1 prompt one', '11 done']);
      expect(plain).toMatchObject({ reason: 'done', source: 'hook:Stop' });
      expect(plain).not.toHaveProperty('afterNormalTurn');
    });
  });

  it('reports no candidate for a project with no other session', async () => {
    const { cc } = setup();
    put('claude-code', ID_A, ['0 start', '1 prompt one']);
    const r = await run([cc], { exclude: { tool: 'claude-code', session: ID_A } });
    expect(r).toEqual({ status: 'none', candidates: [] });
  });

  it('leaves out the asking session, other tools when asked, and tombstoned sessions', async () => {
    const { cc, codex } = setup();
    put('claude-code', ID_A, ['0 start', '1 prompt one', '10 reply a']);
    put('codex', ID_B, ['0 start', '1 prompt two', '500 reply b']);
    sync({ home, adapters: [cc, codex], masker, log, projects, now: () => T0 + 1000 * MIN });
    const only = await run([cc, codex], { exclude: { tool: 'codex', session: ID_B } }, false);
    expect(chosen(only).from.session).toBe(ID_A);
    const tool = await run([cc, codex], { tool: 'claude-code' }, false);
    expect(chosen(tool).from.session).toBe(ID_A);
    // The tombstone alone, with the index rows still there: the packet must not use them.
    new Tombstones(home.tombstones).forget(home.journal, 'codex', ID_B, T0);
    const gone = await run([cc, codex], {}, false);
    expect(chosen(gone).from.session).toBe(ID_A);
  });

  it('finds the sessions that are allowed even when many newer ones are not', async () => {
    const { cc, codex } = setup();
    const id = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
    // Ten older Claude Code sessions, then 120 newer Codex ones: more than two pages of the
    // index lie between the newest session and the first one a `tool` filter allows.
    for (let i = 1; i <= 10; i++)
      put('claude-code', id(i), ['0 start', `1 prompt cc ${String(i)}`, `${String(i * 20)} reply`]);
    for (let i = 1; i <= 120; i++)
      put('codex', id(1000 + i), [
        '0 start',
        `1 prompt codex ${String(i)}`,
        `${String(100 + i)} reply`,
      ]);
    const r = await run([cc, codex], { tool: 'claude-code' });
    expect(r.candidates).toHaveLength(10);
    expect(r.candidates.every((c) => c.tool === 'claude-code')).toBe(true);
    expect(chosen(r).from.session).toBe(id(10));
    // Without a filter only twenty are looked at, the newest.
    const all = await run([cc, codex], {}, false);
    expect(all.candidates).toHaveLength(20);
    expect(all.candidates[0]?.session).toBe(id(1120));
  });

  it('is the same for the same inputs, whatever order the adapters come in', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.integer({ min: 0, max: 600 }), { minLength: 1, maxLength: 4 }),
        fc.integer({ min: 0, max: 40 }),
        async (ends, windowMin) => {
          rmSync(path.join(root, 'cc'), { recursive: true, force: true });
          rmSync(path.join(root, 'codex'), { recursive: true, force: true });
          rmSync(home.root, { recursive: true, force: true });
          const { cc, codex } = setup();
          const ids = [ID_A, ID_B, ID_C, 'dddddddd-4444-7000-8000-000000000004'];
          ends.forEach((end, i) => {
            put(i % 2 === 0 ? 'claude-code' : 'codex', ids[i] ?? '', [
              '0 start',
              '1 prompt x',
              `${String(end)} reply y`,
            ]);
          });
          sync({ home, adapters: [cc, codex], masker, log, projects, now: () => T0 + 1000 * MIN });
          const o = { ambiguityWindowMs: windowMin * MIN };
          const one = await run([cc, codex], o, false);
          const two = await run([codex, cc], o, false);
          expect(two).toEqual(one);
          // Ambiguity is reported whenever the two newest are inside the window.
          const sorted = [...ends].sort((a, b) => b - a);
          const [a, b] = sorted;
          const close = b !== undefined && a !== undefined && (a - b) * MIN <= windowMin * MIN;
          const active = ends.filter((e) => 1000 - e <= 5).length > 1;
          expect(one.status === 'ambiguous').toBe(close || active);
        },
      ),
      { numRuns: 25 },
    );
  });
});

describe('a caller that cannot say which session is asking', () => {
  it('leaves the sessions that may be active out of the choice, and says so', async () => {
    const { cc, codex } = setup();
    put('claude-code', ID_A, ['0 start', '1 prompt older work', '500 reply a']);
    put('codex', ID_B, ['0 start', '1 prompt the asking session', '999 reply b']);
    // By recency alone the newest session, the asking one, would hand itself over.
    expect(chosen(await run([cc, codex])).from.session).toBe(ID_B);
    const r = await run([cc, codex], { skipActive: true }, false);
    const p = chosen(r);
    expect(p.from.session).toBe(ID_A);
    expect(p.chosen.skippedActive).toBe(1);
    // The skipped one is still listed.
    expect(r.candidates.map((c) => c.session)).toEqual([ID_B, ID_A]);
  });

  it('gives a list, not a packet, when every candidate may be active', async () => {
    const { cc } = setup();
    put('claude-code', ID_A, ['0 start', '1 prompt one', '999 reply a']);
    const r = await run([cc], { skipActive: true });
    expect(r.status).toBe('ambiguous');
    expect(r.candidates.map((c) => c.state)).toEqual(['may-be-active']);
    // An explicit session still works.
    expect(chosen(await run([cc], { skipActive: true, session: ID_A }, false)).from.session).toBe(
      ID_A,
    );
  });
});

describe('an explicit session', () => {
  it('takes a full id or a unique prefix, even when another is newer', async () => {
    const { cc, codex } = setup();
    put('claude-code', ID_A, ['0 start', '1 prompt older', '10 reply a']);
    put('codex', ID_B, ['0 start', '1 prompt newer', '100 reply b']);
    put('claude-code', ID_C, ['0 start', '1 prompt newest', '105 reply c']);
    const byFull = chosen(await run([cc, codex], { session: ID_A }));
    expect(byFull.from.session).toBe(ID_A);
    expect(byFull.chosen).toEqual({ by: 'explicit', nextAt: null, skippedActive: 0 });
    const byPrefix = chosen(await run([cc, codex], { session: ID_B.slice(0, 8) }, false));
    expect(byPrefix.from.session).toBe(ID_B);
  });

  it('refuses a short, unknown or shared prefix, and lists the matches', async () => {
    const { cc, codex } = setup();
    put('claude-code', 'abcdef12-aaaa', ['0 start', '1 prompt one']);
    put('codex', 'abcdef12-bbbb', ['0 start', '1 prompt two']);
    sync({ home, adapters: [cc, codex], masker, log, projects, now: () => T0 + 1000 * MIN });
    const fail = async (session: string): Promise<HandoffError> => {
      try {
        await run([cc, codex], { session }, false);
      } catch (err) {
        if (err instanceof HandoffError) return err;
        throw err;
      }
      throw new Error('expected a HandoffError');
    };
    expect((await fail('abcdef1')).code).toBe('session-short');
    expect((await fail('zzzzzzzz')).code).toBe('session-unknown');
    const shared = await fail('abcdef12');
    expect(shared.code).toBe('session-ambiguous');
    expect(shared.matches.map((m) => m.session).sort()).toEqual(['abcdef12-aaaa', 'abcdef12-bbbb']);
    expect(shared.fix).toBe('Give more of the id.');
  });
});

describe('the live read', () => {
  it('sees what the sync has not read yet, and writes nothing', async () => {
    const { cc } = setup();
    put('claude-code', ID_A, ['0 start', '1 prompt first ask', '10 edit a.ts']);
    sync({ home, adapters: [cc], masker, log, projects, now: () => T0 + 1000 * MIN });
    append('claude-code', ID_A, ['20 prompt latest ask', '21 edit b.ts', '22 test 1 npm test']);
    const count = (): number => {
      const s = Store.open(home.index, { readOnly: true });
      try {
        return Number(s.db.prepare('SELECT count(*) AS n FROM events').get()?.['n']);
      } finally {
        s.close();
      }
    };
    const before = count();
    const p = chosen(await run([cc], {}, false));
    expect(count()).toBe(before);
    expect(p.coverage).toEqual({ liveRead: true, partial: false });
    expect(p.firstAsk).toBe('first ask');
    expect(p.latestAsk).toBe('latest ask');
    expect(p.files.map((f) => path.basename(f.path)).sort()).toEqual(['a.ts', 'b.ts']);
    expect(p.lastTest).toMatchObject({ cmd: 'npm test', exit: 1 });
    expect(p.lastAt).toBe(T0 + 22 * MIN);
  });

  it('says so when more was unread than it takes', async () => {
    const { cc } = setup();
    put('claude-code', ID_A, ['0 start', '1 prompt first ask']);
    sync({ home, adapters: [cc], masker, log, projects, now: () => T0 + 1000 * MIN });
    append(
      'claude-code',
      ID_A,
      Array.from({ length: 200 }, (_, i) => `${String(30 + i)} reply filler ${String(i)}`),
    );
    const p = chosen(await run([cc], { liveReadCap: 300 }, false));
    expect(p.coverage).toEqual({ liveRead: true, partial: true });
  });

  it('never shows a session whose unsynced prompt puts it off the record', async () => {
    const { cc } = setup();
    put('claude-code', ID_A, ['0 start', '1 prompt before', '10 reply a']);
    sync({ home, adapters: [cc], masker, log, projects, now: () => T0 + 1000 * MIN });
    append('claude-code', ID_A, ['20 prompt [off-record] keep this out', '21 reply secret plans']);
    expect((await run([cc], {}, false)).status).toBe('none');
    // Not by an explicit id either.
    await expect(run([cc], { session: ID_A }, false)).rejects.toMatchObject({
      code: 'session-unknown',
    });
  });

  it('masks what it reads', async () => {
    const { cc } = setup();
    const secret = ['AKIA', 'IOSFODNN7', 'EXAMPLE'].join('');
    expect(masker.mask(secret)).not.toBe(secret);
    put('claude-code', ID_A, ['0 start', '1 prompt first']);
    sync({ home, adapters: [cc], masker, log, projects, now: () => T0 + 1000 * MIN });
    append('claude-code', ID_A, [`20 prompt use ${secret} for the upload`]);
    const p = chosen(await run([cc], {}, false));
    expect(JSON.stringify(p)).not.toContain(secret);
    expect(p.latestAsk).toContain('use ');
  });
});

describe('git in the packet', () => {
  it('asks git in the session folder, and masks what it says', async () => {
    const { cc } = setup();
    const secret = ['AKIA', 'IOSFODNN7', 'EXAMPLE'].join('');
    put('claude-code', ID_A, ['0 start', '1 prompt one', '10 reply a']);
    const calls: string[][] = [];
    const git: AsyncGit = (cwd, args) => {
      calls.push([cwd, ...args]);
      if (args[0] === 'status') return Promise.resolve(` M src/a.ts\0?? ${secret}.txt\0`);
      const sha = 'a'.repeat(40);
      return Promise.resolve(
        `${sha}\u001f${String(Math.floor((T0 + 5 * MIN) / 1000))}\u001ffix ${secret}\0`,
      );
    };
    const p = chosen(await run([cc], { git }));
    expect(calls.map((c) => c[1])).toEqual(expect.arrayContaining(['status', 'log']));
    expect(calls.every((c) => c[0] === work)).toBe(true);
    expect(p.uncommitted?.map((u) => u.status)).toEqual([' M', '??']);
    expect(p.commits).toHaveLength(1);
    expect(JSON.stringify(p)).not.toContain(secret);
  });

  it('uses git work started earlier for the asking folder, and runs nothing else', async () => {
    const { cc } = setup();
    put('claude-code', ID_A, ['0 start', '1 prompt one', '10 reply a']);
    const calls: string[][] = [];
    const sha = 'a'.repeat(40);
    const git: AsyncGit = (cwd, args) => {
      calls.push([cwd, ...args]);
      if (args[0] === 'status') return Promise.resolve(' M src/a.ts\0');
      const at = String(Math.floor((T0 + 5 * MIN) / 1000));
      return Promise.resolve(`${sha}\u001f${at}\u001ffix it\0`);
    };
    const prefetch = new GitPrefetch(work, git, () => Promise.resolve(null));
    expect(calls.map((c) => c[1])).toEqual(['status', 'log']);
    sync({ home, adapters: [cc], masker, log, projects, now: () => T0 + 1000 * MIN });
    const p = chosen(
      await buildHandoff({
        home,
        adapters: [cc],
        masker,
        cwd: work,
        now: () => T0 + 1000 * MIN,
        projects,
        prefetch,
      }),
    );
    // Two calls were made, both before the handoff was asked for; it asked for no more.
    expect(calls).toHaveLength(2);
    expect(p.uncommitted).toEqual([{ path: 'src/a.ts', status: ' M' }]);
    expect(p.commits?.map((c) => c.subject)).toEqual(['fix it']);
  });

  it('is "not available" when git fails, or the folder is gone', async () => {
    const { cc } = setup();
    put('claude-code', ID_A, ['0 start', '1 prompt one']);
    const failed = chosen(await run([cc]));
    expect(failed.uncommitted).toBeNull();
    expect(failed.commits).toBeNull();
    rmSync(work, { recursive: true, force: true });
    const git: AsyncGit = () => Promise.reject(new Error('must not be called'));
    const gone = chosen(await run([cc], { git }, false));
    expect(gone.uncommitted).toBeNull();
  });
});
