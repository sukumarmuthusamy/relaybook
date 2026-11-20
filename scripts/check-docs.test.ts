// Keeps the public documentation honest: links and anchors resolve, every command and MCP tool
// the code has is written up, nothing in the docs points at a person's machine, and the
// README's images exist and carry alt text. It reads the code as text, so it needs no build.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkFiles } from './check-tree.ts';

const root = path.resolve(import.meta.dirname, '..');
const read = (rel: string): string => readFileSync(path.join(root, rel), 'utf8');

function markdownFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(path.join(root, dir))) {
    const rel = dir === '.' ? name : `${dir}/${name}`;
    if (name === 'node_modules' || name.startsWith('.') || name === 'dist') continue;
    if (statSync(path.join(root, rel)).isDirectory()) {
      if (dir === '.' && name !== 'docs') continue;
      markdownFiles(rel, out);
    } else if (name.endsWith('.md')) out.push(rel);
  }
  return out;
}

const TOP = [
  'README.md',
  'CHANGELOG.md',
  'CONTRIBUTING.md',
  'SECURITY.md',
  'CODE_OF_CONDUCT.md',
].filter((f) => existsSync(path.join(root, f)));
const DOCS = [...TOP, ...markdownFiles('docs')];

/** Lines of a Markdown file with fenced code removed, and inline code blanked. */
function prose(text: string): { line: number; text: string }[] {
  const out: { line: number; text: string }[] = [];
  let fence: string | null = null;
  text.split('\n').forEach((raw, i) => {
    const m = /^\s*(```+|~~~+)/.exec(raw);
    if (m !== null) {
      const mark = m[1] ?? '';
      if (fence === null) fence = mark.slice(0, 1);
      else if (mark.startsWith(fence)) fence = null;
      return;
    }
    if (fence !== null) return;
    out.push({ line: i + 1, text: raw.replace(/`[^`]*`/g, (c) => ' '.repeat(c.length)) });
  });
  return out;
}

/** The anchor GitHub makes for a heading, without the -1, -2 suffix for repeats. */
function slug(heading: string): string {
  return heading
    .replace(/`/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9 _-]/g, '')
    .replace(/ /g, '-');
}

function anchors(text: string): Set<string> {
  const seen = new Map<string, number>();
  const out = new Set<string>();
  for (const { text: line } of prose(text)) {
    const m = /^#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
    if (m === null) continue;
    const base = slug(m[1] ?? '');
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    out.add(n === 0 ? base : `${base}-${String(n)}`);
  }
  return out;
}

describe('links', () => {
  const cache = new Map<string, Set<string>>();
  const anchorsOf = (rel: string): Set<string> => {
    let a = cache.get(rel);
    if (a === undefined) {
      a = anchors(read(rel));
      cache.set(rel, a);
    }
    return a;
  };

  it('finds the files it is meant to check', () => {
    expect(DOCS).toContain('README.md');
    expect(DOCS).toContain('docs/commands.md');
    expect(DOCS.length).toBeGreaterThan(12);
  });

  it.each(DOCS)('every relative link and anchor in %s resolves', (file) => {
    const problems: string[] = [];
    for (const { line, text } of prose(read(file))) {
      for (const m of text.matchAll(/!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
        const target = m[1] ?? '';
        if (/^[a-z][a-z0-9+.-]*:/i.test(target)) continue;
        const [pathPart = '', hash] = target.split('#');
        const rel =
          pathPart === ''
            ? file
            : path.posix.normalize(path.posix.join(path.posix.dirname(file), pathPart));
        if (!existsSync(path.join(root, rel))) {
          problems.push(`${file}:${String(line)} ${target} (no such file)`);
          continue;
        }
        if (hash !== undefined && hash !== '' && rel.endsWith('.md') && !anchorsOf(rel).has(hash))
          problems.push(`${file}:${String(line)} ${target} (no such heading)`);
      }
    }
    expect(problems).toEqual([]);
  });
});

describe('commands', () => {
  const usage = /export const USAGE = `([^`]*)`/.exec(read('packages/cli/src/main.ts'))?.[1] ?? '';
  const block = usage.slice(usage.indexOf('Commands:'), usage.indexOf('Every command'));
  const commands = [...block.matchAll(/^ {2}([a-z]+)(?= |$)/gm)].map((m) => m[1] ?? '');
  const words = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'];
  const WORDS: Record<number, string> = {
    10: 'ten',
    11: 'eleven',
    12: 'twelve',
    13: 'thirteen',
    14: 'fourteen',
  };
  const word = (n: number): string => WORDS[n] ?? words[n] ?? String(n);

  it('reads the subcommands from the usage text', () => {
    expect(commands).toEqual(expect.arrayContaining(['sync', 'search', 'handoff', 'rules']));
    expect(new Set(commands).size).toBe(commands.length);
  });

  it.each(['README.md', 'docs/commands.md'])('%s documents every subcommand', (file) => {
    const text = read(file);
    const missing = commands.filter(
      (c) => !text.includes(`relaybook ${c}`) && !new RegExp(`^## .*\\b${c}\\b`, 'm').test(text),
    );
    expect(missing).toEqual([]);
  });

  it('says how many subcommands there are', () => {
    expect(read('docs/commands.md')).toContain(`${word(commands.length)} subcommands`);
  });

  it('writes up every MCP tool', () => {
    const tools: string[] = [];
    for (const f of readdirSync(path.join(root, 'packages/mcp/src')))
      if (f.endsWith('.ts') && !f.endsWith('.test.ts'))
        for (const m of read(`packages/mcp/src/${f}`).matchAll(/registerTool\(\s*'(relay_\w+)'/g))
          tools.push(m[1] ?? '');
    expect(tools.length).toBeGreaterThan(0);
    for (const file of ['README.md', 'docs/commands.md', 'docs/install/claude-code.md']) {
      const text = read(file);
      expect(
        tools.filter((t) => !text.includes(t)),
        file,
      ).toEqual([]);
    }
    expect(read('docs/architecture.md')).toContain(`${word(tools.length)} tools over stdio`);
  });
});

describe('writing', () => {
  // Words that make documentation read like marketing. A real use of one of these in code or a
  // command is fenced or in backticks, which the check skips.
  const BANNED =
    /\b(delve|seamless|seamlessly|robust|leverage|unlock|empower|elevate|supercharge|game-changer|cutting-edge|revolutionize|effortless|effortlessly|harness|streamline|tapestry|landscape|realm|journey|furthermore|moreover|simply|easily)\b/i;
  const SENTENCE_START = /(^|[.!?]\s+)additionally\b/i;

  it.each(DOCS)('%s has none of the words we avoid', (file) => {
    const problems: string[] = [];
    for (const { line, text } of prose(read(file))) {
      const b = BANNED.exec(text);
      if (b !== null) problems.push(`${file}:${String(line)} "${b[0]}"`);
      if (/fast-paced world/i.test(text)) problems.push(`${file}:${String(line)} "fast-paced"`);
      if (SENTENCE_START.test(text))
        problems.push(`${file}:${String(line)} "additionally" at the start of a sentence`);
    }
    expect(problems).toEqual([]);
  });

  it.each(DOCS)('%s has no emoji in a heading or a list item', (file) => {
    const emoji = /\p{Extended_Pictographic}/u;
    const bad = read(file)
      .split('\n')
      .filter((l) => /^(#{1,6}\s|\s*[-*]\s)/.test(l) && emoji.test(l));
    expect(bad).toEqual([]);
  });
});

describe('privacy of the examples', () => {
  // A user's home folder, a drive-letter profile path, or an account name from a real machine.
  const HOME_PATHS = [
    /[A-Za-z]:\\Users\\(?!<|%|\{|\.\.\.|name|you|user\b|me\b)[^\\\s"'`]+/i,
    /\/Users\/(?!<|\{|\.\.\.|name|you|user\b|me\b)[A-Za-z0-9._-]+\//,
    /\/home\/(?!<|\{|\.\.\.|name|you|user\b|me\b)[A-Za-z0-9._-]+\//,
    /AppData[\\/](?:Local|Roaming)[\\/]Temp/i,
  ];

  it.each([...DOCS, 'docs/assets/architecture.svg'])('%s names no person or machine', (file) => {
    const problems: string[] = [];
    read(file)
      .split('\n')
      .forEach((l, i) => {
        for (const re of HOME_PATHS) {
          const m = re.exec(l);
          if (m !== null) problems.push(`${file}:${String(i + 1)} ${m[0]}`);
        }
        if (/S-1-5-21-\d/.test(l)) problems.push(`${file}:${String(i + 1)} a Windows account id`);
      });
    expect(problems).toEqual([]);
  });
});

describe('assets', () => {
  const ASSET_DIR = 'docs/assets';
  const files = existsSync(path.join(root, ASSET_DIR))
    ? readdirSync(path.join(root, ASSET_DIR))
    : [];
  const SVG_MAX = 100 * 1024;
  const MEDIA_MAX = 2 * 1024 * 1024;

  it('has the diagram', () => {
    expect(files).toContain('architecture.svg');
  });

  it.each(files)('%s is small, clean and described', (name) => {
    const rel = `${ASSET_DIR}/${name}`;
    const bytes = readFileSync(path.join(root, rel));
    expect(checkFiles([rel], () => bytes)).toEqual([]);
    if (name.endsWith('.svg')) {
      const svg = bytes.toString('utf8');
      expect(bytes.length).toBeLessThanOrEqual(SVG_MAX);
      expect(svg).toMatch(/<title[^>]*>[^<]+<\/title>/);
      expect(svg).toMatch(/<desc[^>]*>[^<]+<\/desc>/);
      expect(svg).not.toMatch(/<script|<foreignObject|\bon\w+=|xlink:href="http|href="https?:/i);
    } else expect(bytes.length).toBeLessThanOrEqual(MEDIA_MAX);
  });

  it.each(DOCS)('every image in %s has alt text and exists', (file) => {
    const problems: string[] = [];
    for (const { line, text } of prose(read(file)))
      for (const m of text.matchAll(/!\[([^\]]*)\]\(([^)\s]+)/g)) {
        if ((m[1] ?? '').trim().length < 10)
          problems.push(`${file}:${String(line)} alt text too short`);
        const target = m[2] ?? '';
        if (/^[a-z][a-z0-9+.-]*:/i.test(target)) continue;
        const rel = path.posix.normalize(
          path.posix.join(path.posix.dirname(file), target.split('#')[0] ?? ''),
        );
        if (!existsSync(path.join(root, rel)))
          problems.push(`${file}:${String(line)} ${target} missing`);
      }
    expect(problems).toEqual([]);
  });
});
