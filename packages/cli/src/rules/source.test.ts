import { Masker } from '@relaybook/core';
import { describe, expect, it } from 'vitest';
import { enabledTargets, parseSource, secretWarnings, unusedSections } from './source.ts';
import type { ParsedSource } from './source.ts';
import { renderFor } from './render.ts';

const bytes = (s: string): Buffer => Buffer.from(s, 'utf8');

function ok(text: string): ParsedSource {
  const r = parseSource(bytes(text));
  if (!r.ok) throw new Error(JSON.stringify(r.issues));
  return r.source;
}

function issues(
  input: string | Uint8Array,
): { message: string; line: number | null; column: number | null }[] {
  const r = parseSource(typeof input === 'string' ? bytes(input) : input);
  expect(r.ok).toBe(false);
  return r.issues;
}

describe('front matter', () => {
  it('has none: no targets, and the whole file is the body', () => {
    const s = ok('# Rules\n\nBe kind.\n');
    expect(s.targets).toBeNull();
    expect(s.lines.map((l) => l.text)).toEqual(['# Rules', '', 'Be kind.']);
  });

  it('reads a block list and an inline list', () => {
    expect(ok('---\ntargets:\n  - codex\n  - claude-code\n---\nx\n').targets).toEqual([
      'codex',
      'claude-code',
    ]);
    expect(ok('---\ntargets: [claude-code, codex]\n---\nx\n').targets).toEqual([
      'claude-code',
      'codex',
    ]);
    expect(ok('---\n# a comment\n\ntargets: [codex]\n---\nx\n').targets).toEqual(['codex']);
  });

  it('keeps a byte order mark and works with CRLF', () => {
    const s = ok('\uFEFF---\r\ntargets: [codex]\r\n---\r\nrules\r\n');
    expect(s.targets).toEqual(['codex']);
    expect(s.eol).toBe('\r\n');
    expect(s.text.slice(0, s.bodyStart)).toBe('\uFEFF---\r\ntargets: [codex]\r\n---\r\n');
    expect(s.lines.map((l) => l.text)).toEqual(['rules']);
  });

  it('refuses an unknown key, an unknown or repeated id, an empty list and a repeat of targets', () => {
    expect(issues('---\nname: x\n---\nrules\n')[0]).toMatchObject({ line: 2, column: 1 });
    expect(issues('---\ntargets: [cursor]\n---\nrules\n')[0]?.message).toContain('cursor');
    expect(issues('---\ntargets: [codex, codex]\n---\nrules\n')[0]?.message).toContain('twice');
    expect(issues('---\ntargets: []\n---\nrules\n')[0]?.message).toContain('empty');
    expect(issues('---\ntargets:\n---\nrules\n')[0]?.message).toContain('empty');
    expect(issues('---\ntargets: [codex]\ntargets: [codex]\n---\nrules\n')[0]?.message).toContain(
      'twice',
    );
    expect(issues('---\ntargets: codex\n---\nrules\n')[0]?.message).toContain('list');
  });

  it('refuses front matter that is never closed or is over 16 KiB', () => {
    expect(issues('---\ntargets: [codex]\nrules\n')[0]?.message).toContain('never closed');
    const long = `---\n${'# x\n'.repeat(5_000)}targets: [codex]\n---\nrules\n`;
    expect(issues(long)[0]?.message).toContain('16 KiB');
  });
});

describe('the characters and words a source may hold', () => {
  it('refuses a NUL, a control character and ESC, with line and column', () => {
    expect(issues('ok\nab\0c\n')[0]).toMatchObject({ line: 2, column: 3 });
    expect(issues('one\u0001\n')[0]).toMatchObject({ line: 1, column: 4 });
    expect(issues('a\n\u001b[31mred\n')[0]).toMatchObject({ line: 2, column: 1 });
  });

  it('allows tab, CR, and ordinary text in any script', () => {
    ok('tab\there\r\nемодзи 🙂 日本語\r\n');
  });

  it('refuses text direction controls, including the left and right marks', () => {
    for (const cp of ['\u061C', '\u200E', '\u200F', '\u202A', '\u202E', '\u2066', '\u2069']) {
      const r = issues(`a${cp}b\n`);
      expect(r[0]).toMatchObject({ line: 1, column: 2 });
    }
  });

  it('refuses text over 256 KiB and bytes that are not UTF-8, with a position', () => {
    expect(issues(Buffer.alloc(256 * 1024 + 1, 'a'))[0]?.message).toContain('256 KiB');
    const r = issues(Buffer.from([0x61, 0x0a, 0x62, 0xff, 0x0a]));
    expect(r[0]).toMatchObject({ line: 2, column: 2 });
    // An overlong form and a surrogate are invalid too.
    expect(issues(Buffer.from([0xc0, 0x80]))[0]?.message).toContain('UTF-8');
    expect(issues(Buffer.from([0xed, 0xa0, 0x80]))[0]?.message).toContain('UTF-8');
    expect(issues(Buffer.from([0xe2, 0x82]))[0]?.message).toContain('UTF-8');
  });

  it('refuses any line with marker words, except the end-only directive', () => {
    for (const line of [
      '<!-- relaybook:start (managed, edit .relaybook/rules.md instead) -->',
      '<!-- relaybook:end -->',
      'see relaybook:hash for details',
      'use `relaybook:start` carefully',
    ])
      expect(issues(`a\n${line}\n`)[0]).toMatchObject({ line: 2 });
    // Inside a code block too: the check is on every line.
    expect(issues('```\n<!-- relaybook:end -->\n```\n')[0]).toMatchObject({ line: 2 });
  });

  it('points the column at marker text in any letter case', () => {
    const marker = (text: string) => issues(text).find((i) => i.message.includes('marker text'));
    expect(marker('a\n<!-- relaybook:end -->\n')).toMatchObject({ line: 2, column: 6 });
    expect(marker('a\n<!-- RELAYBOOK:END -->\n')).toMatchObject({ line: 2, column: 6 });
    expect(marker('a\nsee Relaybook:Hash here\n')).toMatchObject({ line: 2, column: 5 });
  });

  it('refuses a line that looks like a directive but is not exact', () => {
    expect(issues('<!--relaybook:only codex-->\n')[0]?.message).toContain('not spelt exactly');
    expect(issues('<!-- Relaybook:only codex -->\n')[0]?.message).toContain('not spelt exactly');
    expect(issues('  <!-- relaybook:foo -->\n')[0]?.message).toContain('not spelt exactly');
  });

  it('allows a spelled-out directive inside a code block', () => {
    const s = ok('```\n<!-- relaybook:only codex -->\n```\n');
    expect(s.sections).toEqual([]);
  });

  it('refuses a line a conflicted merge leaves, since it would make a block unreadable', () => {
    for (const line of ['<<<<<<< HEAD', '=======', '>>>>>>> branch'])
      expect(issues(`Title\n${line}\n`)[0]).toMatchObject({ line: 2, column: 1 });
    ok('Title\n--------\n====\n');
  });

  it('reports every problem, sorted by position', () => {
    const r = issues('---\nx: 1\n---\na\0b\n<<<<<<< HEAD\n');
    expect(r.map((i) => i.line)).toEqual([2, 4, 5]);
  });

  it('refuses a file with no rules in it', () => {
    expect(issues('---\ntargets: [codex]\n---\n\n\n')[0]?.message).toContain('no rules');
    expect(issues('')[0]?.message).toContain('no rules');
  });
});

describe('sections for one tool', () => {
  const text = [
    'for all',
    '<!-- relaybook:only claude-code -->',
    'only claude',
    '<!-- relaybook:end-only -->',
    '<!-- relaybook:only codex -->',
    'only codex',
    '<!-- relaybook:end-only -->',
    'also all',
    '',
  ].join('\n');

  it('keeps a tool its own sections and drops the others and the directive lines', () => {
    const s = ok(text);
    expect(renderFor(s, 'claude-code').body).toBe('for all\nonly claude\nalso all\n');
    expect(renderFor(s, 'codex').body).toBe('for all\nonly codex\nalso all\n');
    expect(s.sections).toEqual([
      { id: 'claude-code', line: 2 },
      { id: 'codex', line: 5 },
    ]);
  });

  it('refuses a nested section, an unknown id, an unclosed one and a stray end', () => {
    expect(
      issues(
        'a\n<!-- relaybook:only codex -->\n<!-- relaybook:only claude-code -->\nx\n<!-- relaybook:end-only -->\n',
      )[0]?.message,
    ).toContain('inside another');
    expect(
      issues('a\n<!-- relaybook:only cursor -->\nx\n<!-- relaybook:end-only -->\n')[0]?.message,
    ).toContain('cursor');
    expect(issues('a\n<!-- relaybook:only codex -->\nx\n')[0]).toMatchObject({
      line: 2,
      message: expect.stringContaining('never closed') as string,
    });
    expect(issues('a\n<!-- relaybook:end-only -->\n')[0]?.message).toContain('closes no section');
  });

  it('tells which sections belong to a tool that is not enabled', () => {
    const s = ok(text);
    const enabled = enabledTargets(s, new Set(['codex']));
    expect(unusedSections(s, enabled)).toEqual([{ id: 'claude-code', line: 2 }]);
  });

  it('refuses a render that leaves a code fence open', () => {
    const open = [
      'a',
      '<!-- relaybook:only codex -->',
      '```js',
      '<!-- relaybook:end-only -->',
      '```',
      '',
    ].join('\n');
    // The fence opens in the codex section and closes outside it: for codex it closes, for
    // claude-code the closing fence is a lone one that opens a new, unclosed fence.
    const r = issues(open);
    expect(r.some((i) => i.message.includes('never closed'))).toBe(true);
    expect(issues('```\nnever closed\n')[0]).toMatchObject({ line: 1 });
  });
});

describe('which tools are enabled', () => {
  it('lists them with the front matter and creates them when missing', () => {
    const s = ok('---\ntargets: [codex]\n---\nx\n');
    expect(enabledTargets(s, new Set())).toEqual([{ id: 'codex', explicit: true }]);
  });

  it('takes only the files that exist when the source lists none', () => {
    const s = ok('x\n');
    expect(enabledTargets(s, new Set(['codex']))).toEqual([{ id: 'codex', explicit: false }]);
    expect(enabledTargets(s, new Set(['codex', 'claude-code']))).toEqual([
      { id: 'claude-code', explicit: false },
      { id: 'codex', explicit: false },
    ]);
    expect(enabledTargets(s, new Set())).toEqual([]);
  });
});

describe('secrets in the source', () => {
  it('names the rule and the line, and never the match', () => {
    const key = ['AKIA', 'IOSFODNN7', 'EXAMPLE'].join('');
    const text = `rules\nuse ${key} here\n`;
    const found = secretWarnings(text, new Masker());
    expect(found).toHaveLength(1);
    expect(found[0]?.line).toBe(2);
    expect(JSON.stringify(found)).not.toContain(key);
    expect(secretWarnings('nothing to see\n', new Masker())).toEqual([]);
  });
});

describe('text that would make a managed block unreadable', () => {
  it('refuses marker words in any letter case', () => {
    for (const line of ['<!-- RELAYBOOK:END -->', '<!-- Relaybook:Start -->', 'see RelayBook:Hash'])
      expect(issues(`a\n${line}\n`)[0]).toMatchObject({ line: 2 });
  });

  it('refuses a marker-like line in a code block, except the exact tool section lines', () => {
    expect(issues('```\n<!-- relaybook:note -->\n```\n')[0]).toMatchObject({ line: 2 });
    expect(issues('```\n  <!--relaybook:only codex-->\n```\n')[0]).toMatchObject({ line: 2 });
    expect(issues('```\n<!-- relaybook:end-only -->  \n```\n')[0]).toMatchObject({ line: 2 });
    ok('```\n<!-- relaybook:only codex -->\n<!-- relaybook:end-only -->\n```\n');
  });
});
