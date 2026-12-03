// connect keeps two kinds of file apart. Its own records and backups go in the data folder and
// are for the user alone (0600 on POSIX, whatever the umask). The project's files are the
// user's: one connect edits keeps its mode through connect, disconnect and rollback, and one
// connect creates gets the usual mode, as any new file would.

import { homeAt, Logger, Masker, ProjectResolver, sync } from '@relaybook/core';
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkModes } from '../doctor.ts';
import type { ConnectContext } from './engine.ts';
import { applyConnect, applyDisconnect, ConnectFailure } from './engine.ts';
import type { EntryPaths } from './entries.ts';
import type { ConnectFs } from './fs.ts';
import { realFs } from './fs.ts';

const POSIX = process.platform !== 'win32';
const PATHS: EntryPaths = {
  hook: path.join(path.sep, 'opt', 'rb', 'hooks', 'dist', 'hook.js'),
  cli: path.join(path.sep, 'opt', 'rb', 'cli', 'dist', 'bin.js'),
  timeout: { SessionStart: 5, Stop: 3, StopFailure: 3, SessionEnd: 2 },
};
const MOVED: EntryPaths = {
  ...PATHS,
  hook: path.join(path.sep, 'new', 'place', 'hooks', 'dist', 'hook.js'),
  cli: path.join(path.sep, 'new', 'place', 'cli', 'dist', 'bin.js'),
};
const ORIGINAL = '{\n  "mcpServers": {\n    "other": { "command": "other" }\n  }\n}\n';

let root: string;
let project: string;
let ctx: ConnectContext;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'rb-connect-modes-'));
  project = path.join(root, 'project');
  mkdirSync(project);
  ctx = {
    home: homeAt(path.join(root, 'home')),
    fs: realFs,
    now: () => Date.UTC(2026, 10, 17),
    paths: PATHS,
  };
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const mode = (p: string): number => statSync(p).mode & 0o777;
const MCP = (): string => path.join(project, '.mcp.json');
const SETTINGS = (): string => path.join(project, '.claude', 'settings.local.json');
const connectDir = (): string => path.join(ctx.home.root, 'connect');
/** Every file and folder connect keeps in the data folder. */
function dataItems(): string[] {
  const dir = connectDir();
  if (!existsSync(dir)) return [];
  return [
    dir,
    ...readdirSync(dir, { recursive: true }).map((n) => path.join(dir, String(n))),
  ].sort();
}
const backups = (): string[] =>
  dataItems().filter((p) => p.includes(`${path.sep}backups${path.sep}`) && statSync(p).isFile());

function runSync(): void {
  const masker = new Masker();
  sync({
    home: ctx.home,
    adapters: [],
    masker,
    log: new Logger({
      dir: ctx.home.logs,
      maxBytes: 100_000,
      keep: 1,
      mask: (t) => masker.mask(t),
    }),
    projects: new ProjectResolver(() => null),
  });
}

/** A file system whose nth write fails, to force a rollback. */
function failingWrite(nth: number): ConnectFs {
  let n = 0;
  return {
    ...realFs,
    write(file, data, expect, ...rest) {
      n++;
      if (n === nth) throw new Error('injected failure');
      realFs.write(file, data, expect, ...rest);
    },
  };
}

describe.runIf(POSIX)('connect on POSIX', () => {
  for (const mask of [0o022, 0o000]) {
    describe(`with umask ${mask.toString(8).padStart(3, '0')}`, () => {
      let was = 0;
      beforeEach(() => {
        was = process.umask(mask);
      });
      afterEach(() => {
        process.umask(was);
      });

      it('keeps its records and backups owner-only, and a project file its own mode', () => {
        for (const original of [0o600, 0o640, 0o644, 0o664]) {
          rmSync(path.join(ctx.home.root), { recursive: true, force: true });
          rmSync(project, { recursive: true, force: true });
          mkdirSync(project);
          writeFileSync(MCP(), ORIGINAL);
          chmodSync(MCP(), original);
          const label = original.toString(8);

          expect(applyConnect(ctx, 'claude-code', project).status, label).toBe('done');
          expect(mode(MCP()), label).toBe(original);
          // A file connect made is a project file like any other: the umask decides.
          expect(mode(SETTINGS()), label).toBe(0o666 & ~mask);
          expect(backups(), label).toHaveLength(1);
          for (const p of dataItems())
            expect(mode(p), `${label} ${p}`).toBe(statSync(p).isDirectory() ? 0o700 : 0o600);

          // Connected again from a moved install: the record is written again.
          ctx = { ...ctx, paths: MOVED };
          expect(applyConnect(ctx, 'claude-code', project).status, label).toBe('done');
          expect(mode(MCP()), label).toBe(original);
          for (const p of dataItems())
            expect(mode(p), `${label} ${p}`).toBe(statSync(p).isDirectory() ? 0o700 : 0o600);

          expect(applyDisconnect(ctx, 'claude-code', project).status, label).toBe('done');
          expect(readFileSync(MCP(), 'utf8'), label).toBe(ORIGINAL);
          expect(mode(MCP()), label).toBe(original);
          ctx = { ...ctx, paths: PATHS };
        }
      });

      it('rolls back to the project file and its mode when the record cannot be written', () => {
        writeFileSync(MCP(), ORIGINAL);
        chmodSync(MCP(), 0o640);
        // .mcp.json, settings.local.json, then the record: the third write fails.
        ctx = { ...ctx, fs: failingWrite(3) };
        expect(() => applyConnect(ctx, 'claude-code', project)).toThrow(ConnectFailure);
        expect(readFileSync(MCP(), 'utf8')).toBe(ORIGINAL);
        expect(mode(MCP())).toBe(0o640);
        expect(existsSync(SETTINGS())).toBe(false);
        for (const p of dataItems())
          expect(mode(p), p).toBe(statSync(p).isDirectory() ? 0o700 : 0o600);
      });

      it('closes a record an earlier build left open when it writes it again', () => {
        expect(applyConnect(ctx, 'claude-code', project).status).toBe('done');
        const record = dataItems().find((p) => p.endsWith('.claude-code.json')) ?? '';
        chmodSync(record, 0o644);
        ctx = { ...ctx, paths: MOVED };
        expect(applyConnect(ctx, 'claude-code', project).status).toBe('done');
        expect(mode(record)).toBe(0o600);
      });

      it('leaves a data folder doctor passes, after connect, both tools and a sync', () => {
        writeFileSync(MCP(), ORIGINAL);
        applyConnect(ctx, 'claude-code', project);
        applyConnect(ctx, 'codex', project);
        runSync();
        const check = checkModes(ctx.home.root);
        expect(check.detail).toBe('Only you can read the data folder.');
        expect(check.level).toBe('ok');
      });

      it('leaves a hard link to a file outside alone, and doctor still reports it', () => {
        applyConnect(ctx, 'claude-code', project);
        const sentinel = path.join(root, 'notes.txt');
        writeFileSync(sentinel, 'mine');
        chmodSync(sentinel, 0o644);
        linkSync(sentinel, path.join(connectDir(), 'notes.json'));
        runSync();
        expect(mode(sentinel)).toBe(0o644);
        const check = checkModes(ctx.home.root);
        expect(check.level).toBe('fail');
        expect(check.detail).toBe(
          `Others can read 1 item(s) in the data folder, such as ${path.join('connect', 'notes.json')}.`,
        );
      });
    });
  }
});

describe.runIf(!POSIX)('connect on Windows', () => {
  it('backs up, connects, disconnects and rolls back as before', () => {
    writeFileSync(MCP(), ORIGINAL);
    expect(applyConnect(ctx, 'claude-code', project).status).toBe('done');
    expect(backups()).toHaveLength(1);
    ctx = { ...ctx, paths: MOVED };
    expect(applyConnect(ctx, 'claude-code', project).status).toBe('done');
    expect(applyDisconnect(ctx, 'claude-code', project).status).toBe('done');
    expect(readFileSync(MCP(), 'utf8')).toBe(ORIGINAL);
    ctx = { ...ctx, paths: PATHS, fs: failingWrite(3) };
    expect(() => applyConnect(ctx, 'claude-code', project)).toThrow(ConnectFailure);
    expect(readFileSync(MCP(), 'utf8')).toBe(ORIGINAL);
  });
});
