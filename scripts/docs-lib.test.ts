import { describe, expect, it } from 'vitest';
import {
  ACCOUNT_ID,
  anchors,
  controlLines,
  htmlRefs,
  prose,
  slug,
  SVG_UNSAFE,
  unfencedLines,
} from './docs-lib.ts';

const texts = (lines: { text: string }[]): string[] => lines.map((l) => l.text);

describe('unfencedLines', () => {
  it('drops a fenced block and keeps the line numbers of the rest', () => {
    const md = ['before', '```bash', 'inside', '```', 'after'].join('\n');
    expect(unfencedLines(md)).toEqual([
      { line: 1, text: 'before' },
      { line: 5, text: 'after' },
    ]);
  });

  it('keeps inline code as written', () => {
    expect(texts(unfencedLines('use `relaybook sync` here'))).toEqual([
      'use `relaybook sync` here',
    ]);
  });

  it('does not close a four-backtick fence at a three-backtick line inside it', () => {
    const md = ['````md', '```bash', 'seamless', '```', 'still inside', '````', 'after'].join('\n');
    expect(texts(unfencedLines(md))).toEqual(['after']);
  });

  it('does not close a fence at a line of the other fence character', () => {
    const md = ['```', '~~~', 'inside', '```', 'after'].join('\n');
    expect(texts(unfencedLines(md))).toEqual(['after']);
  });

  it('does not close a fence at a line that has text after the marks', () => {
    const md = ['```', '```bash', 'inside', '```', 'after'].join('\n');
    expect(texts(unfencedLines(md))).toEqual(['after']);
  });

  it('closes a fence at a longer run of the same character', () => {
    const md = ['```', 'inside', '`````', 'after'].join('\n');
    expect(texts(unfencedLines(md))).toEqual(['after']);
  });

  it('closes a fence with trailing spaces and reads CRLF text', () => {
    const md = ['~~~', 'inside', '~~~  ', 'after'].join('\r\n');
    expect(texts(unfencedLines(md))).toEqual(['after']);
  });

  it('does not treat a backtick span that starts with three backticks as a fence', () => {
    expect(texts(unfencedLines('``` not a fence ```\nnext'))).toEqual([
      '``` not a fence ```',
      'next',
    ]);
  });

  it('treats an unclosed fence as running to the end', () => {
    expect(texts(unfencedLines('a\n```\nb\nc'))).toEqual(['a']);
  });
});

describe('prose', () => {
  it('blanks inline code and keeps its width', () => {
    const [l] = prose('say `seamless` now');
    expect(l?.text).toBe('say            now');
    expect(l?.text.length).toBe('say `seamless` now'.length);
  });

  it('skips words inside a nested fence', () => {
    const md = ['````md', '```bash', 'seamless', '```', '````'].join('\n');
    expect(prose(md)).toEqual([]);
  });
});

describe('slug and anchors', () => {
  it('keeps the word inside backticks the way GitHub does', () => {
    expect(slug("4. `connect` changes a file it shouldn't")).toBe(
      '4-connect-changes-a-file-it-shouldnt',
    );
    expect([...anchors("### 4. `connect` changes a file it shouldn't")]).toEqual([
      '4-connect-changes-a-file-it-shouldnt',
    ]);
  });

  it('gives a heading that is only code its word', () => {
    expect([...anchors('## `relaybook rules`')]).toEqual(['relaybook-rules']);
  });

  it('numbers repeated headings', () => {
    expect([...anchors('# Notes\n\n## Notes\n\n## Notes')]).toEqual([
      'notes',
      'notes-1',
      'notes-2',
    ]);
  });

  it('keeps a link heading by its text', () => {
    expect([...anchors('## [Hooks](hooks.md) and `spool`')]).toEqual(['hooks-and-spool']);
  });

  it('ignores a heading inside a fenced block, even a nested one', () => {
    const md = [
      '# Real',
      '````md',
      '```bash',
      '# Fake',
      '```',
      '# Also fake',
      '````',
      '# After',
    ].join('\n');
    expect([...anchors(md)]).toEqual(['real', 'after']);
  });
});

describe('SVG_UNSAFE', () => {
  it.each([
    '<script>alert(1)</script>',
    '<foreignObject><div/></foreignObject>',
    '<svg onload="x()">',
    "<svg onload = 'x()'>",
    '<svg OnClick  =  "x()">',
    '<a href="https://example.test/">',
    "<a href='https://example.test/'>",
    '<a href = "http://example.test/">',
    '<a href="//example.test/x">',
    '<a href="javascript:alert(1)">',
    "<a href='data:text/html,hi'>",
    '<a xlink:href="https://example.test/">',
    '<image href=https://example.test/x.png>',
  ])('flags %s', (svg) => {
    expect(SVG_UNSAFE.test(svg)).toBe(true);
  });

  it.each([
    '<svg viewBox="0 0 10 10" xmlns="http://www.w3.org/2000/svg">',
    '<text x="4" y="5">on the left of it</text>',
    '<text>phone = a number</text>',
    '<use href="#arrow"/>',
    '<path d="M0 0h10" fill="none"/>',
  ])('lets %s through', (svg) => {
    expect(SVG_UNSAFE.test(svg)).toBe(false);
  });
});

describe('ACCOUNT_ID', () => {
  it.each([
    'S-1-5-21-1004336348-1177238915-682003330-1001',
    'Account S-1-15-3-2968813833-811790644.',
    'others: S-1-5-21-1-2-3-500, S-1-15-3-1024-1',
  ])('flags %s', (text) => {
    expect(ACCOUNT_ID.test(text)).toBe(true);
  });

  it.each(['S-1-5-18', 'S-1-5-32-544', 'S-1-5-21-<domain>-<rid>', 'a list of S-1 things'])(
    'lets %s through',
    (text) => {
      expect(ACCOUNT_ID.test(text)).toBe(false);
    },
  );
});

describe('controlLines', () => {
  it('finds a backspace, escape or NUL, and allows tabs and both line ends', () => {
    expect(controlLines('a\tb\r\nc\n')).toEqual([]);
    // How a Windows path looks after "\b" in "...\relaybook\dist\bin.js" became a backspace.
    expect(controlLines('ok\nelaybookdist\bin.js\n')).toEqual([2]);
    expect(controlLines('\u001b[31mred\u001b[0m')).toEqual([1]);
    expect(controlLines('x\u0000y\nz\u007f')).toEqual([1, 2]);
  });
});

describe('htmlRefs', () => {
  it('reads src, srcset and href with the line each tag starts on', () => {
    const md = [
      'text',
      '<p><img src="docs/a.svg" alt="A diagram of it"></p>',
      '<a href="docs/b.md#x">b</a> and <source media="x" srcset="c.svg">',
    ].join('\n');
    expect(htmlRefs(md)).toEqual([
      { line: 2, tag: 'img', attr: 'src', value: 'docs/a.svg', alt: 'A diagram of it' },
      { line: 3, tag: 'a', attr: 'href', value: 'docs/b.md#x', alt: null },
      { line: 3, tag: 'source', attr: 'srcset', value: 'c.svg', alt: null },
    ]);
  });

  it('reads a tag that spans lines, and an empty alt as empty', () => {
    const md = ['one', '<img', '  src="i.svg"', '  alt="">'].join('\n');
    expect(htmlRefs(md)).toEqual([{ line: 2, tag: 'img', attr: 'src', value: 'i.svg', alt: '' }]);
  });

  it('skips tags in fenced code and in inline code', () => {
    const md = ['```html', '<img src="no.svg">', '```', 'use `<img src="no.svg">` here'].join('\n');
    expect(htmlRefs(md)).toEqual([]);
  });

  it('reports an img without alt as null', () => {
    expect(htmlRefs('<img src="x.gif">')[0]?.alt).toBeNull();
  });
});
