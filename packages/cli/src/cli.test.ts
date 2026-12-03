import {
  acquireLock,
  ensureHome,
  homeAt,
  journalFile,
  SCHEMA_VERSION,
  Store,
} from '@relaybook/core';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { VERSION } from '@relaybook/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseAcl, checkAcl, checkIndex, checkModes, checkNode } from './doctor.ts';
import { parseAsof, parseSince, projectLabel, shortSession } from './format.ts';
import type { Io } from './io.ts';
import { EXIT, printable, styleFor } from './io.ts';
import { createContext } from './context.ts';
import { main } from './main.ts';

const FIXTURE = path.join(import.meta.dirname, '../../adapters/fixtures/claude-code/2.1.318');
const BIN = path.join(import.meta.dirname, 'bin.ts');
const MAIN = '5959ae9d-0375-4871-b06c-8bbf10932000';

let root: string;
let env: NodeJS.ProcessEnv;
beforeAll(() => {
  root = mkdtempSync(path.join(tmpdir(), 'rb-cli-'));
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
});
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

interface Run {
  code: number;
  out: string;
  err: string;
}

/** The fixture session's working folder, as the project id search compares. */
const FIXTURE_CWD = 'C:\\work\\demo';

async function run(args: string[], over: Partial<Io> = {}): Promise<Run> {
  let out = '';
  let err = '';
  const io: Io = {
    out: (t) => (out += t),
    err: (t) => (err += t),
    env,
    cwd: root,
    tty: false,
    now: () => Date.UTC(2026, 10, 18),
    ...over,
  };
  const code = await main(args, io);
  return { code, out, err };
}

const json = (r: Run): Record<string, unknown> => JSON.parse(r.out) as Record<string, unknown>;

describe('relaybook, in process', () => {
  it('syncs the fixtures and reports per tool', async () => {
    const r = await run(['sync', '--json']);
    expect(r.code).toBe(EXIT.ok);
    expect(json(r)).toMatchObject({
      tools: { 'claude-code': { files: 4, events: 52, dropped: 1, errors: 0 } },
    });
    const text = await run(['sync']);
    expect(text.out).toMatch(/^claude-code: 4 files, 0 changed, 0 new events/);
  });

  it('searches this project by default, and every project with --all', async () => {
    const here = await run(['search', 'calc'], { cwd: FIXTURE_CWD });
    expect(here.code).toBe(EXIT.ok);
    expect(here.out).toContain('edited calc.js; ran 3 commands; 1 failed');
    const elsewhere = await run(['search', 'calc']);
    expect(elsewhere.out).toContain('No records found. Add --all to search every project.');
    const all = json(await run(['search', 'calc', '--all', '--json', '--limit', '1']));
    expect(all).toMatchObject({ scope: 'all', direct: true, terms: ['calc'] });
    expect(all['hits']).toHaveLength(1);
  });

  it('says when nothing has the rare words', async () => {
    const r = await run(['search', 'zeppelin', 'calc', '--all']);
    expect(r.out.split('\n')[0]).toBe('No direct match: nothing in any project has "zeppelin".');
  });

  it('filters by tool, since and asof', async () => {
    const hits = async (...a: string[]): Promise<number> =>
      (json(await run(['search', 'calc', '--all', '--json', ...a]))['hits'] as unknown[]).length;
    expect(await hits('--tool', 'claude-code')).toBe(3);
    expect(await hits('--tool', 'codex')).toBe(0);
    expect(await hits('--since', '2d')).toBe(3);
    expect(await hits('--since', '2026-11-18')).toBe(0);
    expect(await hits('--asof', '2026-11-16')).toBe(0);
    expect(await hits('--asof', '2026-11-17')).toBe(3);
  });

  it('shows status and rebuilds', async () => {
    const s = json(await run(['status', '--json']));
    expect(s).toMatchObject({ journal: { sessions: 3 }, index: { sessions: 3 }, errorsLastDay: 0 });
    const r = await run(['rebuild']);
    expect(r.out).toMatch(/^Rebuilt the index from the journal: 52 events in \d+ ms\.\n$/);
  });

  it('reads no tool folder outside the test folder', () => {
    const ctx = createContext({
      out: () => undefined,
      err: () => undefined,
      env,
      cwd: root,
      tty: false,
      now: () => 0,
    });
    const adapters = ctx.adapters();
    expect(adapters.map((a) => a.tool).sort()).toEqual(['claude-code', 'codex']);
    for (const a of adapters)
      for (const f of a.discover())
        expect(path.relative(root, f.path).startsWith('..')).toBe(false);
  });

  it('runs every doctor check', async () => {
    const d = json(await run(['doctor', '--json']));
    const names = (d['checks'] as { name: string }[]).map((c) => c.name);
    expect(names).toEqual([
      'node',
      'sqlite',
      'permissions',
      'lock',
      'reviews',
      'journal',
      'cursors',
      'index',
      'spool',
      'hooks',
      'connect backups',
      'connect claude-code',
      'connect codex',
      'rules',
      'rules writes',
    ]);
  });

  it('refuses a second writer with the busy exit code', async () => {
    const lock = acquireLock(homeAt(path.join(root, 'home')).lock);
    try {
      const r = await run(['sync']);
      expect(r.code).toBe(EXIT.busy);
      expect(r.err).toContain('Another Relaybook command is writing');
      expect(r.err).toContain('Fix: ');
    } finally {
      lock.release();
    }
  });

  it('explains usage errors with a fix line', async () => {
    for (const args of [
      ['bogus'],
      ['search'],
      ['search', 'x', '--limit', '0'],
      ['sync', '--nope'],
    ]) {
      const r = await run(args);
      expect(r.code, args.join(' ')).toBe(EXIT.usage);
      expect(r.err).toMatch(/^relaybook: .+\n {2}Fix: .+\n$/);
    }
    expect((await run([])).code).toBe(EXIT.usage);
    expect((await run(['--help'])).out).toContain('Usage: relaybook <command>');
    expect((await run(['search', '--help'])).code).toBe(EXIT.ok);
    expect((await run(['--version'])).out).toBe(`${VERSION}\n`);
    const j = json(await run(['search', 'x', '--asof', 'yesterday', '--json']));
    expect(j).toMatchObject({ error: { code: 'usage' } });
  });

  it.each([
    ['status', '--help'],
    ['review', '--help'],
    ['rules', '--help'],
  ])('%s %s lines its descriptions up in one column', async (...args) => {
    const r = await run(args);
    expect(r.code).toBe(EXIT.ok);
    const columns = new Map<number, string[]>();
    for (const line of r.out.split('\n')) {
      // A command or option row ("  name <arg>   Text", "      --flag   Text"), or the
      // continuation of one's description.
      const row = /^( {2}\S.*?| {6}-\S.*?) {2,}\S/.exec(line);
      const cont = /^( {10,})\S/.exec(line);
      const at = row !== null ? row[0].length - 1 : cont !== null ? (cont[1] ?? '').length : -1;
      if (at < 0) continue;
      columns.set(at, [...(columns.get(at) ?? []), line]);
    }
    expect(columns.size, JSON.stringify([...columns], null, 1)).toBe(1);
  });

  it('reports a missing index and a bad config with a fix', async () => {
    const empty = { ...env, RELAYBOOK_HOME: path.join(root, 'empty') };
    const r = await run(['search', 'x'], { env: empty });
    expect(r.code).toBe(EXIT.error);
    expect(r.err).toContain('Run `relaybook sync`');
    const broken = path.join(root, 'broken');
    mkdirSync(broken);
    writeFileSync(path.join(broken, 'config.json'), '{ not json');
    const c = await run(['status'], { env: { ...env, RELAYBOOK_HOME: broken } });
    expect(c.code).toBe(EXIT.error);
    expect(c.err).toContain('not valid JSON');
    const rel = await run(['status'], { env: { ...env, RELAYBOOK_HOME: 'relative' } });
    expect(rel.err).toContain('absolute path');
  });

  it("hides an unexpected error's message", async () => {
    const home = homeAt(path.join(root, 'home'));
    const store = Store.open(home.index);
    store.db.exec('DROP TABLE passages_vocab');
    store.close();
    const r = await run(['search', 'calc', '--all']);
    expect(r.code).toBe(EXIT.error);
    expect(r.err).toMatch(/^relaybook: something went wrong \(\w+\)\./);
    expect((await run(['rebuild'])).code).toBe(EXIT.ok);
  });
});

describe('relaybook, as a child process', () => {
  const spawn = (args: string[], extra: NodeJS.ProcessEnv = {}) =>
    spawnSync(process.execPath, ['--conditions=source', BIN, ...args], {
      env: { ...env, ...extra },
      cwd: root,
      encoding: 'utf8',
      timeout: 60_000,
    });

  it('prints JSON on stdout and nothing on stderr', () => {
    const r = spawn(['status', '--json']);
    expect(r.status).toBe(0);
    expect(r.stderr).toBe('');
    expect(() => JSON.parse(r.stdout) as unknown).not.toThrow();
  });

  it('exits with the documented codes and no colour under NO_COLOR', () => {
    expect(spawn(['bogus']).status).toBe(EXIT.usage);
    const s = spawn(['search', 'calc', '--all']);
    expect(s.status).toBe(EXIT.ok);
    expect(s.stdout).toContain(MAIN.slice(0, 8));
    // eslint-disable-next-line no-control-regex
    expect(s.stdout).not.toMatch(/\u001b\[/);
  });
});

describe('formatting', () => {
  const now = Date.UTC(2026, 10, 18, 12);
  it('reads --since and --asof', () => {
    expect(parseSince('12h', now)).toBe(now - 12 * 3_600_000);
    expect(parseSince('2w', now)).toBe(now - 14 * 86_400_000);
    expect(parseSince('2026-10-01', now)).toBe(Date.UTC(2026, 9, 1));
    expect(parseSince('2026-10-01T10:00:00Z', now)).toBe(Date.UTC(2026, 9, 1, 10));
    expect(parseAsof('2026-10-01')).toBe(Date.UTC(2026, 9, 2) - 1);
    for (const bad of ['7 days', '2026-02-30', '2026-13-01', '', '10y'])
      expect(() => parseSince(bad, now), bad).toThrow(/doesn't understand/);
    expect(() => parseAsof('7d')).toThrow(/doesn't understand/);
  });

  it('shortens ids and labels projects', () => {
    expect(projectLabel('a'.repeat(40))).toBe('repo aaaaaaaa');
    expect(projectLabel('/work/x')).toBe('/work/x');
    expect(projectLabel(null)).toBe('(no project)');
    expect(shortSession(`${MAIN}.agent-1`)).toBe('5959ae9d (subagent)');
  });

  it('strips control characters and colours only a terminal', () => {
    expect(printable('a\u001b[31mb\u0007c\td')).toBe('a?[31mb?c\td');
    const io = { env: {}, tty: true } as unknown as Io;
    expect(styleFor(io).bold('x')).toBe('\u001b[1mx\u001b[22m');
    expect(styleFor({ ...io, env: { NO_COLOR: '1' } }).bold('x')).toBe('x');
    expect(styleFor({ ...io, tty: false }).bold('x')).toBe('x');
  });
});

describe('doctor checks', () => {
  it('compares the Node version', () => {
    expect(checkNode('24.15.0').level).toBe('ok');
    expect(checkNode('26.1.0').level).toBe('ok');
    expect(checkNode('24.14.9')).toMatchObject({
      level: 'fail',
      fix: 'Install Node 24.15.0 or later.',
    });
  });

  it('reads an ACL as SIDs and flags other accounts', () => {
    const out =
      'user S-1-5-21-1-2-3-1001\r\nAllow S-1-5-21-1-2-3-1001\r\nAllow S-1-5-18\r\nAllow S-1-5-32-544\r\n';
    expect(parseAcl(out)?.entries).toHaveLength(3);
    expect(parseAcl('nothing')).toBeNull();
    expect(checkAcl('C:\\x', () => parseAcl(out)).level).toBe('ok');
    const open = `${out}Allow S-1-1-0\r\nDeny S-1-5-7\r\n`;
    expect(checkAcl('C:\\x', () => parseAcl(open))).toMatchObject({
      level: 'warn',
      detail: 'Other accounts can open the data folder: Everyone.',
    });
    expect(checkAcl('C:\\x', () => null).level).toBe('warn');
  });

  describe('never prints an account id', () => {
    const ME = 'S-1-5-21-1004336348-1177238915-682003330-1001';
    const PEER = 'S-1-5-21-1004336348-1177238915-682003330-1002';
    const APP = 'S-1-15-3-1024-1065365936-1281604716-3511738428';
    const ID = /S-1-\d/;
    const acl = (...others: string[]): string =>
      [`user ${ME}`, `Allow ${ME}`, 'Allow S-1-5-18', ...others.map((o) => `Allow ${o}`)].join(
        '\r\n',
      );

    it('counts accounts that belong to one machine and names the ones that do not', () => {
      const c = checkAcl('C:\\x', () => parseAcl(acl(PEER, APP, 'S-1-1-0', 'S-1-5-11')));
      expect(c.level).toBe('warn');
      expect(c.detail).toBe(
        'Other accounts can open the data folder: Everyone, Authenticated Users, 2 other accounts.',
      );
      expect(`${c.detail} ${c.fix ?? ''}`).not.toMatch(ID);
    });

    it('says "1 other account" for one', () => {
      expect(checkAcl('C:\\x', () => parseAcl(acl(PEER))).detail).toBe(
        'Other accounts can open the data folder: 1 other account.',
      );
    });

    it('counts a repeated account once', () => {
      expect(checkAcl('C:\\x', () => parseAcl(acl(PEER, PEER))).detail).toBe(
        'Other accounts can open the data folder: 1 other account.',
      );
    });

    it('says nothing about ids when the folder is closed or cannot be read', () => {
      expect(checkAcl('C:\\x', () => parseAcl(acl())).detail).not.toMatch(ID);
      expect(checkAcl('C:\\x', () => null).detail).not.toMatch(ID);
    });

    // The real check, on a temp folder that other accounts can usually open on Windows. The text
    // and --json both come from the same check lines, so both are searched.
    it.runIf(process.platform === 'win32')(
      'keeps ids out of doctor and doctor --json',
      async () => {
        const text = await run(['doctor']);
        const data = await run(['doctor', '--json']);
        expect(text.out).toContain('permissions');
        expect(text.out).not.toMatch(ID);
        expect(data.out).not.toMatch(ID);
      },
    );
  });

  it('flags an index its last writer left unfinished, or one with journal files gone', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'rb-doc-'));
    try {
      const home = homeAt(dir);
      ensureHome(home);
      const file = journalFile(home.journal, 'manual', 's1');
      mkdirSync(path.dirname(file), { recursive: true });
      const line = {
        v: 1,
        id: 'a'.repeat(32),
        kind: 'prompt',
        tool: 'manual',
        session: 's1',
        project: null,
        at: 1,
        maskVersion: 1,
        text: 'hello',
      };
      writeFileSync(
        file,
        `${JSON.stringify(line)}
`,
      );
      const store = Store.open(home.index);
      store.catchUp(home.journal);
      store.setMeta('clean', '1');
      store.close();
      expect(checkIndex(home).level).toBe('ok');

      const s = Store.open(home.index);
      s.setMeta('clean', '0');
      s.close();
      expect(checkIndex(home)).toMatchObject({
        level: 'warn',
        detail: `Schema ${String(SCHEMA_VERSION)}; the last writer stopped before it finished.`,
        fix: 'Run `relaybook rebuild`.',
      });

      const t = Store.open(home.index);
      t.setMeta('clean', '1');
      t.close();
      rmSync(file);
      expect(checkIndex(home)).toMatchObject({
        level: 'warn',
        detail: `Schema ${String(SCHEMA_VERSION)}; it holds 1 session(s) whose journal file is gone.`,
        fix: 'Run `relaybook rebuild`.',
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')('flags group or other permission bits', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'rb-modes-'));
    try {
      expect(checkModes(dir).level).toBe('ok');
      writeFileSync(path.join(dir, 'open.txt'), 'x', { mode: 0o644 });
      expect(checkModes(dir)).toMatchObject({ level: 'fail' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
