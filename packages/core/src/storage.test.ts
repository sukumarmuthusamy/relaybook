// Tests for the data folder, file helpers, config and log.

import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ConfigError,
  defaultConfig,
  loadConfig,
  parseConfig,
  saveConfig,
  toolEnabled,
} from './config.ts';
import { appendFileSecure, retryBusy, writeFileAtomic } from './fsutil.ts';
import { ensureHome, HomeError, resolveHome } from './home.ts';
import { DROPPED, Logger } from './log.ts';
import { Masker } from './mask/masker.ts';
import { expand, seededRng } from './mask/test-support/template.ts';
import { canonicalPath } from './paths.ts';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'rb-store-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const posix = process.platform !== 'win32';
const mode = (p: string): number => statSync(p).mode & 0o777;

describe('home', () => {
  it('uses RELAYBOOK_HOME when it is absolute', () => {
    const home = resolveHome({ RELAYBOOK_HOME: path.join(dir, 'h') }, '/ignored');
    // Canonical, so symlinks (macOS /var) and Windows 8.3 short names are resolved.
    expect(home.root).toBe(canonicalPath(path.join(dir, 'h')));
    expect(path.basename(home.index)).toBe('index.db');
  });

  it('falls back to .relaybook in the home folder', () => {
    expect(path.basename(resolveHome({}, dir).root)).toBe('.relaybook');
    expect(path.basename(resolveHome({ RELAYBOOK_HOME: '' }, dir).root)).toBe('.relaybook');
  });

  it('refuses a relative RELAYBOOK_HOME', () => {
    expect(() => resolveHome({ RELAYBOOK_HOME: 'rel/home' })).toThrow(HomeError);
  });

  it('creates the folders private to the user on POSIX', () => {
    const home = resolveHome({ RELAYBOOK_HOME: path.join(dir, 'h') });
    ensureHome(home);
    expect(existsSync(home.journal)).toBe(true);
    expect(existsSync(home.logs)).toBe(true);
    if (posix) {
      expect(mode(home.root)).toBe(0o700);
      expect(mode(home.journal)).toBe(0o700);
    }
  });
});

describe('fsutil', () => {
  it('writes atomically, 0600 on POSIX, and leaves no temp files', () => {
    const file = path.join(dir, 'sub', 'a.json');
    writeFileAtomic(file, 'one');
    writeFileAtomic(file, 'two');
    expect(readFileSync(file, 'utf8')).toBe('two');
    expect(readdirSync(path.dirname(file))).toEqual(['a.json']);
    if (posix) expect(mode(file)).toBe(0o600);
  });

  it('appends and resets a widened mode on POSIX', () => {
    const file = path.join(dir, 'a.log');
    appendFileSecure(file, 'a\n');
    writeFileSync(file, 'a\n', { mode: 0o644, flag: 'a' });
    appendFileSecure(file, 'b\n');
    expect(readFileSync(file, 'utf8')).toBe('a\na\nb\n');
    if (posix) expect(mode(file)).toBe(0o600);
  });

  it('retries EBUSY on Windows and gives up after the last attempt', () => {
    let calls = 0;
    const busy = (): number => {
      calls++;
      if (calls < 3) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      return calls;
    };
    expect(retryBusy(busy, 6, 'win32')).toBe(3);
    calls = 0;
    expect(() => retryBusy(busy, 2, 'win32')).toThrow('busy');
    calls = 0;
    expect(() => retryBusy(busy, 6, 'linux')).toThrow('busy');
    expect(calls).toBe(1);
  });
});

describe('config', () => {
  it('gives the defaults for a missing file', () => {
    expect(loadConfig(path.join(dir, 'none.json'))).toEqual(defaultConfig());
  });

  it('round-trips a saved config', () => {
    const file = path.join(dir, 'config.json');
    const config = defaultConfig();
    config.mask.rules.push({ id: 'acme-token', pattern: 'acme_[a-z0-9]{32}' });
    config.mask.allow.push('known-test-token');
    saveConfig(file, config);
    expect(loadConfig(file)).toEqual(config);
  });

  it('turns a tool off only when config.json says so', () => {
    const c = parseConfig({ schema: 1, tools: { codex: { enabled: false } } });
    expect(toolEnabled(c, 'codex')).toBe(false);
    expect(toolEnabled(c, 'claude-code')).toBe(true);
    expect(toolEnabled(defaultConfig(), 'codex')).toBe(true);
  });

  it('reads the handoff ambiguity window, 15 minutes unless it says otherwise', () => {
    expect(defaultConfig().handoff.ambiguityMinutes).toBe(15);
    expect(parseConfig({ schema: 1, handoff: {} }).handoff.ambiguityMinutes).toBe(15);
    expect(
      parseConfig({ schema: 1, handoff: { ambiguityMinutes: 0 } }).handoff.ambiguityMinutes,
    ).toBe(0);
    expect(
      parseConfig({ schema: 1, handoff: { ambiguityMinutes: 90 } }).handoff.ambiguityMinutes,
    ).toBe(90);
  });

  it('fills missing sections and ignores unknown keys', () => {
    expect(parseConfig({ schema: 1, later: true })).toEqual(defaultConfig());
  });

  it.each([
    ['not an object', []],
    ['a missing schema', {}],
    ['a newer schema', { schema: 2 }],
    ['rules that are not an array', { schema: 1, mask: { rules: {} } }],
    ['a bad rule id', { schema: 1, mask: { rules: [{ id: 'Bad Id', pattern: 'x' }] } }],
    [
      'a repeated rule id',
      {
        schema: 1,
        mask: {
          rules: [
            { id: 'a', pattern: 'x' },
            { id: 'a', pattern: 'y' },
          ],
        },
      },
    ],
    ['an invalid pattern', { schema: 1, mask: { rules: [{ id: 'a', pattern: '(' }] } }],
    [
      'a pattern that could be slow',
      { schema: 1, mask: { rules: [{ id: 'a', pattern: '(a+)+' }] } },
    ],
    ['an empty allow entry', { schema: 1, mask: { allow: [''] } }],
    ['a tiny log size', { schema: 1, log: { maxBytes: 10 } }],
    ['too many log files', { schema: 1, log: { keep: 100 } }],
    ['tools that are not an object', { schema: 1, tools: [] }],
    ['an unknown tool', { schema: 1, tools: { 'no-such-tool': { enabled: false } } }],
    ['a tool without enabled', { schema: 1, tools: { codex: {} } }],
    ['handoff that is not an object', { schema: 1, handoff: [] }],
    ['a negative ambiguity window', { schema: 1, handoff: { ambiguityMinutes: -1 } }],
    ['a fractional ambiguity window', { schema: 1, handoff: { ambiguityMinutes: 1.5 } }],
    ['a window over a day', { schema: 1, handoff: { ambiguityMinutes: 1441 } }],
  ])('refuses %s with a fix line', (_label, value) => {
    expect(() => parseConfig(value)).toThrow(ConfigError);
    try {
      parseConfig(value);
    } catch (err) {
      expect((err as ConfigError).fix.length).toBeGreaterThan(0);
    }
  });

  it("doesn't echo the file's text when the JSON is broken", () => {
    const file = path.join(dir, 'config.json');
    writeFileSync(file, '{"schema": 1, "token": "SENTINEL-VALUE"');
    expect(() => loadConfig(file)).toThrow(/not valid JSON/);
    try {
      loadConfig(file);
    } catch (err) {
      expect(String(err)).not.toContain('SENTINEL');
    }
  });
});

describe('log', () => {
  const lines = (file: string): Record<string, unknown>[] =>
    readFileSync(file, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>);

  const masker = new Masker();
  const mask = (s: string): string => masker.mask(s);

  it('keeps ids and counts and drops free text', () => {
    const log = new Logger({ dir, maxBytes: 1_000_000, keep: 2, mask, now: () => 0 });
    log.info('sync.done', {
      events: 12,
      session: '5959ae9d-0375-4871-b06c-8bbf10932000',
      text: 'please fix the login bug',
      path: 'C:\\Users\\someone\\repo',
      ok: true,
      bad: Number.NaN,
    });
    const [line] = lines(log.file);
    expect(line).toEqual({
      at: '1970-01-01T00:00:00.000Z',
      level: 'info',
      code: 'sync.done',
      events: 12,
      session: '5959ae9d-0375-4871-b06c-8bbf10932000',
      text: DROPPED,
      path: DROPPED,
      ok: true,
      bad: null,
    });
  });

  it('drops id-like secrets', () => {
    const rng = seededRng(21);
    const key = expand('sk_live_{A24}', rng);
    const url = expand('https://user:{A12}9@example.com', rng);
    const log = new Logger({ dir, maxBytes: 1_000_000, keep: 2, mask });
    log.info('sync.done', { token: key, session: url });
    expect(readFileSync(log.file, 'utf8')).not.toContain(key.slice(8));
    expect(lines(log.file)[0]).toMatchObject({ token: DROPPED, session: DROPPED });
  });

  it('fails closed without a working mask', () => {
    const key = expand('sk_live_{A24}', seededRng(22));
    // @ts-expect-error the mask is required
    const bare = new Logger({ dir, maxBytes: 1_000_000, keep: 2 });
    bare.info('x', { token: key });
    const throwing = new Logger({
      dir,
      maxBytes: 1_000_000,
      keep: 2,
      mask: () => {
        throw new Error('broken');
      },
    });
    throwing.info('y', { token: key });
    expect(readFileSync(bare.file, 'utf8')).not.toContain(key);
    expect(lines(bare.file).map((l) => l['token'])).toEqual([DROPPED, DROPPED]);
    expect(lines(bare.file).map((l) => l['code'])).toEqual([DROPPED, DROPPED]);
  });

  it('logs errors by code, never by message', () => {
    const log = new Logger({ dir, maxBytes: 1_000_000, keep: 2, mask });
    log.error(
      'parse.failed',
      Object.assign(new Error('Unexpected token in "SECRET-TEXT"'), { code: 'EPARSE' }),
    );
    log.error('parse.failed', new SyntaxError('Unexpected token in "SECRET-TEXT"'));
    const text = readFileSync(log.file, 'utf8');
    expect(text).not.toContain('SECRET-TEXT');
    expect(lines(log.file).map((l) => l['err'])).toEqual(['EPARSE', 'SyntaxError']);
  });

  it('drops a string the mask changes', () => {
    const log = new Logger({
      dir,
      maxBytes: 1_000_000,
      keep: 2,
      mask: (s) => s.replace(/tok_\w+/g, 'masked'),
    });
    log.info('x', { id: 'tok_abcdef', other: 'abc' });
    expect(lines(log.file)[0]).toMatchObject({ id: DROPPED, other: 'abc' });
  });

  it('rotates by size and keeps the configured number of files', () => {
    const log = new Logger({ dir, maxBytes: 200, keep: 2, mask });
    for (let i = 0; i < 40; i++) log.info('tick', { i });
    const files = readdirSync(dir).sort();
    expect(files).toEqual(['relaybook.log', 'relaybook.log.1', 'relaybook.log.2']);
    for (const f of files) expect(statSync(path.join(dir, f)).size).toBeLessThan(400);
  });

  it('never throws, even when it cannot write', () => {
    const log = new Logger({
      dir: path.join(dir, 'file-not-dir', 'x'),
      maxBytes: 200,
      keep: 1,
      mask,
    });
    writeFileSync(path.join(dir, 'file-not-dir'), '');
    expect(() => {
      log.info('x');
    }).not.toThrow();
  });
});
