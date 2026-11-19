import { describe, expect, it } from 'vitest';
import { findBlock, locate } from './block.ts';
import { planTarget } from './classify.ts';
import { buildPull } from './pull.ts';
import { blockText, bodyHash, renderFor } from './render.ts';
import type { Render } from './render.ts';
import { parseSource } from './source.ts';
import type { ParsedSource } from './source.ts';
import { END, hashLine, START, toLf } from './text.ts';

const bytes = (s: string): Buffer => Buffer.from(s, 'utf8');
const render = (body: string): Render => ({ body, hash: bodyHash(body) });
const R1 = render('Be kind.\nWrite tests.\n');
const R2 = render('Be kind.\nWrite tests.\nUse LF.\n');
const text = (b: Buffer | null): string => b?.toString('utf8') ?? '';

function source(t: string): ParsedSource {
  const r = parseSource(bytes(t));
  if (!r.ok) throw new Error(JSON.stringify(r.issues));
  return r.source;
}

describe('classifying a tool file', () => {
  it('is create for a missing file, with the block alone in LF', () => {
    const p = planTarget(null, R1);
    expect(p.state).toBe('create');
    expect(text(p.proposed)).toBe(blockText(R1, '\n'));
    expect(text(p.proposed)).toBe(
      `${START}\n${hashLine(R1.hash)}\nBe kind.\nWrite tests.\n${END}\n`,
    );
  });

  it('is append for a file with no block, and the original stays an exact prefix', () => {
    const original = '# Project\n\nNotes.\n';
    const p = planTarget(bytes(original), R1);
    expect(p.state).toBe('append');
    expect(text(p.proposed)).toBe(`${original}\n${blockText(R1, '\n')}`);
    // No final newline: one is added, then a blank line.
    expect(text(planTarget(bytes('no newline'), R1).proposed)).toBe(
      `no newline\n\n${blockText(R1, '\n')}`,
    );
    // Already a blank line at the end: no more are added.
    expect(text(planTarget(bytes('a\n\n'), R1).proposed)).toBe(`a\n\n${blockText(R1, '\n')}`);
    // An empty file gets the block alone.
    expect(text(planTarget(bytes(''), R1).proposed)).toBe(blockText(R1, '\n'));
  });

  it('uses the line ending the file has', () => {
    const p = planTarget(bytes('# Project\r\n'), R1);
    expect(text(p.proposed)).toBe(`# Project\r\n\r\n${blockText(R1, '\r\n')}`);
    expect(text(p.proposed)).not.toMatch(/[^\r]\n/);
    // The first line ending decides, even when later ones differ.
    expect(text(planTarget(bytes('a\nb\r\n'), R1).proposed)).toBe(
      `a\nb\r\n\n${blockText(R1, '\n')}`,
    );
  });

  it('is in-sync when body and hash agree, and still after a CRLF checkout', () => {
    const synced = text(planTarget(bytes('# P\n'), R1).proposed);
    expect(planTarget(bytes(synced), R1).state).toBe('in-sync');
    expect(planTarget(bytes(synced.replaceAll('\n', '\r\n')), R1).state).toBe('in-sync');
  });

  it('is stale when only the source moved on, replacing the block and nothing else', () => {
    const before = '# P\n\nkeep this\n\n';
    const after = '\nand this, with no final newline';
    const file = before + blockText(R1, '\n') + after;
    const p = planTarget(bytes(file), R2);
    expect(p.state).toBe('stale');
    expect(text(p.proposed)).toBe(before + blockText(R2, '\n') + after);
  });

  it('is stale, not hand-edited, when the body is right and the hash line is wrong', () => {
    const wrong = blockText(R1, '\n').replace(R1.hash, 'f'.repeat(64));
    const p = planTarget(bytes(`x\n${wrong}`), R1);
    expect(p.state).toBe('stale');
    expect(text(p.proposed)).toBe(`x\n${blockText(R1, '\n')}`);
  });

  it('is hand-edited when the body does not match its own hash line', () => {
    const edited = blockText(R1, '\n').replace('Write tests.', 'Skip tests.');
    const p = planTarget(bytes(`x\n${edited}y\n`), R1);
    expect(p.state).toBe('hand-edited');
    expect(p.sourceChanged).toBe(false);
    // What --force would write is shown, with the text outside the markers kept.
    expect(text(p.proposed)).toBe(`x\n${blockText(R1, '\n')}y\n`);
    // And the report can say that the source changed too.
    const both = planTarget(bytes(`x\n${edited}`), R2);
    expect(both.state).toBe('hand-edited');
    expect(both.sourceChanged).toBe(true);
  });

  it('keeps a block at the end of a file with no newline as it was', () => {
    const file = blockText(R1, '\n', '').replace(/$/, '');
    expect(file.endsWith(END)).toBe(true);
    const p = planTarget(bytes(file), R2);
    expect(text(p.proposed)).toBe(blockText(R2, '\n', ''));
    expect(planTarget(p.proposed, R2).state).toBe('in-sync');
  });

  it('writes a block in the file’s line ending, around a block of the other kind', () => {
    const crlf = `# P\r\n${blockText(R1, '\r\n')}tail\r\n`;
    expect(text(planTarget(bytes(crlf), R2).proposed)).toBe(
      `# P\r\n${blockText(R2, '\r\n')}tail\r\n`,
    );
    // A file that starts with LF but holds a CRLF block: the block takes the file's ending.
    const mixed = `# P\n${blockText(R1, '\r\n')}tail\n`;
    expect(text(planTarget(bytes(mixed), R2).proposed)).toBe(`# P\n${blockText(R2, '\n')}tail\n`);
  });

  it('works with an empty render', () => {
    const empty = render('');
    const p = planTarget(bytes('a\n'), empty);
    expect(text(p.proposed)).toBe(`a\n\n${START}\n${hashLine(empty.hash)}\n${END}\n`);
    expect(planTarget(p.proposed, empty).state).toBe('in-sync');
  });
});

describe('a file Relaybook will not read', () => {
  const block = blockText(R1, '\n');
  const cases: [string, string][] = [
    ['two live starts', `${block}\n${block}`],
    ['a start with no end', `${START}\n${hashLine(R1.hash)}\nbody\n`],
    ['an end before any start', `${END}\n${block}`],
    ['an end after the block', `${block}${END}\n`],
    ['a start with no hash line', `${START}\nbody\n${END}\n`],
    ['an ill-formed hash line', `${START}\n<!-- relaybook:hash sha256:abc -->\nbody\n${END}\n`],
    ['an upper case hash', `${START}\n${hashLine('A'.repeat(64))}\nbody\n${END}\n`],
    ['a hash line where the end should be', `${START}\n${END}\n`],
    [
      'a conflict marker inside',
      block.replace('Be kind.', '<<<<<<< HEAD\nBe kind.\n=======\nx\n>>>>>>> b'),
    ],
    ['a marker spelt in other letters', `<!--relaybook:start-->\n${block}`],
    ['an indented marker', `  ${START}\n`],
    ['a start with trailing spaces', `${START} \n${hashLine(R1.hash)}\n${END}\n`],
    ['a stray hash line', `${hashLine(R1.hash)}\n`],
    ['a marker that is only in an unclosed fence', `\`\`\`\n${block}`],
    ['a marker in a closed fence and no live block', `\`\`\`\n${START}\n\`\`\`\n`],
    ['a block hidden by an unclosed fence above it', `~~~\ntext\n${block}`],
  ];
  it.each(cases)('refuses %s', (_name, file) => {
    const p = planTarget(bytes(file), R2);
    expect(p.state).toBe('malformed');
    expect(p.proposed).toBeNull();
    expect(p.reason).not.toBeNull();
  });

  it('refuses a file that is over 1 MiB, not UTF-8 or holds a NUL', () => {
    expect(planTarget(Buffer.alloc(1024 * 1024 + 1, 'a'), R1).state).toBe('malformed');
    expect(planTarget(Buffer.from([0x61, 0xff, 0x0a]), R1).state).toBe('malformed');
    expect(planTarget(bytes('a\0b\n'), R1).reason).toContain('NUL');
  });

  it('does not append a block that an unclosed fence would swallow', () => {
    const p = planTarget(bytes('```\nsome code\n'), R1);
    expect(p.state).toBe('malformed');
    expect(p.proposed).toBeNull();
  });
});

describe('finding the block', () => {
  const block = blockText(R1, '\n');

  it('finds a block after a byte order mark on line 1, and keeps the mark', () => {
    const file = `\uFEFF${block}tail\n`;
    const found = findBlock(file);
    expect(found.kind).toBe('block');
    if (found.kind !== 'block') return;
    expect(found.block.startOffset).toBe(1);
    expect(found.block.body).toBe(R1.body);
    const p = planTarget(bytes(file), R2);
    expect(p.state).toBe('stale');
    expect(text(p.proposed)).toBe(`\uFEFF${blockText(R2, '\n')}tail\n`);
  });

  it('tolerates fenced examples of the markers beside exactly one live block', () => {
    const file = `Docs:\n\n\`\`\`md\n${START}\n${hashLine('0'.repeat(64))}\nx\n${END}\n\`\`\`\n\n${block}\n~~~~\n${END}\n~~~~\n`;
    expect(findBlock(file).kind).toBe('block');
    const p = planTarget(bytes(file), R2);
    expect(p.state).toBe('stale');
    expect(text(p.proposed).startsWith('Docs:\n\n```md\n')).toBe(true);
    expect(planTarget(p.proposed, R2).state).toBe('in-sync');
  });

  it('closes a fence only with the same character and at least the same length', () => {
    // The inner ``` does not close the ```` fence, so the block below is still inside it.
    const file = `\`\`\`\`\n\`\`\`\n${block}`;
    expect(findBlock(file).kind).toBe('refused');
    // Here the fence is closed, and the block is live.
    expect(findBlock(`\`\`\`\n\`\`\`\n${block}`).kind).toBe('block');
    expect(findBlock(`~~~\n\`\`\`\n~~~\n${block}`).kind).toBe('block');
  });

  it('takes the first end line as the end, whatever a closed fence inside holds', () => {
    const fenced = ['```js', 'code', '```', ''].join('\n');
    const found = findBlock(blockText(render(fenced), '\n') + 'tail\n');
    expect(found.kind).toBe('block');
    if (found.kind === 'block') expect(found.block.body).toBe(fenced);
  });

  it('refuses a block that leaves a code block open: a body Relaybook wrote never does', () => {
    const open = ['```js', 'code', ''].join('\n');
    const found = findBlock(blockText(render(open), '\n') + 'tail\n');
    expect(found).toMatchObject({ kind: 'refused', line: 1 });
  });

  it('reads the lines of a block with CRLF endings as LF', () => {
    const found = locate(bytes(blockText(R1, '\r\n')));
    expect(found.eol).toBe('\r\n');
    expect(found.found.kind === 'block' && found.found.block.body).toBe(R1.body);
  });

  it('has none for a file without markers, including text that only mentions them', () => {
    expect(findBlock('# Project\nSee relaybook for details.\n<!-- a comment -->\n').kind).toBe(
      'none',
    );
    expect(findBlock('').kind).toBe('none');
  });
});

describe('pulling a tool file back into the source', () => {
  const src = '---\ntargets: [claude-code]\n---\n# Rules\n\nBe kind.\n';

  function synced(s: string): Buffer {
    const parsed = source(s);
    const p = planTarget(null, renderFor(parsed, 'claude-code'));
    if (p.proposed === null) throw new Error('no proposal');
    return p.proposed;
  }

  it('gives back the source after a sync (a pull of an untouched file)', () => {
    const r = buildPull({
      source: bytes(src),
      target: synced(src),
      id: 'claude-code',
      force: false,
    });
    expect(r.ok && text(r.content)).toBe(src);
  });

  it('takes a hand edit, keeping the byte order mark and front matter bytes', () => {
    const s = `\uFEFF---\r\ntargets: [claude-code]\r\n---\r\n# Rules\r\n`;
    const target = text(synced(s)).replace('# Rules', '# Rules\nAdded by hand.');
    const r = buildPull({
      source: bytes(s),
      target: bytes(target),
      id: 'claude-code',
      force: false,
    });
    expect(r.ok && text(r.content)).toBe(
      '\uFEFF---\r\ntargets: [claude-code]\r\n---\r\n# Rules\r\nAdded by hand.\r\n',
    );
  });

  it('is refused when the source has changed since that sync, unless forced', () => {
    const target = synced(src);
    const moved = src.replace('Be kind.', 'Be very kind.');
    const refused = buildPull({ source: bytes(moved), target, id: 'claude-code', force: false });
    expect(refused).toMatchObject({ ok: false, overridable: true });
    const forced = buildPull({ source: bytes(moved), target, id: 'claude-code', force: true });
    expect(forced.ok && text(forced.content)).toBe(src);
  });

  it('is refused for a source with tool sections, a missing or malformed block, and bad text', () => {
    const only = `${src}<!-- relaybook:only codex -->\nx\n<!-- relaybook:end-only -->\n`;
    expect(
      buildPull({ source: bytes(only), target: synced(src), id: 'claude-code', force: true }),
    ).toMatchObject({ ok: false, overridable: false });
    expect(
      buildPull({
        source: bytes(src),
        target: bytes('# no block\n'),
        id: 'claude-code',
        force: true,
      }),
    ).toMatchObject({ ok: false });
    expect(
      buildPull({
        source: bytes(src),
        target: bytes(`${START}\n`),
        id: 'claude-code',
        force: true,
      }),
    ).toMatchObject({ ok: false });
    expect(
      buildPull({ source: bytes('\0'), target: synced(src), id: 'claude-code', force: true }),
    ).toMatchObject({ ok: false });
    // A hand edit that puts text in the block that rules.md may not hold.
    const bad = text(synced(src)).replace('Be kind.', 'Be kind.\nmore\u202E');
    expect(
      buildPull({ source: bytes(src), target: bytes(bad), id: 'claude-code', force: true }),
    ).toMatchObject({ ok: false, overridable: false });
  });

  it('keeps one trailing newline, as a render does', () => {
    const target = text(synced(src)).replace('Be kind.\n', 'Be kind.\n\n\n');
    const r = buildPull({
      source: bytes(src),
      target: bytes(target),
      id: 'claude-code',
      force: false,
    });
    expect(r.ok && text(r.content)).toBe(src);
  });
});

describe('the end of a rendered body', () => {
  it('is one newline, however the source ends', () => {
    for (const end of ['', '\n', '\n\n\n', '\r\n\r\n'])
      expect(renderFor(source(`# Rules\nBe kind.${end}`), 'codex').body).toBe(
        '# Rules\nBe kind.\n',
      );
  });

  it('is LF whatever the source uses, and has no byte order mark', () => {
    const r = renderFor(source('\uFEFFa\r\nb\r\n'), 'codex');
    expect(r.body).toBe('a\nb\n');
    expect(toLf(r.body)).toBe(r.body);
  });
});

describe('a block whose end can not be trusted', () => {
  const H = hashLine('b'.repeat(64));
  const block = blockText(R1, '\n');
  const docs = 'My own notes.\n\nKeep these.\n';
  const example = `\`\`\`md\n${START}\n${H}\n${END}\n\`\`\`\n`;
  const cases: [string, string][] = [
    ['a second start inside the block', `${START}\n${H}\n${START}\n${END}\n`],
    ['a second hash line inside the block', `${START}\n${H}\n${H}\n${END}\n`],
    [
      'an end marker with a trailing space, then notes and a fenced example',
      `${START}\n${H}\nBe kind.\n${END} \n\n${docs}\n${example}`,
    ],
    [
      'an end marker in other letters, then notes',
      `${START}\n${H}\nBe kind.\n<!-- RELAYBOOK:END -->\n${docs}\n${example}`,
    ],
    [
      'a deleted end marker, then notes and a fenced example of the end marker',
      `${START}\n${H}\nBe kind.\n\n${docs}\n\`\`\`md\n${END}\n\`\`\`\n`,
    ],
    ['an unclosed fence inside the block', `${START}\n${H}\n\`\`\`\nBe kind.\n${END}\n`],
    ['a marker-like line inside the block', `${START}\n${H}\n<!-- relaybook:note -->\n${END}\n`],
    ['an unclosed fence after the block that holds a start', `${block}\`\`\`\n${START}\n`],
    ['an unclosed fence after the block that holds an end', `${block}${docs}~~~\n${END}\n`],
    ['an unclosed fence after the block that holds a hash line', `${block}\`\`\`\n${H}\n`],
    [
      'an unclosed fence after the block that holds a marker-like line',
      `${block}\`\`\`\n<!--relaybook:start-->\n`,
    ],
  ];

  it.each(cases)('refuses %s, so nothing is replaced and no text is swallowed', (_name, file) => {
    expect(findBlock(file).kind).toBe('refused');
    const p = planTarget(bytes(file), R2);
    expect(p.state).toBe('malformed');
    expect(p.proposed).toBeNull();
  });

  it('still finds a block with a closed fenced example of the markers after it', () => {
    const file = `# P\n\n${block}\n${docs}\n${example}tail\n`;
    expect(findBlock(file).kind).toBe('block');
    const p = planTarget(bytes(file), R2);
    expect(p.state).toBe('stale');
    expect(text(p.proposed)).toBe(`# P\n\n${blockText(R2, '\n')}\n${docs}\n${example}tail\n`);
  });

  it('still finds a block with an unclosed fence after it that holds no marker', () => {
    const file = `${block}\n${docs}\`\`\`\nsome code\n`;
    expect(findBlock(file).kind).toBe('block');
    expect(text(planTarget(bytes(file), R2).proposed)).toBe(
      `${blockText(R2, '\n')}\n${docs}\`\`\`\nsome code\n`,
    );
  });

  it('still finds a block whose body shows the tool section lines in a fenced example', () => {
    const body =
      'Use sections:\n```md\n<!-- relaybook:only codex -->\nx\n<!-- relaybook:end-only -->\n```\n';
    const file = blockText(render(body), '\n');
    expect(findBlock(file).kind).toBe('block');
    expect(planTarget(bytes(file), render(body)).state).toBe('in-sync');
  });
});
