import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Adapter, ParseContext, SourceFile } from './adapter.ts';
import type { Line } from './cursors.ts';
import { eventId } from './events.ts';
import type { Home } from './home.ts';
import { homeAt } from './home.ts';
import { readJournalFile } from './journal.ts';
import { Logger } from './log.ts';
import { Masker } from './mask/masker.ts';
import { ProjectResolver } from './project.ts';
import type { SpoolLine } from './spool.ts';
import {
  formatSpoolLine,
  parseSpoolLine,
  SPOOL_MAX_BYTES,
  SPOOL_QUARANTINE_KEEP,
  spoolFile,
} from './spool.ts';
import { Store } from './store/store.ts';
import { sync } from './sync.ts';

let root: string;
let home: Home;
let masker: Masker;
let log: Logger;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'rb-spool-'));
  home = homeAt(path.join(root, 'home'));
  masker = new Masker();
  log = new Logger({ dir: home.logs, maxBytes: 100_000, keep: 1, mask: (t) => masker.mask(t) });
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const NOW = Date.UTC(2026, 10, 17, 12);
const line = (o: Partial<SpoolLine> = {}): SpoolLine => ({
  v: 1,
  tool: 'manual',
  session: 's1',
  at: NOW - 1_000,
  kind: 'stop',
  reason: 'done',
  detail: null,
  source: 'hook:Stop',
  ...o,
});

function oneSession(session: string, file: string): Adapter {
  const files: SourceFile[] = [{ path: file, session, parent: null }];
  return {
    tool: 'manual',
    discover: () => files,
    parse(lines: readonly Line[], ctx: ParseContext) {
      return {
        events: lines.map((l) => ({
          v: 1 as const,
          id: eventId('manual', ctx.session, l.offset, 0),
          session: ctx.session,
          tool: 'manual' as const,
          project: ctx.project('/work/x'),
          at: NOW - 60_000,
          maskVersion: 0,
          kind: 'prompt' as const,
          text: l.text,
        })),
        holdFrom: null,
        bad: 0,
        skipped: 0,
        unknown: 0,
      };
    },
  };
}

const projects = new ProjectResolver(() => null);

function put(l: string): void {
  mkdirSync(home.spool, { recursive: true });
  appendFileSync(spoolFile(home, 'manual'), `${l}\n`);
}

function stops(session: string): { reason: string; source: string | null; at: number }[] {
  const r = readJournalFile(path.join(home.journal, 'manual', `${session}.jsonl`));
  const out: { reason: string; source: string | null; at: number }[] = [];
  for (const e of r.events)
    if (e.kind === 'stop') out.push({ reason: e.reason, source: e.source, at: e.at });
  return out;
}

describe('a spool line', () => {
  it('round-trips, and refuses anything that is not exactly ours', () => {
    const l = line({ reason: 'limit', detail: 'rate_limit', source: 'hook:StopFailure' });
    expect(parseSpoolLine(formatSpoolLine(l))).toEqual(l);
    const bad: unknown[] = [
      { ...l, v: 2 },
      { ...l, kind: 'start' },
      { ...l, tool: 'nope' },
      { ...l, session: '../x' },
      { ...l, session: '' },
      { ...l, session: 'a b' },
      { ...l, at: 0 },
      { ...l, at: 1.5 },
      { ...l, reason: 'rate limited' },
      { ...l, detail: 'Free text, with spaces' },
      { ...l, detail: 5 },
      { ...l, source: 'a b' },
      [],
      null,
      'text',
    ];
    for (const b of bad) expect(parseSpoolLine(JSON.stringify(b)), JSON.stringify(b)).toBeNull();
    expect(parseSpoolLine('{not json')).toBeNull();
    expect(parseSpoolLine('')).toBeNull();
    expect(parseSpoolLine(JSON.stringify({ ...l, detail: 'x'.repeat(2_000) }))).toBeNull();
  });
});

describe('sync takes the spool', () => {
  it('turns a line into a stop event, and the session reads as stopped', () => {
    const file = path.join(root, 's1.txt');
    writeFileSync(file, 'first ask\n');
    const adapter = oneSession('s1', file);
    put(formatSpoolLine(line({ reason: 'user', source: 'hook:SessionEnd' })));
    const r = sync({ home, adapters: [adapter], masker, log, projects, now: () => NOW });
    expect(r.spool).toEqual({ read: 1, added: 1, kept: 0, dropped: 0 });
    expect(stops('s1')).toEqual([{ reason: 'user', source: 'hook:SessionEnd', at: NOW - 1_000 }]);
    const store = Store.open(home.index, { readOnly: true });
    try {
      const row = store.db.prepare('SELECT stop_reason, stop_source FROM sessions').get();
      expect(row).toMatchObject({ stop_reason: 'user', stop_source: 'hook:SessionEnd' });
    } finally {
      store.close();
    }
    expect(existsSync(spoolFile(home, 'manual'))).toBe(false);
    expect(existsSync(`${spoolFile(home, 'manual')}.work`)).toBe(false);
  });

  it('adds a line once, even when the same line is spooled twice', () => {
    const file = path.join(root, 's1.txt');
    writeFileSync(file, 'first ask\n');
    const adapter = oneSession('s1', file);
    put(formatSpoolLine(line()));
    put(formatSpoolLine(line()));
    const r = sync({ home, adapters: [adapter], masker, log, projects, now: () => NOW });
    expect(r.spool.read).toBe(2);
    expect(stops('s1')).toHaveLength(1);
    put(formatSpoolLine(line()));
    sync({ home, adapters: [adapter], masker, log, projects, now: () => NOW });
    expect(stops('s1')).toHaveLength(1);
  });

  it('keeps a line for a session the index does not have yet, and drops it after a week', () => {
    const file = path.join(root, 's1.txt');
    writeFileSync(file, 'first ask\n');
    const adapter = oneSession('s1', file);
    put(formatSpoolLine(line({ session: 'later' })));
    put(formatSpoolLine(line({ session: 'ancient', at: NOW - 8 * 86_400_000 })));
    const r = sync({ home, adapters: [adapter], masker, log, projects, now: () => NOW });
    expect(r.spool).toMatchObject({ read: 2, added: 0, kept: 1, dropped: 1 });
    const kept = readFileSync(spoolFile(home, 'manual'), 'utf8').trim().split('\n');
    expect(kept).toHaveLength(1);
    expect(parseSpoolLine(kept[0] ?? '')).toMatchObject({ session: 'later' });
  });

  it('skips bad lines, and a line for another tool in the file', () => {
    const file = path.join(root, 's1.txt');
    writeFileSync(file, 'first ask\n');
    const adapter = oneSession('s1', file);
    put('{not json');
    put(formatSpoolLine(line({ tool: 'codex' })));
    put(formatSpoolLine(line()));
    const r = sync({ home, adapters: [adapter], masker, log, projects, now: () => NOW });
    expect(r.spool).toMatchObject({ read: 1, added: 1, dropped: 2 });
  });

  it('reads a file a stopped sync left, and keeps what hooks added since', () => {
    const file = path.join(root, 's1.txt');
    writeFileSync(file, 'first ask\n');
    const adapter = oneSession('s1', file);
    mkdirSync(home.spool, { recursive: true });
    writeFileSync(
      `${spoolFile(home, 'manual')}.work`,
      `${formatSpoolLine(line({ at: NOW - 5 }))}\n`,
    );
    put(formatSpoolLine(line({ at: NOW - 1 })));
    const first = sync({ home, adapters: [adapter], masker, log, projects, now: () => NOW });
    expect(first.spool).toMatchObject({ read: 1, added: 1 });
    expect(existsSync(`${spoolFile(home, 'manual')}.work`)).toBe(false);
    expect(readFileSync(spoolFile(home, 'manual'), 'utf8')).toContain(String(NOW - 1));
    const second = sync({ home, adapters: [adapter], masker, log, projects, now: () => NOW });
    expect(second.spool).toMatchObject({ read: 1, added: 1 });
    expect(stops('s1').map((s) => s.at)).toEqual([NOW - 5, NOW - 1]);
  });

  it('writes nothing for a forgotten session', () => {
    const file = path.join(root, 's1.txt');
    writeFileSync(file, '[off-record] secret plans\n');
    const adapter = oneSession('s1', file);
    put(formatSpoolLine(line()));
    const r = sync({ home, adapters: [adapter], masker, log, projects, now: () => NOW });
    expect(r.spool.added).toBe(0);
    expect(existsSync(path.join(home.journal, 'manual', 's1.jsonl'))).toBe(false);
  });

  describe('a damaged file in the spool folder', () => {
    const work = (): string => `${spoolFile(home, 'manual')}.work`;
    const run = (): ReturnType<typeof sync> => {
      const file = path.join(root, 's1.txt');
      writeFileSync(file, 'first ask\n');
      return sync({
        home,
        adapters: [oneSession('s1', file)],
        masker,
        log,
        projects,
        now: () => NOW,
      });
    };
    const aside = (): string[] => readdirSync(home.spool).filter((n) => n.includes('.bad-'));

    it('does not stop the lines behind a .work that is a folder', () => {
      mkdirSync(work(), { recursive: true });
      put(formatSpoolLine(line()));
      const r = run();
      expect(r.spool).toEqual({ read: 1, added: 1, kept: 0, dropped: 0 });
      expect(stops('s1')).toHaveLength(1);
      expect(existsSync(spoolFile(home, 'manual'))).toBe(false);
      expect(aside()).toHaveLength(1);
    });

    it('does not read a .work larger than the limit, and goes on with the next lines', () => {
      mkdirSync(home.spool, { recursive: true });
      writeFileSync(work(), Buffer.alloc(SPOOL_MAX_BYTES + 1, 0x61));
      put(formatSpoolLine(line()));
      const r = run();
      expect(r.spool.added).toBe(1);
      expect(stops('s1')).toHaveLength(1);
      expect(existsSync(work())).toBe(false);
      expect(aside()).toHaveLength(1);
    });

    it('sets aside a live spool file that is too large, and takes the next one', () => {
      mkdirSync(home.spool, { recursive: true });
      writeFileSync(spoolFile(home, 'manual'), Buffer.alloc(SPOOL_MAX_BYTES + 1, 0x61));
      expect(run().spool.added).toBe(0);
      expect(aside()).toHaveLength(1);
      put(formatSpoolLine(line()));
      expect(run().spool.added).toBe(1);
    });

    it('does not follow a link in the spool folder', () => {
      const secret = path.join(root, 'elsewhere.txt');
      writeFileSync(secret, `${formatSpoolLine(line())}\n`);
      mkdirSync(home.spool, { recursive: true });
      try {
        symlinkSync(secret, spoolFile(home, 'manual'));
      } catch {
        return; // Links need a privilege some Windows accounts don't have.
      }
      expect(run().spool.added).toBe(0);
      expect(readFileSync(secret, 'utf8')).toContain('"stop"'); // The target is untouched.
      expect(existsSync(secret)).toBe(true);
    });

    it('keeps only a few damaged files', () => {
      mkdirSync(home.spool, { recursive: true });
      for (let i = 0; i < SPOOL_QUARANTINE_KEEP + 3; i++) {
        mkdirSync(work(), { recursive: true });
        const file = path.join(root, 's1.txt');
        writeFileSync(file, 'first ask\n');
        sync({
          home,
          adapters: [oneSession('s1', file)],
          masker,
          log,
          projects,
          now: () => NOW + i,
        });
      }
      expect(aside()).toHaveLength(SPOOL_QUARANTINE_KEEP);
    });
  });

  it('a missing spool is nothing to do', () => {
    const file = path.join(root, 's1.txt');
    writeFileSync(file, 'first ask\n');
    const r = sync({
      home,
      adapters: [oneSession('s1', file)],
      masker,
      log,
      projects,
      now: () => NOW,
    });
    expect(r.spool).toEqual({ read: 0, added: 0, kept: 0, dropped: 0 });
  });
});
