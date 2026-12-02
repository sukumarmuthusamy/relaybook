import { acquireLock, gitEnv, gitExecutable, homeAt, reviewLogFile } from '@relaybook/core';
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Io } from './io.ts';
import { EXIT } from './io.ts';
import { main } from './main.ts';
import { intentMissing } from './review.ts';

const git = gitExecutable();
const realGit = git === null ? it.skip : it;
const SECRET = ['AKIA', 'IOSFODNN7', 'EXAMPLE'].join('');
const NOW = Date.UTC(2026, 10, 18, 12);

let template: string;
let root: string;
let repo: string;
let env: NodeJS.ProcessEnv;
let head: string;

/**
 * Keeps git from starting its own maintenance after a commit. Newer git runs it in the
 * background, where it can change `.git/objects` while a test copies the repository.
 */
const NO_MAINTENANCE = ['-c', 'maintenance.auto=false', '-c', 'gc.auto=0'];

function g(cwd: string, ...args: string[]): string {
  return gWith({}, cwd, ...args);
}

function gWith(extraEnv: NodeJS.ProcessEnv, cwd: string, ...args: string[]): string {
  if (git === null) throw new Error('git is not installed');
  return execFileSync(
    git,
    [
      '-C',
      cwd,
      ...NO_MAINTENANCE,
      '-c',
      'core.autocrlf=false',
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@example.com',
      ...args,
    ],
    { encoding: 'utf8', env: { ...gitEnv(), ...extraEnv } },
  );
}

beforeAll(() => {
  template = mkdtempSync(path.join(tmpdir(), 'rb-cli-review-template-'));
  if (git === null) return;
  g(template, 'init', '-q', '-b', 'main');
  writeFileSync(path.join(template, 'a.txt'), 'one\n');
  g(template, 'add', '.');
  g(template, 'commit', '-q', '-m', 'first');
  g(template, 'checkout', '-q', '-b', 'feature/x');
  writeFileSync(path.join(template, 'b.txt'), 'two\n');
  g(template, 'add', '.');
  g(template, 'commit', '-q', '-m', 'second');
});
afterAll(() => {
  rmSync(template, { recursive: true, force: true });
});

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'rb-cli-review-'));
  repo = path.join(root, 'repo');
  cpSync(template, repo, { recursive: true });
  env = {
    RELAYBOOK_HOME: path.join(root, 'home'),
    CLAUDE_CONFIG_DIR: path.join(root, 'claude'),
    CODEX_HOME: path.join(root, 'codex'),
    HOME: path.join(root, 'user'),
    USERPROFILE: path.join(root, 'user'),
    NO_COLOR: '1',
    PATH: process.env['PATH'] ?? '',
    SYSTEMROOT: process.env['SYSTEMROOT'] ?? '',
  };
  head = git === null ? '' : g(repo, 'rev-parse', 'HEAD').trim();
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

interface Run {
  code: number;
  out: string;
  err: string;
}

async function run(args: string[], options: { stdin?: string; cwd?: string } = {}): Promise<Run> {
  const sink = { out: '', err: '' };
  const io: Io = {
    out: (t) => (sink.out += t),
    err: (t) => (sink.err += t),
    env,
    cwd: options.cwd ?? repo,
    tty: false,
    now: () => NOW,
    ...(options.stdin === undefined ? {} : { stdin: () => options.stdin ?? '' }),
  };
  const code = await main(args, io);
  return { code, ...sink };
}
const json = (r: Run): Record<string, unknown> => JSON.parse(r.out) as Record<string, unknown>;

const submission = (
  rid: string,
  ...items: { severity?: string; text: string; file?: string; line?: number }[]
): string =>
  JSON.stringify({
    review_id: rid,
    reviewer: 'codex',
    findings: items.map((i) => ({ severity: 'medium', file: 'b.txt', line: 1, ...i })),
  });

/** Requests a review and returns its id. */
async function request(...args: string[]): Promise<string> {
  const r = await run(['review', 'request', '--to', 'codex', '--json', ...args]);
  expect(r.code, r.err + r.out).toBe(EXIT.ok);
  return json(r)['review'] as string;
}

describe('review request', () => {
  realGit('builds test repositories without starting git maintenance', () => {
    const dir = path.join(root, 'no-maintenance');
    mkdirSync(dir);
    g(dir, 'init', '-q');
    writeFileSync(path.join(dir, 'a.txt'), 'one\n');
    g(dir, 'add', '.');
    const trace = path.join(root, 'no-maintenance.trace.json');
    gWith({ GIT_TRACE2_EVENT: trace }, dir, 'commit', '-q', '-m', 'first');
    const events = readFileSync(trace, 'utf8').split('\n');
    expect(events.some((e) => e.includes('"event":"exit"'))).toBe(true);
    expect(events.filter((e) => e.includes('"event":"child_start"'))).toEqual([]);
  });

  realGit('writes a brief, records the request and prints how to hand it over', async () => {
    const r = await run(['review', 'request', '--to', 'codex']);
    expect(r.code).toBe(EXIT.ok);
    const rid = /Review (r[0-9A-Z]{8}) requested for codex\./.exec(r.out)?.[1] ?? '';
    expect(rid).not.toBe('');
    // The brief is reported at its real path: a temporary folder can sit behind a symlink
    // (macOS /var is /private/var) or have a short name (Windows RUNNER~1).
    const brief = path.join(realpathSync.native(repo), '.relaybook', 'local', `REVIEW-${rid}.md`);
    expect(r.out).toContain(`Brief: ${brief}`);
    expect(existsSync(brief)).toBe(true);
    expect(realpathSync.native(brief)).toBe(brief);
    expect(r.out).toContain(`relay_review_status with review_id "${rid}"`);
    expect(r.out).toContain('relaybook review import');
    // With no index there are no sessions, and the brief says so.
    expect(readFileSync(brief, 'utf8')).toContain('Intent: not included');
    expect(g(repo, 'status', '--porcelain').trim()).toBe('');
    expect(r.err).toBe('');
  });

  realGit(
    'run from a symlinked path, writes the brief at the real path and git ignores it',
    async () => {
      const link = path.join(root, 'linked-repo');
      symlinkSync(repo, link, 'junction');
      const r = await run(['review', 'request', '--to', 'codex', '--json'], { cwd: link });
      expect(r.code, r.err + r.out).toBe(EXIT.ok);
      const out = json(r);
      const real = realpathSync.native(repo);
      const brief = String(out['briefPath']);
      // The reported path is the real one, under the real repository, not under the link.
      expect(path.dirname(brief)).toBe(path.join(real, '.relaybook', 'local'));
      expect(brief.startsWith(link)).toBe(false);
      expect(existsSync(brief)).toBe(true);
      // Git sees nothing in either folder, and the folder holds only the brief and its .gitignore.
      expect(g(repo, 'status', '--porcelain').trim()).toBe('');
      expect(readdirSync(path.join(repo, '.relaybook', 'local')).sort()).toEqual([
        '.gitignore',
        path.basename(brief),
      ]);
    },
  );

  realGit('prints a json result with the facts it recorded', async () => {
    const r = await run(['review', 'request', '--json']);
    const j = json(r);
    expect(j).toMatchObject({ branch: 'feature/x', head, dirty: false, toTool: null });
    expect(j['base']).toMatchObject({ ref: 'main' });
  });

  realGit('says what an uncommitted change means for the reviewer', async () => {
    writeFileSync(path.join(repo, 'wip.txt'), 'x\n');
    const r = await run(['review', 'request']);
    expect(r.out).toContain('uncommitted changes');
  });

  realGit(
    'refuses a missing base, a bad tool and a folder outside a repository, with a fix line',
    async () => {
      const base = await run(['review', 'request', '--base', 'nope']);
      expect(base.code).toBe(EXIT.usage);
      expect(base.err).toContain('Fix:');
      const tool = await run(['review', 'request', '--to', 'nobody']);
      expect(tool.code).toBe(EXIT.usage);
      const plain = path.join(root, 'plain');
      mkdirSync(plain);
      const outside = await run(['review', 'request'], { cwd: plain });
      expect(outside.code).toBe(EXIT.usage);
      expect(outside.err).toContain('not in a git repository');
      const j = await run(['review', 'request', '--base', 'nope', '--json']);
      expect(json(j)['error']).toMatchObject({ code: 'review.invalid' });
    },
  );
});

describe('review list and show', () => {
  realGit('says so when there are no reviews', async () => {
    const r = await run(['review', 'list']);
    expect(r.code).toBe(EXIT.ok);
    expect(r.out).toContain('No reviews in this project.');
    expect(json(await run(['review', 'list', '--json']))['reviews']).toEqual([]);
  });

  realGit(
    'lists reviews newest first with counts, and marks reviewers as self-reported',
    async () => {
      const first = await request();
      const second = await request();
      await run(['review', 'import', first, '--json'], {
        stdin: submission(first, { text: 'one' }, { text: 'two', severity: 'high' }),
      });
      const r = await run(['review', 'list']);
      const lines = r.out.split('\n').filter(Boolean);
      expect(lines).toHaveLength(2);
      expect(r.out).toContain(
        `${first}  just now  feature/x  for codex  from codex (self-reported)  2 open, 0 resolved, 0 dismissed`,
      );
      expect(lines.some((l) => l.startsWith(second) && l.includes('no findings'))).toBe(true);
      const j = json(await run(['review', 'list', '--json']));
      expect(
        (j['reviews'] as { review: string; open: number }[]).map((x) => x.review).sort(),
      ).toEqual([first, second].sort());
    },
  );

  realGit('shows a review with its findings grouped by reviewer, and takes a prefix', async () => {
    const rid = await request();
    await run(['review', 'import', rid], {
      stdin: submission(
        rid,
        { text: 'null deref', severity: 'high' },
        { text: 'typo', severity: 'low' },
      ),
    });
    const r = await run(['review', 'show', rid.slice(0, 5).toLowerCase()]);
    expect(r.code).toBe(EXIT.ok);
    expect(r.out).toContain(`Review ${rid}`);
    expect(r.out).toContain('Branch: feature/x');
    expect(r.out).toContain('Findings: 2 (2 open, 0 resolved, 0 dismissed)');
    expect(r.out).toContain('codex (self-reported; client cli-import): 1 high, 1 low');
    expect(r.out).toMatch(/\[high\] r[0-9A-Z]{8}-[0-9a-f]{10} b\.txt:1 \(open\) null deref/);
    const j = json(await run(['review', 'show', rid, '--json']));
    expect(j['counts']).toEqual({ open: 2, resolved: 0, dismissed: 0 });
    expect(j['findings']).toHaveLength(2);
  });

  realGit('refuses an unknown review, and a prefix that is too short or fits two', async () => {
    const a = await request();
    const unknown = await run(['review', 'show', 'rZZZZZZZZ']);
    expect(unknown.code).toBe(EXIT.usage);
    expect(unknown.err).toContain('There is no review');
    expect(unknown.err).toContain('Fix: List the reviews');
    expect((await run(['review', 'show', 'r'])).code).toBe(EXIT.usage);
    const b = await request();
    let shared = 0;
    while (shared < a.length && a[shared] === b[shared]) shared++;
    if (shared >= 3) {
      const many = await run(['review', 'show', a.slice(0, shared)]);
      expect(many.err).toContain('starts more than one review');
    }
  });

  realGit(
    'prints no control character of stored text, even from a log edited by hand',
    async () => {
      const rid = await request();
      await run(['review', 'import', rid], { stdin: submission(rid, { text: 'plain text' }) });
      const home = homeAt(env['RELAYBOOK_HOME'] ?? '');
      const file = path.join(home.reviews, path.basename(readdirLog(home.reviews)));
      const esc = String.fromCharCode(0x1b);
      writeFileSync(
        file,
        readFileSync(file, 'utf8').replace('"manual"', JSON.stringify(`man${esc}[31mual`)),
      );
      const r = await run(['review', 'show', rid]);
      expect(r.out).not.toContain(esc);
    },
  );
});

function readdirLog(dir: string): string {
  return readdirSync(dir).find((n) => n.endsWith('.jsonl')) ?? '';
}

describe('review import', () => {
  realGit(
    'files findings from stdin and from a file, and adds nothing the second time',
    async () => {
      const rid = await request();
      const first = await run(['review', 'import', rid], {
        stdin: submission(rid, { text: 'from stdin' }),
      });
      expect(first.code).toBe(EXIT.ok);
      expect(first.out).toContain(`Filed 1 new finding on review ${rid}.`);
      const file = path.join(root, 'findings.json');
      writeFileSync(file, submission(rid, { text: 'from stdin' }, { text: 'from a file' }));
      const second = await run(['review', 'import', rid, '--file', file, '--json']);
      const j = json(second);
      expect((j['findings'] as { status: string }[]).map((f) => f.status)).toEqual([
        'existing',
        'new',
      ]);
      const again = await run(['review', 'import', rid, '--file', file]);
      expect(again.out).toContain('Nothing new');
    },
  );

  realGit('leaves review_id and reviewer out of the file, which import fills in', async () => {
    const rid = await request();
    const file = path.join(root, 'bare.json');
    writeFileSync(file, JSON.stringify({ findings: [{ severity: 'low', text: 'bare' }] }));
    const r = await run(['review', 'import', rid, '--file', file]);
    expect(r.code).toBe(EXIT.ok);
    const shown = await run(['review', 'show', rid]);
    expect(shown.out).toContain('manual');
  });

  realGit('refuses bad input before filing anything', async () => {
    const rid = await request();
    const bad: [string, string][] = [
      ['not json', 'not valid JSON'],
      [JSON.stringify({ findings: [] }), 'findings'],
      [JSON.stringify({ findings: [{ severity: 'low', text: 'x' }], extra: 1 }), 'not allowed'],
      [
        JSON.stringify({ review_id: 'rZZZZZZZZ', findings: [{ severity: 'low', text: 'x' }] }),
        'review_id',
      ],
      [JSON.stringify({ findings: [{ severity: 'low', text: 'x'.repeat(2_001) }] }), 'text'],
    ];
    for (const [stdin, why] of bad) {
      const r = await run(['review', 'import', rid], { stdin });
      expect(r.code, stdin.slice(0, 40)).toBe(EXIT.usage);
      expect(r.err).toContain(why);
    }
    expect(json(await run(['review', 'list', '--json']))['reviews']).toMatchObject([{ open: 0 }]);
  });

  realGit('refuses a file that is missing, is a folder, or is over 1 MiB', async () => {
    const rid = await request();
    expect(
      (await run(['review', 'import', rid, '--file', path.join(root, 'none.json')])).code,
    ).toBe(EXIT.usage);
    expect((await run(['review', 'import', rid, '--file', root])).err).toContain(
      'not a plain file',
    );
    const big = path.join(root, 'big.json');
    writeFileSync(big, ' '.repeat(1_048_577));
    const r = await run(['review', 'import', rid, '--file', big]);
    expect(r.code).toBe(EXIT.usage);
    expect(r.err).toContain('larger than');
  });

  realGit('masks a secret in a finding before it is stored, and in what it prints', async () => {
    const rid = await request();
    const r = await run(['review', 'import', rid], {
      stdin: submission(rid, { text: `key ${SECRET} committed` }),
    });
    expect(r.out).not.toContain(SECRET);
    const home = homeAt(env['RELAYBOOK_HOME'] ?? '');
    const logText = readFileSync(path.join(home.reviews, readdirLog(home.reviews)), 'utf8');
    expect(logText).not.toContain(SECRET);
    expect(logText).toContain('[masked:');
    expect(reviewLogFile(home, 'x')).toContain('reviews');
  });

  realGit('says busy with exit 3 while another writer holds the review log', async () => {
    const rid = await request();
    const home = homeAt(env['RELAYBOOK_HOME'] ?? '');
    const held = acquireLock(home.reviewLock);
    try {
      const r = await run(['review', 'import', rid], { stdin: submission(rid, { text: 'x' }) });
      expect(r.code).toBe(EXIT.busy);
      expect(r.err).toContain('Fix:');
    } finally {
      held.release();
    }
  });
});

describe('review resolve and dismiss', () => {
  async function filed(): Promise<{ rid: string; fid: string }> {
    const rid = await request();
    const r = await run(['review', 'import', rid, '--json'], {
      stdin: submission(rid, { text: 'to handle' }),
    });
    const fid = (json(r)['findings'] as { fid: string }[])[0]?.fid ?? '';
    return { rid, fid };
  }

  realGit(
    'resolves with a commit that exists, stores the full id, and repeats as a no-op',
    async () => {
      const { rid, fid } = await filed();
      const r = await run(['review', 'resolve', fid, '--commit', head.slice(0, 9), '--json']);
      expect(r.code).toBe(EXIT.ok);
      expect(json(r)).toMatchObject({
        finding: fid,
        status: 'resolved',
        commit: head,
        changed: true,
      });
      const shown = json(await run(['review', 'show', rid, '--json']));
      expect((shown['findings'] as { commit: string }[])[0]?.commit).toBe(head);
      const again = await run(['review', 'resolve', fid, '--commit', head]);
      expect(again.out).toContain('already resolved');
    },
  );

  realGit('resolves with no commit, and takes a prefix of the finding id', async () => {
    const { fid } = await filed();
    const r = await run(['review', 'resolve', fid.slice(0, 14)]);
    expect(r.out).toContain(`Resolved ${fid}.`);
  });

  realGit('refuses a commit that is not in this repository or is not written as one', async () => {
    const { fid } = await filed();
    for (const sha of ['deadbeef', 'zzzzzzz', 'abc', 'main', `${head}0000`]) {
      const r = await run(['review', 'resolve', fid, '--commit', sha]);
      expect(r.code, sha).toBe(EXIT.usage);
      expect(r.err).toContain('Fix:');
    }
    const shown = await run(['review', 'show', fid.slice(0, 9)]);
    expect(shown.out).toContain('(open)');
  });

  realGit('dismisses with a reason that is required, masked and on one line', async () => {
    const { rid, fid } = await filed();
    expect((await run(['review', 'dismiss', fid])).code).toBe(EXIT.usage);
    expect((await run(['review', 'dismiss', fid, '--reason', '  '])).code).toBe(EXIT.usage);
    const r = await run(['review', 'dismiss', fid, '--reason', `by design ${SECRET}\nsecond line`]);
    expect(r.code).toBe(EXIT.ok);
    const shown = await run(['review', 'show', rid]);
    expect(shown.out).toContain('(dismissed: by design');
    expect(shown.out).not.toContain(SECRET);
    expect(
      (await run(['review', 'dismiss', fid, '--reason', `by design ${SECRET}\nsecond line`])).out,
    ).toContain('nothing changed');
  });

  realGit('refuses a finding that is not on record, and a flag that does not belong', async () => {
    await filed();
    const none = await run(['review', 'resolve', 'rZZZZZZZZ-0123456789']);
    expect(none.code).toBe(EXIT.usage);
    expect(none.err).toContain('There is no finding');
    expect((await run(['review', 'resolve', 'rZZZ', '--reason', 'x'])).code).toBe(EXIT.usage);
    expect((await run(['review', 'dismiss', 'rZZZ', '--commit', head])).code).toBe(EXIT.usage);
  });
});

describe('usage', () => {
  it('prints help for review, and refuses an unknown sub-command or a missing id', async () => {
    const help = await run(['review', '--help']);
    expect(help.code).toBe(EXIT.ok);
    expect(help.out).toContain('request');
    expect(help.out).toContain('self-reported');
    const top = await run(['--help']);
    expect(top.out).toContain('review <command>');
    expect((await run(['review', 'explode'])).code).toBe(EXIT.usage);
    expect((await run(['review', 'show'])).code).toBe(EXIT.usage);
    expect((await run(['review', 'show', 'a', 'b'])).code).toBe(EXIT.usage);
  });
});

describe('the hint when the brief has no intent', () => {
  it('says how many sessions were close in time, and asks for --session', () => {
    const text = intentMissing('3 candidate sessions; pass --session');
    expect(text).toContain('3 candidate sessions were close in time');
    expect(text).toContain('--session <id>');
    expect(text).not.toContain('none is indexed');
  });

  it('points at `relaybook sync` when there is nothing to pick from', () => {
    for (const why of [
      'no index yet; run `relaybook sync` first',
      'the sessions could not be read',
      null,
    ]) {
      const text = intentMissing(why);
      expect(text).toContain('none is indexed yet');
      expect(text).toContain('relaybook sync');
    }
  });
});
