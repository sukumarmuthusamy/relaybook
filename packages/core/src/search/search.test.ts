import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RelayEvent } from '../events.ts';
import { Store } from '../store/store.ts';
import { SessionBuilder } from '../test-support/events.ts';
import { fileHistory, MAX_FILE_ROWS, recentSessions } from './file.ts';
import { allOf, anyOf, inFiles, MAX_TERMS, phrase, terms } from './query.ts';
import { readPassage, RRF_K, search } from './search.ts';

describe('query', () => {
  it('splits terms like the unicode61 tokenizer with diacritics removed', () => {
    expect(terms('Fix the café_menu in calc.js!')).toEqual([
      'fix',
      'the',
      'cafe',
      'menu',
      'in',
      'calc',
      'js',
    ]);
    expect(terms('a a A')).toEqual(['a']);
    expect(terms('  ')).toEqual([]);
    expect(
      terms(
        'x '
          .repeat(40)
          .split(' ')
          .map((_, i) => `w${String(i)}`)
          .join(' '),
      ),
    ).toHaveLength(MAX_TERMS);
  });

  it('quotes every term, so typed FTS5 syntax is only words', () => {
    const ts = terms('NEAR(a b) OR "c" * ^d -e:f');
    expect(allOf(ts)).toBe('"near" "a" "b" "or" "c" "d" "e" "f"');
    expect(anyOf(['a', 'b'])).toBe('"a" OR "b"');
    expect(phrase(['a', 'b'])).toBe('"a b"');
    expect(inFiles(['calc'])).toBe('files : ("calc")');
  });
});

let dir: string;
let store: Store;
const DAY = 86_400_000;
const T0 = Date.UTC(2026, 9, 1);

beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'rb-search-'));
  // Keys are case-sensitive as on Linux; the Windows case has its own test.
  store = Store.open(path.join(dir, 'index.db'), { platform: 'linux' });
  const a = new SessionBuilder('sess-a', { project: 'proj-a', at: T0 })
    .start()
    .prompt('add a calc module with an add function')
    .reply('I wrote calc.js and a test for it.')
    .call('Write', 'wrote calc.js')
    .edit('/work/a/src/calc.js', 'create')
    .cmd('node src/calc.js')
    .cmd('node --test src/calc.test.js', true)
    .call('Bash', 'ran node --test src/calc.test.js (failed)');
  const b = new SessionBuilder('sess-b', { project: 'proj-a', at: T0 + 10 * DAY })
    .start()
    .prompt('the parser drops unicode quotes')
    .reply('Fixed the quote handling in parser.ts.')
    .edit('/work/a/src/parser.ts');
  const c = new SessionBuilder('sess-c', { project: 'proj-b', tool: 'manual', at: T0 + 20 * DAY })
    .start()
    .prompt('rename the add function in calc')
    .reply('Renamed it to sum.')
    .edit('/work/b/lib/Calc.js');
  const noise = new SessionBuilder('sess-n', { project: 'proj-a', at: T0 + 5 * DAY }).start();
  for (let i = 0; i < 30; i++)
    noise.prompt(`routine change number ${String(i)} to the build`).reply('done');
  store.indexEvents([...a.events, ...b.events, ...c.events, ...noise.events]);
});
afterAll(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

/**
 * One session with one prompt per passage: for each [project, count, text], `count`
 * prompts "text 0", "text 1" and so on, each a millisecond after the one before.
 */
function prompts(groups: readonly (readonly [string, number, string])[]): RelayEvent[] {
  const out: RelayEvent[] = [];
  let i = 0;
  for (const [project, count, text] of groups)
    for (let n = 0; n < count; n++, i++)
      out.push(
        ...new SessionBuilder(`s${String(i)}`, { project, at: T0 + i })
          .start()
          .prompt(`${text} ${String(n)}`).events,
      );
  return out;
}

describe('search', () => {
  it('stays in the current project by default', () => {
    const r = search(store, 'add function', { project: 'proj-a' });
    expect(r.hits.map((h) => h.session)).toEqual(['sess-a']);
    expect(r.direct).toBe(true);
    const hit = r.hits[0];
    expect(hit).toMatchObject({
      tool: 'claude-code',
      project: 'proj-a',
      prompt: 'add a calc module with an add function',
      did: 'edited calc.js; ran 2 commands, 1 test; 1 failed',
    });
    expect(hit?.snippet).toContain('«add»');
    expect(hit?.lanes).toEqual(expect.arrayContaining(['all', 'any', 'phrase', 'recent']));
  });

  it('searches every project on request, boosting the current one', () => {
    const r = search(store, 'add function calc', { project: 'proj-a', allProjects: true });
    expect(r.hits.map((h) => h.session)).toEqual(['sess-a', 'sess-c']);
    expect(r.hits[0]?.lanes).toContain('project');
    const other = search(store, 'add function calc', { project: 'proj-b', allProjects: true });
    expect(other.hits[0]?.session).toBe('sess-c');
  });

  it('ranks newest first when a lane could match more passages than it scores', () => {
    const r = search(store, 'routine', { project: 'proj-a', rankLimit: 5 });
    // First in the all lane and in the recent lane: the newest noise passage.
    expect(r.hits[0]?.prompt).toBe('routine change number 29 to the build');
    expect(r.hits[0]?.score).toBeCloseTo(2 / (RRF_K + 1));
    expect(r.hits).toHaveLength(10);
  });

  it('ranks by relevance when the terms are common but few passages match', () => {
    const d = mkdtempSync(path.join(tmpdir(), 'rb-rank-'));
    const s = Store.open(path.join(d, 'index.db'));
    try {
      // "alpha" and "beta" are each in more passages than the rank limit, but only 11
      // have both. The oldest has them ten times; the newer ten have them once.
      const strong = Array.from({ length: 10 }, () => 'alpha beta').join(' ');
      s.indexEvents([
        ...new SessionBuilder('old', { project: 'proj-a', at: T0 }).start().prompt(strong).events,
        ...prompts([
          ['proj-a', 10, 'alpha beta once'],
          ['proj-a', 20, 'alpha only'],
          ['proj-a', 20, 'beta only'],
        ]),
      ]);
      const r = search(s, 'alpha beta', { project: 'proj-a', rankLimit: 15, limit: 3 });
      expect(r.hits[0]?.session).toBe('old');
      expect(r.hits[0]?.lanes).toEqual(expect.arrayContaining(['all', 'phrase']));
    } finally {
      s.close();
      rmSync(d, { recursive: true, force: true });
    }
  });

  it('ranks by relevance when a filter leaves few matches', () => {
    const d = mkdtempSync(path.join(tmpdir(), 'rb-rank-'));
    const s = Store.open(path.join(d, 'index.db'));
    try {
      const at = (n: number): { project: string; tool: 'manual'; at: number } => ({
        project: 'proj-a',
        tool: 'manual',
        at: T0 + n,
      });
      s.indexEvents([
        ...new SessionBuilder('old', at(0)).start().prompt('gamma gamma gamma gamma').events,
        ...new SessionBuilder('new', at(1)).start().prompt('gamma and other words here').events,
        ...prompts([['proj-a', 20, 'gamma']]),
      ]);
      const r = search(s, 'gamma', { allProjects: true, tool: 'manual', rankLimit: 5 });
      // First in the all lane by relevance, second in the recent lane. Ranked newest
      // first, it would be second in both.
      const old = r.hits.find((h) => h.session === 'old');
      expect(old?.score).toBeCloseTo(1 / (RRF_K + 1) + 1 / (RRF_K + 2), 6);
      expect(r.hits.map((h) => h.session).sort()).toEqual(['new', 'old']);
    } finally {
      s.close();
      rmSync(d, { recursive: true, force: true });
    }
  });

  it('keeps a project whose id is a path to that project', () => {
    const d = mkdtempSync(path.join(tmpdir(), 'rb-scope-'));
    const s = Store.open(path.join(d, 'index.db'));
    try {
      const near = ['C:\\work\\x y', 'C:\\work\\x', '/work/x y'];
      s.indexEvents(
        near.flatMap(
          (p, i) =>
            new SessionBuilder(`s${String(i)}`, { project: p }).start().prompt('zebra').events,
        ),
      );
      for (const [i, p] of near.entries())
        expect(search(s, 'zebra', { project: p }).hits.map((h) => h.session)).toEqual([
          `s${String(i)}`,
        ]);
      expect(search(s, 'zebra', { project: null }).hits).toEqual([]);
    } finally {
      s.close();
      rmSync(d, { recursive: true, force: true });
    }
  });

  it('keeps a common word when it is the only query word in the project', () => {
    const d = mkdtempSync(path.join(tmpdir(), 'rb-common-'));
    const s = Store.open(path.join(d, 'index.db'));
    try {
      // 40 passages: "react" is in 27 of them (more than 20%), "zustand" in 4, and
      // proj-b has only "react".
      s.indexEvents(
        prompts([
          ['proj-a', 21, 'react screen'],
          ['proj-a', 4, 'react zustand store'],
          ['proj-a', 13, 'build step'],
          ['proj-b', 2, 'react form'],
        ]),
      );
      const r = search(s, 'react zustand', { project: 'proj-b' });
      expect(r.hits.map((h) => h.prompt).sort()).toEqual(['react form 0', 'react form 1']);
    } finally {
      s.close();
      rmSync(d, { recursive: true, force: true });
    }
  });

  it('names a common word that nothing in the project has', () => {
    const d = mkdtempSync(path.join(tmpdir(), 'rb-direct-'));
    const s = Store.open(path.join(d, 'index.db'));
    try {
      // "token" is in 10 of 41 passages, all in proj-a; proj-b has only "parser".
      s.indexEvents(
        prompts([
          ['proj-a', 10, 'token refresh'],
          ['proj-a', 30, 'build step'],
          ['proj-b', 1, 'parser fix'],
        ]),
      );
      const r = search(s, 'token parser', { project: 'proj-b' });
      expect(r).toMatchObject({ direct: false, missing: ['token'] });
      expect(r.hits.map((h) => h.prompt)).toEqual(['parser fix 0']);
      // In every project, "token" is somewhere and common, so the rare word decides.
      expect(search(s, 'token parser', { allProjects: true })).toMatchObject({
        direct: true,
        missing: [],
      });
    } finally {
      s.close();
      rmSync(d, { recursive: true, force: true });
    }
  });

  it('is not a direct match when common words are never together', () => {
    const d = mkdtempSync(path.join(tmpdir(), 'rb-direct-'));
    const s = Store.open(path.join(d, 'index.db'));
    try {
      s.indexEvents(
        prompts([
          ['proj-a', 10, 'alpha one'],
          ['proj-a', 10, 'beta two'],
        ]),
      );
      expect(search(s, 'alpha beta', { project: 'proj-a' })).toMatchObject({
        direct: false,
        missing: [],
      });
      expect(search(s, 'alpha one', { project: 'proj-a' }).direct).toBe(true);
    } finally {
      s.close();
      rmSync(d, { recursive: true, force: true });
    }
  });

  it('matches edited file paths', () => {
    const r = search(store, 'parser.ts', { project: 'proj-a' });
    expect(r.hits[0]?.session).toBe('sess-b');
    expect(r.hits[0]?.lanes).toContain('files');
  });

  it('filters by tool, since and asof', () => {
    const all = { allProjects: true } as const;
    expect(search(store, 'calc', { ...all, tool: 'manual' }).hits.map((h) => h.session)).toEqual([
      'sess-c',
    ]);
    expect(
      search(store, 'calc', { ...all, since: T0 + 15 * DAY }).hits.map((h) => h.session),
    ).toEqual(['sess-c']);
    expect(search(store, 'calc', { ...all, asof: T0 + DAY }).hits.map((h) => h.session)).toEqual([
      'sess-a',
    ]);
    expect(search(store, 'calc', { project: null }).hits).toEqual([]);
  });

  it('says when nothing has the rare terms', () => {
    const r = search(store, 'routine change zeppelin', { project: 'proj-a' });
    expect(r.direct).toBe(false);
    expect(r.missing).toEqual(['zeppelin']);
    // Partial matches are still listed after the notice.
    expect(r.hits.length).toBeGreaterThan(0);
    const together = search(store, 'parser module', { project: 'proj-a' });
    expect(together.missing).toEqual([]);
    expect(together.direct).toBe(false);
    expect(search(store, '!!!').hits).toEqual([]);
  });

  it('caps the result count and ranks the newest first on ties', () => {
    const r = search(store, 'routine', { project: 'proj-a', limit: 5 });
    expect(r.hits).toHaveLength(5);
    expect(search(store, 'routine', { limit: 500 }).hits.length).toBeLessThanOrEqual(50);
    expect(search(store, 'routine', { limit: 0 }).hits).toHaveLength(1);
  });

  it('reads a passage in full, and refuses a bad ref', () => {
    const ref = search(store, 'add function', { project: 'proj-a' }).hits[0]?.ref ?? '';
    const p = readPassage(store, ref);
    expect(p?.events.map((e) => e.kind)).toEqual([
      'prompt',
      'reply',
      'tool.call',
      'file.edit',
      'command',
      'command',
      'tool.call',
    ]);
    expect(p?.did).toBe('edited calc.js; ran 2 commands, 1 test; 1 failed');
    expect(readPassage(store, 'nope')).toBeNull();
    expect(readPassage(store, '0'.repeat(32))).toBeNull();
  });
});

describe('fileHistory', () => {
  it('finds a file by its full path or an ending', () => {
    const full = fileHistory(store, '/work/a/src/calc.js', { platform: 'linux' });
    expect(full.edits).toHaveLength(1);
    expect(full.edits[0]).toMatchObject({ session: 'sess-a', op: 'create' });
    expect(full.edits[0]?.ref).toMatch(/^[0-9a-f]{32}$/);
    expect(full.commands.map((c) => c.cmd)).toEqual(['node src/calc.js']);
    expect(fileHistory(store, 'src/calc.js', { platform: 'linux' }).edits).toHaveLength(1);
    expect(
      fileHistory(store, 'calc.js', { platform: 'linux' }).sessions.map((s) => s.session),
    ).toEqual(['sess-a']);
    expect(fileHistory(store, 'CALC.JS', { platform: 'linux' }).paths).toEqual([]);
  });

  it('ignores case and separator style where the file system does', () => {
    const win = Store.open(':memory:', { platform: 'win32' });
    const stored = 'C:\\Work\\A\\Calc.js';
    win.indexEvents(new SessionBuilder('w').prompt('edit').edit(stored).events);
    for (const q of ['c:\\work\\a\\calc.js', 'CALC.JS', 'a/calc.js', 'A\\Calc.js'])
      expect(fileHistory(win, q, { platform: 'win32' }).paths).toEqual([stored]);
    expect(fileHistory(win, 'b/calc.js', { platform: 'win32' }).paths).toEqual([]);
    win.close();
  });

  it('keeps to the current project unless asked', () => {
    expect(
      fileHistory(store, 'Calc.js', { project: 'proj-a', platform: 'linux' }).edits.every(
        (e) => e.project === 'proj-a',
      ),
    ).toBe(true);
    expect(fileHistory(store, 'Calc.js', { project: null, platform: 'linux' }).edits).toEqual([]);
    expect(
      fileHistory(store, 'lib/Calc.js', { allProjects: true, platform: 'linux' }).edits,
    ).toHaveLength(1);
  });

  it('treats wildcard characters in a path as text', () => {
    expect(fileHistory(store, '%', { allProjects: true, platform: 'linux' }).edits).toEqual([]);
    expect(fileHistory(store, '_alc.js', { allProjects: true, platform: 'linux' }).edits).toEqual(
      [],
    );
  });

  it('lists recent sessions', () => {
    expect(recentSessions(store, 2).map((s) => s.session)).toEqual(['sess-c', 'sess-b']);
  });
});

describe('a since window', () => {
  it('gives the same results with and without the rowid bound, whatever order passages were added in', () => {
    const d = mkdtempSync(path.join(tmpdir(), 'rb-since-'));
    const s = Store.open(path.join(d, 'index.db'), { platform: 'linux' });
    try {
      // Sessions are indexed out of time order, so rowids don't follow time.
      const days = [40, 3, 25, 0, 60, 12, 7, 33];
      days.forEach((day, i) => {
        const b = new SessionBuilder(`sess-${String(i)}`, {
          project: 'proj-a',
          at: T0 + day * DAY,
        }).start();
        for (let k = 0; k < 6; k++)
          b.prompt(`common word number ${String(k)} item${String(i)}`)
            .reply('ok')
            .edit(`/work/a/f${String(i)}.ts`);
        s.indexEvents(b.events);
      });
      for (const since of [
        T0 - DAY,
        T0 + DAY,
        T0 + 10 * DAY,
        T0 + 30 * DAY,
        T0 + 59 * DAY,
        T0 + 100 * DAY,
      ]) {
        for (const q of ['common', 'common item3', 'item6', 'nothing']) {
          const o = { allProjects: true, since, limit: 50 };
          const bounded = search(s, q, o);
          // A cap of 0 turns the bound off: the window is always "too big".
          const plain = search(s, q, { ...o, windowCap: 0 });
          expect(bounded).toEqual(plain);
          for (const h of bounded.hits) expect(h.lastAt).toBeGreaterThanOrEqual(since);
        }
      }
      // The window really holds something and something is left out, so the above means it.
      const some = search(s, 'common', { allProjects: true, since: T0 + 10 * DAY, limit: 50 });
      expect(some.hits.length).toBeGreaterThan(0);
      expect(some.hits.length).toBeLessThan(
        search(s, 'common', { allProjects: true, limit: 50 }).hits.length,
      );
      expect(search(s, 'common', { allProjects: true, since: T0 + 1000 * DAY }).hits).toEqual([]);
    } finally {
      s.close();
      rmSync(d, { recursive: true, force: true });
    }
  });
});

describe('fileHistory command cap', () => {
  it('keeps the newest commands, across sessions, and never goes over the cap', () => {
    const d = mkdtempSync(path.join(tmpdir(), 'rb-filecap-'));
    const s = Store.open(path.join(d, 'index.db'), { platform: 'linux' });
    try {
      // Three sessions edit one file and run 120 commands each that name it.
      const sessions = [0, 1, 2].map((i) => {
        const b = new SessionBuilder(`cap-${String(i)}`, {
          project: 'proj-a',
          at: T0 + i * DAY,
        }).start();
        b.edit('/work/a/capped.ts');
        for (let k = 0; k < 120; k++) b.cmd(`node capped.ts ${String(k)}`);
        return b;
      });
      s.indexEvents(sessions.flatMap((b) => b.events));
      const h = fileHistory(s, 'capped.ts', { platform: 'linux' });
      expect(h.commands).toHaveLength(MAX_FILE_ROWS);
      // Newest first, and the newest session's commands are all in: 120 of 200.
      const times = h.commands.map((c) => c.at);
      expect(times).toEqual([...times].sort((a, b) => b - a));
      expect(h.commands.filter((c) => c.session === 'cap-2')).toHaveLength(120);
      expect(h.commands.filter((c) => c.session === 'cap-1')).toHaveLength(80);
      expect(h.commands.some((c) => c.session === 'cap-0')).toBe(false);
      // Within a session, the last commands are the ones kept.
      expect(h.commands.filter((c) => c.session === 'cap-1').map((c) => c.cmd)).toContain(
        'node capped.ts 119',
      );
    } finally {
      s.close();
      rmSync(d, { recursive: true, force: true });
    }
  });
});
