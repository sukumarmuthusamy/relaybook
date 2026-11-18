import { homeAt } from '@relaybook/core';
import {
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
import type { ConnectContext } from './engine.ts';
import {
  applyConnect,
  applyDisconnect,
  ConnectFailure,
  failedMarker,
  manifestFile,
  planConnect,
  planDisconnect,
} from './engine.ts';
import type { ConnectTool, EntryPaths } from './entries.ts';
import { codexCommand, ourHookEvent } from './entries.ts';
import type { ConnectFs } from './fs.ts';
import { realFs } from './fs.ts';
import type { JsonObject } from './jsonfile.ts';
import { ConnectError, sha256 } from './jsonfile.ts';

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

let root: string;
let project: string;
let ctx: ConnectContext;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'rb-connect-'));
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

const MCP = (): string => path.join(project, '.mcp.json');
const SETTINGS = (): string => path.join(project, '.claude', 'settings.local.json');
const CODEX = (): string => path.join(project, '.codex', 'hooks.json');
const read = (f: string): string => readFileSync(f, 'utf8');
const json = (f: string): JsonObject =>
  JSON.parse(read(f).replace(new RegExp(`^${String.fromCharCode(0xfeff)}`), '')) as JsonObject;
const put = (f: string, text: string): void => {
  mkdirSync(path.dirname(f), { recursive: true });
  writeFileSync(f, text);
};
const tree = (dir: string): string[] =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => path.relative(dir, path.join(e.parentPath, e.name)))
    .sort();
const snapshot = (): Record<string, string> =>
  Object.fromEntries(tree(project).map((f) => [f, read(path.join(project, f))]));

/** A file system that fails the nth call of an operation (and, with `from`, every call after). */
function flaky(
  op: keyof ConnectFs,
  nth: number,
  o: { from?: boolean; then?: (file: string) => void } = {},
): ConnectFs {
  let n = 0;
  const wrap = (name: keyof ConnectFs) =>
    ((...args: unknown[]) => {
      if (name === op) {
        n++;
        if (n === nth || (o.from === true && n > nth)) {
          o.then?.(String(args[0]));
          if (o.then === undefined) throw new Error('injected failure');
        }
      }
      return (realFs[name] as (...a: unknown[]) => unknown)(...args);
    }) as never;
  return {
    read: wrap('read'),
    kind: wrap('kind'),
    mkdirp: wrap('mkdirp'),
    write: wrap('write'),
    copy: wrap('copy'),
    remove: wrap('remove'),
    rmdirIfEmpty: wrap('rmdirIfEmpty'),
    realpath: wrap('realpath'),
  };
}

const connect = (tool: ConnectTool = 'claude-code'): ReturnType<typeof applyConnect> =>
  applyConnect(ctx, tool, project);

describe('connect on a project with no config files', () => {
  it('shows a plan and writes nothing', () => {
    const plan = planConnect(ctx, 'claude-code', project);
    expect(plan.changed).toBe(true);
    expect(plan.files.map((f) => f.rel)).toEqual(['.mcp.json', '.claude/settings.local.json']);
    expect(plan.files.every((f) => f.before === null && f.changed)).toBe(true);
    expect(plan.files[0]?.diff.join('\n')).toContain('"relaybook"');
    expect(tree(project)).toEqual([]);
    expect(existsSync(ctx.home.root)).toBe(false);
  });

  it('writes the server, four hooks and the approval, and records what it did', () => {
    expect(connect().status).toBe('done');
    const mcp = json(MCP());
    expect(mcp).toEqual({
      mcpServers: {
        relaybook: { type: 'stdio', command: 'node', args: [PATHS.cli, 'mcp'], env: {} },
      },
    });
    const s = json(SETTINGS());
    const hooks = s['hooks'] as Record<string, { hooks: JsonObject[] }[]>;
    expect(Object.keys(hooks)).toEqual(['SessionStart', 'Stop', 'StopFailure', 'SessionEnd']);
    expect(hooks['SessionEnd']).toEqual([
      {
        hooks: [
          {
            type: 'command',
            command: 'node',
            args: [PATHS.hook, 'claude-code', 'SessionEnd'],
            timeout: 2,
          },
        ],
      },
    ]);
    expect(hooks['SessionStart']?.[0]?.hooks[0]?.['timeout']).toBe(5);
    expect(s['enabledMcpjsonServers']).toEqual(['relaybook']);
    expect(existsSync(manifestFile(ctx.home, hashKey(), 'claude-code'))).toBe(true);
  });

  it('writes Codex hooks in its command form, and hands over the MCP lines to add by hand', () => {
    const plan = planConnect(ctx, 'codex', project);
    expect(plan.snippet?.[0]).toBe('[mcp_servers.relaybook]');
    connect('codex');
    const h = json(CODEX())['hooks'] as Record<string, { hooks: JsonObject[] }[]>;
    expect(Object.keys(h)).toEqual(['SessionStart', 'Stop', 'SessionEnd']);
    expect(h['Stop']?.[0]?.hooks[0]).toEqual({
      type: 'command',
      command: codexCommand(PATHS.hook, 'Stop'),
      timeout: 3,
    });
    expect(existsSync(MCP())).toBe(false);
  });
});

/** The manifest's project key is private; find the one manifest that exists. */
function hashKey(): string {
  const file = readdirSync(path.join(ctx.home.root, 'connect')).find((f) =>
    /^[0-9a-f]{16}\.claude-code\.json$/.test(f),
  );
  return (file ?? '').slice(0, 16);
}

describe('connect keeps everything else', () => {
  const MCP_BEFORE =
    '﻿{\r\n    "other": [1, 2, {"a": null}],\r\n    "mcpServers": {\r\n        "mine": {"command": "x"}\r\n    }\r\n}\r\n';
  const SETTINGS_BEFORE = JSON.stringify(
    {
      permissions: { allow: ['Bash(ls)'] },
      hooks: {
        Stop: [{ matcher: '*', hooks: [{ type: 'command', command: 'echo mine' }] }],
        PreToolUse: [{ hooks: [{ type: 'command', command: 'check' }] }],
      },
      enabledMcpjsonServers: ['mine'],
      env: { A: '1' },
    },
    null,
    '\t',
  );

  it('adds only its own entries, in the file’s own style', () => {
    put(MCP(), MCP_BEFORE);
    put(SETTINGS(), SETTINGS_BEFORE);
    connect();
    const mcp = json(MCP());
    expect(mcp['other']).toEqual([1, 2, { a: null }]);
    const servers = mcp['mcpServers'] as JsonObject;
    expect(Object.keys(servers)).toEqual(['mine', 'relaybook']);
    expect(servers['mine']).toEqual({ command: 'x' });
    // The style survives: a byte order mark, CRLF, four spaces.
    expect(read(MCP()).startsWith('﻿{\r\n    "other"')).toBe(true);
    expect(read(MCP()).split('\r\n').length).toBeGreaterThan(5);
    expect(read(MCP()).replace(/\r\n/g, '').includes('\n')).toBe(false);

    const s = json(SETTINGS());
    expect(s['permissions']).toEqual({ allow: ['Bash(ls)'] });
    expect(s['env']).toEqual({ A: '1' });
    const hooks = s['hooks'] as Record<string, unknown[]>;
    expect(hooks['PreToolUse']).toEqual([{ hooks: [{ type: 'command', command: 'check' }] }]);
    // The user's own Stop hook is first and unchanged; ours is added after it.
    expect(hooks['Stop']?.[0]).toEqual({
      matcher: '*',
      hooks: [{ type: 'command', command: 'echo mine' }],
    });
    expect(hooks['Stop']).toHaveLength(2);
    expect(s['enabledMcpjsonServers']).toEqual(['mine', 'relaybook']);
    expect(read(SETTINGS()).startsWith('{\n\t"permissions"')).toBe(true);
  });

  it('backs the originals up before writing, and only the originals', () => {
    put(MCP(), MCP_BEFORE);
    connect();
    const dir = path.join(ctx.home.root, 'connect', 'backups', hashKey());
    const names = readdirSync(dir);
    expect(names).toHaveLength(1);
    expect(names[0]).toMatch(/^\.mcp\.json\./);
    expect(read(path.join(dir, names[0] ?? ''))).toBe(MCP_BEFORE);
  });
});

describe('connect twice, and connect after a move', () => {
  it('a second connect changes nothing, backs up nothing and says so', () => {
    put(MCP(), '{\n  "mcpServers": {}\n}\n');
    connect();
    const files = snapshot();
    const state = tree(ctx.home.root).map((f) => [f, read(path.join(ctx.home.root, f))]);
    const plan = planConnect(ctx, 'claude-code', project);
    expect(plan.changed).toBe(false);
    expect(plan.files.every((f) => !f.changed && f.diff.length === 0)).toBe(true);
    expect(connect().status).toBe('already');
    expect(snapshot()).toEqual(files);
    expect(tree(ctx.home.root).map((f) => [f, read(path.join(ctx.home.root, f))])).toEqual(state);
  });

  it('updates an entry from an older install in place, never adding a second', () => {
    connect();
    ctx = { ...ctx, paths: MOVED };
    const plan = planConnect(ctx, 'claude-code', project);
    expect(plan.files.flatMap((f) => f.changes)).toEqual(
      expect.arrayContaining(['mcpServers.relaybook (updated)', 'hooks.Stop (updated)']),
    );
    connect();
    const mcp = json(MCP())['mcpServers'] as JsonObject;
    expect(mcp['relaybook']).toMatchObject({ args: [MOVED.cli, 'mcp'] });
    const hooks = json(SETTINGS())['hooks'] as Record<string, { hooks: JsonObject[] }[]>;
    for (const [event, groups] of Object.entries(hooks)) {
      const ours = groups
        .flatMap((g) => g.hooks)
        .filter((h) => ourHookEvent('claude-code', h) === event);
      expect(ours, event).toHaveLength(1);
      expect(ours[0]?.['args']).toEqual([MOVED.hook, 'claude-code', event]);
    }
    expect(
      (json(SETTINGS())['enabledMcpjsonServers'] as string[]).filter((n) => n === 'relaybook'),
    ).toHaveLength(1);
  });

  it('removes a duplicate of its own hook that an earlier run left', () => {
    connect();
    const s = json(SETTINGS());
    const hooks = s['hooks'] as Record<string, { hooks: JsonObject[] }[]>;
    hooks['Stop']?.push(structuredClone(hooks['Stop'][0] as { hooks: JsonObject[] }));
    put(SETTINGS(), JSON.stringify(s, null, 2));
    const plan = planConnect(ctx, 'claude-code', project);
    expect(plan.files.flatMap((f) => f.changes)).toContain('hooks.Stop (duplicate removed)');
  });
});

describe('connect refuses, and touches nothing', () => {
  const cases: [string, [() => string, string], RegExp][] = [
    ['invalid JSON', [MCP, '{ "mcpServers": '], /\.mcp\.json is not valid JSON/],
    ['a top-level list', [SETTINGS, '[]'], /top level/],
    [
      'a server named relaybook that is not ours',
      [MCP, '{"mcpServers":{"relaybook":{"command":"python","args":["x.py"]}}}'],
      /named "relaybook" that Relaybook did not write/,
    ],
    ['hooks that is a list', [SETTINGS, '{"hooks":[]}'], /`hooks` is not an object/],
    [
      'an event that is not a list',
      [SETTINGS, '{"hooks":{"Stop":{}}}'],
      /`hooks.Stop` is not a list/,
    ],
    [
      'an approval list with a number',
      [SETTINGS, '{"enabledMcpjsonServers":[1]}'],
      /enabledMcpjsonServers/,
    ],
    ['mcpServers that is a string', [MCP, '{"mcpServers":"x"}'], /`mcpServers` is not an object/],
  ];
  it.each(cases)('%s', (_name, [file, text], message) => {
    put(file(), text);
    const before = snapshot();
    const err = (() => {
      try {
        connect();
        return null;
      } catch (e) {
        return e;
      }
    })();
    expect(err).toBeInstanceOf(ConnectError);
    expect((err as ConnectError).message).toMatch(message);
    expect((err as ConnectError).fix.length).toBeGreaterThan(10);
    expect(snapshot()).toEqual(before);
    expect(existsSync(path.join(ctx.home.root, 'connect'))).toBe(false);
  });

  it('a settings file that is a link, or sits in a linked folder', () => {
    const real = path.join(root, 'elsewhere');
    mkdirSync(real);
    put(path.join(real, 'settings.local.json'), '{}');
    try {
      symlinkSync(real, path.join(project, '.claude'), 'junction');
    } catch {
      return; // this machine can't make links
    }
    expect(() => connect()).toThrow(/is a link/);
    expect(read(path.join(real, 'settings.local.json'))).toBe('{}');
    expect(existsSync(MCP())).toBe(false);
  });
});

describe('disconnect', () => {
  it('does nothing when Relaybook never connected the project', () => {
    put(MCP(), '{"mcpServers":{}}');
    const before = snapshot();
    expect(planDisconnect(ctx, 'claude-code', project).files).toEqual([]);
    expect(applyDisconnect(ctx, 'claude-code', project).status).toBe('not-connected');
    expect(snapshot()).toEqual(before);
  });

  it('gives the original bytes back, and removes files and folders it made', () => {
    const original = '﻿{\r\n    "mcpServers": {"mine": {"command": "x"}}\r\n}\r\n';
    put(MCP(), original);
    connect();
    expect(read(MCP())).not.toBe(original);
    expect(applyDisconnect(ctx, 'claude-code', project).status).toBe('done');
    expect(read(MCP())).toBe(original);
    // `.claude/settings.local.json` did not exist before, so it is gone, and so is `.claude`.
    expect(existsSync(path.join(project, '.claude'))).toBe(false);
    expect(tree(project)).toEqual(['.mcp.json']);
    // The record and the backups go with it.
    expect(tree(ctx.home.root).filter((f) => f.startsWith('connect'))).toEqual([]);
  });

  it('after the user edited the file, removes only Relaybook’s entries', () => {
    put(
      SETTINGS(),
      JSON.stringify(
        {
          enabledMcpjsonServers: ['mine'],
          hooks: { Stop: [{ hooks: [{ type: 'command', command: 'mine' }] }] },
        },
        null,
        2,
      ),
    );
    connect();
    const s = json(SETTINGS());
    s['theme'] = 'dark';
    (s['enabledMcpjsonServers'] as string[]).push('another');
    put(SETTINGS(), JSON.stringify(s));
    const plan = planDisconnect(ctx, 'claude-code', project);
    expect(plan.files.find((f) => f.rel.endsWith('settings.local.json'))?.restore).toBe(false);
    applyDisconnect(ctx, 'claude-code', project);
    const after = json(SETTINGS());
    expect(after['theme']).toBe('dark');
    expect(after['enabledMcpjsonServers']).toEqual(['mine', 'another']);
    expect(after['hooks']).toEqual({ Stop: [{ hooks: [{ type: 'command', command: 'mine' }] }] });
    expect(existsSync(MCP())).toBe(false);
  });

  it('keeps an approval the user already had', () => {
    put(SETTINGS(), '{"enabledMcpjsonServers":["relaybook"]}');
    connect();
    put(SETTINGS(), `${read(SETTINGS())}\n`);
    applyDisconnect(ctx, 'claude-code', project);
    expect(json(SETTINGS())['enabledMcpjsonServers']).toEqual(['relaybook']);
  });

  it('removes a file it created once the user’s edits leave nothing else in it', () => {
    connect('codex');
    put(CODEX(), `${read(CODEX())}\n\n`);
    applyDisconnect(ctx, 'codex', project);
    expect(existsSync(CODEX())).toBe(false);
    expect(existsSync(path.join(project, '.codex'))).toBe(false);
  });
});

describe('a failure at any step puts everything back', () => {
  const ORIGINAL_MCP = '{\n  "mcpServers": {"mine": {"command": "x"}}\n}\n';
  const ORIGINAL_SETTINGS = '{\n  "permissions": {}\n}\n';

  const setups: [string, () => void][] = [
    [
      'files that exist',
      () => {
        put(MCP(), ORIGINAL_MCP);
        put(SETTINGS(), ORIGINAL_SETTINGS);
      },
    ],
    ['files that do not exist', () => undefined],
  ];

  describe.each(setups)('with %s', (_label, setup) => {
    // The writes are, in order: .mcp.json, settings.local.json, then the record.
    it.each([1, 2, 3])('when write %i fails', (nth) => {
      setup();
      const before = snapshot();
      ctx = { ...ctx, fs: flaky('write', nth) };
      let err: unknown;
      try {
        connect();
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(ConnectFailure);
      expect((err as ConnectFailure).unrestored).toEqual([]);
      expect(snapshot()).toEqual(before);
      // No backup or record is left behind.
      expect(tree(ctx.home.root)).toEqual([]);
      // And a clean run after the problem is gone still works.
      ctx = { ...ctx, fs: realFs };
      expect(connect().status).toBe('done');
    });

    it('when the backup copy fails', () => {
      setup();
      const before = snapshot();
      ctx = { ...ctx, fs: flaky('copy', 1) };
      if (Object.keys(before).length === 0) return; // nothing is copied for new files
      expect(() => connect()).toThrow(ConnectFailure);
      expect(snapshot()).toEqual(before);
    });

    it('when the folder can not be made', () => {
      setup();
      const before = snapshot();
      ctx = { ...ctx, fs: flaky('mkdirp', 1) };
      try {
        connect();
      } catch (e) {
        expect(e).toBeInstanceOf(ConnectFailure);
        expect(snapshot()).toEqual(before);
      }
    });
  });

  it('when a restore fails too, names the file and its backup, and leaves a marker', () => {
    put(MCP(), ORIGINAL_MCP);
    put(SETTINGS(), ORIGINAL_SETTINGS);
    // Write 2 fails, and so does every write after it: the put-back of file 1 fails as well.
    ctx = { ...ctx, fs: flaky('write', 2, { from: true }) };
    let err: ConnectFailure | undefined;
    try {
      connect();
    } catch (e) {
      err = e as ConnectFailure;
    }
    expect(err).toBeInstanceOf(ConnectFailure);
    expect(err?.report).toContainEqual({ file: MCP(), outcome: 'restore-failed' });
    const [bad] = err?.unrestored ?? [];
    expect(bad?.file).toBe(MCP());
    expect(bad?.backup).not.toBeNull();
    expect(read(bad?.backup ?? '')).toBe(ORIGINAL_MCP);
    expect(err?.message).toContain('except those listed below');
    expect(tree(ctx.home.root).some((f) => f.endsWith('.failed.json'))).toBe(true);
    expect(failedMarker).toBeTypeOf('function');
  });

  it('names the earlier backup when a second connect fails to put a file back', () => {
    put(MCP(), ORIGINAL_MCP);
    put(SETTINGS(), ORIGINAL_SETTINGS);
    connect();
    // The install moved; this run rewrites both files, and the second write and every put-back fail.
    ctx = { ...ctx, paths: MOVED, fs: flaky('write', 2, { from: true }) };
    let err: ConnectFailure | undefined;
    try {
      connect();
    } catch (e) {
      err = e as ConnectFailure;
    }
    const bad = err?.unrestored.find((u) => u.file === MCP());
    expect(bad).toBeDefined();
    expect(bad?.backup).not.toBeNull();
    expect(read(bad?.backup ?? '')).toBe(ORIGINAL_MCP);
    expect(tree(ctx.home.root).some((f) => f.endsWith('.failed.json'))).toBe(true);
  });

  it('when a file changes between the plan and the write, leaves it alone', () => {
    put(MCP(), ORIGINAL_MCP);
    put(SETTINGS(), ORIGINAL_SETTINGS);
    const edited = `${ORIGINAL_SETTINGS}\n`;
    ctx = {
      ...ctx,
      fs: flaky('write', 2, {
        then: (file) => {
          // The user saves the file just as Relaybook is about to replace it.
          writeFileSync(file, edited);
        },
      }),
    };
    expect(() => connect()).toThrow(/changed while Relaybook was working/);
    expect(read(MCP())).toBe(ORIGINAL_MCP);
    expect(read(SETTINGS())).toBe(edited);
  });

  it('a failed disconnect puts the files back as they were and keeps the record', () => {
    put(MCP(), ORIGINAL_MCP);
    put(SETTINGS(), ORIGINAL_SETTINGS);
    connect();
    // The user adds a key, so the settings file is edited entry by entry, not restored.
    put(
      SETTINGS(),
      `${read(SETTINGS()).trimEnd().slice(0, -1)}, "theme": "dark"}
`,
    );
    const connectedAndEdited = snapshot();
    // Disconnect writes .mcp.json first (a restore), then the settings file: that one fails.
    ctx = { ...ctx, fs: flaky('write', 2) };
    expect(() => applyDisconnect(ctx, 'claude-code', project)).toThrow(ConnectFailure);
    expect(snapshot()).toEqual(connectedAndEdited);
    expect(tree(ctx.home.root).some((f) => /[0-9a-f]{16}\.claude-code\.json$/.test(f))).toBe(true);
    ctx = { ...ctx, fs: realFs };
    expect(applyDisconnect(ctx, 'claude-code', project).status).toBe('done');
    expect(read(MCP())).toBe(ORIGINAL_MCP);
    expect(json(SETTINGS())).toEqual({ permissions: {}, theme: 'dark' });
  });
});

describe('the manifest', () => {
  it('records hashes, the backup and the entries, and nothing from the file’s contents', () => {
    const planted = ['AKIA', 'IOSFODNN7', 'EXAMPLE'].join('');
    const before = `{"secret-looking-key": "${planted}"}`;
    put(MCP(), before);
    connect();
    const key = hashKey();
    const text = read(manifestFile(ctx.home, key, 'claude-code'));
    const m = JSON.parse(text) as {
      files: { rel: string; hashBefore: string | null; hashAfter: string; backup: string | null }[];
    };
    const mcp = m.files.find((f) => f.rel === '.mcp.json');
    expect(mcp?.hashBefore).toBe(sha256(before));
    expect(mcp?.hashAfter).toBe(sha256(readFileSync(MCP())));
    expect(text).not.toContain(planted);
  });
});
