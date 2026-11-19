// What `review list` and `review show` print. The log holds text a reviewer wrote, a masking
// rule may have been added since it was stored, and a log can be edited by hand, so output is
// masked again with the rules in force now and loses escape and bidirectional characters.

import { appendReviewRecords, homeAt, Masker, ProjectResolver, recordBase } from '@relaybook/core';
import type { ReviewEnv } from '@relaybook/core';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Io } from './io.ts';
import { EXIT, printable } from './io.ts';
import { main } from './main.ts';

const RID = 'rABCDEFGH';
const TOKEN = 'CORP_TOKEN_99887766';
const BIDI = String.fromCodePoint(0x202e);
const ISO = String.fromCodePoint(0x2066);
const ESC = String.fromCharCode(0x1b);

let root: string;
let work: string;
let env: NodeJS.ProcessEnv;
let home: ReturnType<typeof homeAt>;

beforeEach(async () => {
  root = mkdtempSync(path.join(tmpdir(), 'rb-review-output-'));
  work = path.join(root, 'work');
  mkdirSync(work);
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
  home = homeAt(path.join(root, 'home'));
  // A log written before any rule existed, holding what a hand edit or an older version
  // could leave in it: a secret of a shape only a later rule knows, and unclean characters.
  const before = new Masker();
  const project = before.mask(new ProjectResolver().resolve(work).id);
  const renv: ReviewEnv = { home, masker: before, project, now: () => Date.UTC(2026, 10, 17) };
  const fid = `${RID}-0123456789`;
  await appendReviewRecords(renv, () => ({
    records: [
      {
        ...recordBase(renv, RID),
        kind: 'review.request',
        project,
        branch: `feat/${BIDI}x-${TOKEN}`,
        base: { ref: `main${ISO}`, sha: 'a'.repeat(40) },
        head: 'b'.repeat(40),
        dirty: false,
        from: null,
        toTool: 'codex',
        briefPath: `/work/.relaybook/local/REVIEW-${TOKEN}.md`,
        brief: `# brief ${TOKEN}`,
      },
      {
        ...recordBase(renv, RID),
        kind: 'review.findings',
        reviewer: 'codex',
        client: `client-${BIDI}-${TOKEN}`,
        findings: [
          {
            fid,
            severity: 'high',
            file: `src/${TOKEN}.ts`,
            line: 3,
            text: `leaks ${TOKEN} ${ESC}[31mred${ESC}[0m ${BIDI}reversed`,
          },
        ],
      },
    ],
    result: undefined,
  }));
  writeFileSync(
    path.join(root, 'home', 'config.json'),
    JSON.stringify({
      schema: 1,
      mask: { rules: [{ id: 'corp', pattern: 'CORP_TOKEN_[0-9]{1,20}' }] },
    }),
  );
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

async function run(args: string[]): Promise<{ code: number; out: string; err: string }> {
  const sink = { out: '', err: '' };
  const io: Io = {
    out: (t) => (sink.out += t),
    err: (t) => (sink.err += t),
    env,
    cwd: work,
    tty: false,
    now: () => Date.UTC(2026, 10, 18),
  };
  const code = await main(args, io);
  return { code, ...sink };
}

const clean = (out: string): void => {
  expect(out).not.toContain(TOKEN);
  expect(out).not.toContain(BIDI);
  expect(out).not.toContain(ISO);
  expect(out).not.toContain(ESC);
};

describe('review output, with a rule added after the review was stored', () => {
  it('masks and cleans `review show` as text', async () => {
    const r = await run(['review', 'show', RID]);
    expect(r.code).toBe(EXIT.ok);
    clean(r.out);
    expect(r.out).toContain('[masked:user-corp]');
    expect(r.out).toContain('leaks');
  });

  it('masks and cleans `review show --json`, in every field', async () => {
    const r = await run(['review', 'show', RID, '--json']);
    expect(r.code).toBe(EXIT.ok);
    clean(r.out);
    const j = JSON.parse(r.out) as {
      branch: string;
      findings: { text: string; client: string; file: string }[];
    };
    expect(j.branch).toContain('[masked:user-corp]');
    expect(j.findings[0]?.text).toContain('[masked:user-corp]');
    expect(j.findings[0]?.client).toContain('[masked:user-corp]');
    expect(j.findings[0]?.file).toContain('[masked:user-corp]');
  });

  it('masks and cleans `review list`, as text and as JSON', async () => {
    for (const args of [
      ['review', 'list'],
      ['review', 'list', '--json'],
    ]) {
      const r = await run(args);
      expect(r.code, args.join(' ')).toBe(EXIT.ok);
      clean(r.out);
      expect(r.out, args.join(' ')).toContain('[masked:user-corp]');
    }
  });
});

describe('printable', () => {
  it('replaces control and bidirectional characters, and keeps line breaks and tabs', () => {
    expect(printable(`a${ESC}b${BIDI}c${ISO}d\ne\tf`)).toBe('a?b?c?d\ne\tf');
  });
});
