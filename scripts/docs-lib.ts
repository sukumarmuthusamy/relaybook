// Helpers for the documentation checks in check-docs.test.ts, kept apart so they can be tested
// with fixed strings. They read Markdown as text and have no other dependencies.

export interface Line {
  line: number;
  text: string;
}

/** Lines of a Markdown file outside fenced code, with inline code left as written. */
export function unfencedLines(text: string): Line[] {
  const out: Line[] = [];
  let open: { char: string; len: number } | null = null;
  text.split(/\r?\n/).forEach((raw, i) => {
    // Any indent: a fence inside a list item sits further in than three spaces.
    const m = /^\s*(`{3,}|~{3,})(.*)$/.exec(raw);
    if (open === null) {
      if (m !== null) {
        const mark = m[1] ?? '';
        const info = m[2] ?? '';
        // An opening backtick fence can't have a backtick in its info string.
        if (!(mark.startsWith('`') && info.includes('`')))
          open = { char: mark.slice(0, 1), len: mark.length };
        if (open !== null) return;
      }
      out.push({ line: i + 1, text: raw });
      return;
    }
    // A closing fence: the same character, at least as long, and nothing after it.
    if (m !== null) {
      const mark = m[1] ?? '';
      if (mark.startsWith(open.char) && mark.length >= open.len && (m[2] ?? '').trim() === '')
        open = null;
    }
  });
  return out;
}

/** Lines of a Markdown file with fenced code removed, and inline code blanked. */
export function prose(text: string): Line[] {
  return unfencedLines(text).map(({ line, text: t }) => ({
    line,
    text: t.replace(/`[^`]*`/g, (c) => ' '.repeat(c.length)),
  }));
}

/** The anchor GitHub makes for a heading, without the -1, -2 suffix for repeats. */
export function slug(heading: string): string {
  return heading
    .replace(/`/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9 _-]/g, '')
    .replace(/ /g, '-');
}

/** Every heading anchor in a Markdown file, with GitHub's -1, -2 suffixes for repeats. */
export function anchors(text: string): Set<string> {
  const seen = new Map<string, number>();
  const out = new Set<string>();
  for (const { text: line } of unfencedLines(text)) {
    const m = /^ {0,3}#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
    if (m === null) continue;
    const base = slug(m[1] ?? '');
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    out.add(n === 0 ? base : `${base}-${String(n)}`);
  }
  return out;
}

export interface HtmlRef {
  line: number;
  tag: string;
  attr: string;
  value: string;
  /** The tag's alt attribute: null when it has none. */
  alt: string | null;
}

/**
 * The src, srcset and href values of HTML tags in Markdown text, outside fenced code. A tag may
 * span lines; the line is where it starts. Inline code is blanked first, so an example in
 * backticks isn't read as a tag.
 */
export function htmlRefs(text: string): HtmlRef[] {
  const lines = prose(text);
  const joined = lines.map((l) => l.text).join('\n');
  const starts: number[] = [];
  let at = 0;
  for (const l of lines) {
    starts.push(at);
    at += l.text.length + 1;
  }
  const lineAt = (offset: number): number => {
    let i = 0;
    while (i + 1 < starts.length && (starts[i + 1] ?? Infinity) <= offset) i++;
    return lines[i]?.line ?? 0;
  };
  const out: HtmlRef[] = [];
  for (const m of joined.matchAll(/<(img|source|a|video)\b([^>]*)>/gi)) {
    const tag = (m[1] ?? '').toLowerCase();
    const attrs = new Map<string, string>();
    for (const a of (m[2] ?? '').matchAll(/([a-z-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi))
      attrs.set((a[1] ?? '').toLowerCase(), a[2] ?? a[3] ?? '');
    const alt = attrs.get('alt') ?? null;
    for (const attr of ['src', 'srcset', 'href']) {
      const value = attrs.get(attr);
      if (value !== undefined) out.push({ line: lineAt(m.index), tag, attr, value, alt });
    }
  }
  return out;
}

/** Script, embedded HTML, event handlers and links that leave the image. */
export const SVG_UNSAFE =
  /<script|<foreignObject|\bon[a-z]+\s*=|(?:xlink:)?href\s*=\s*["']?\s*(?:https?:|\/\/|javascript:|data:)/i;

/** A Windows account, domain or app-container id (a SID) as it appears in tool output. */
export const ACCOUNT_ID = /\bS-1-(?:5-21|15-3)-\d+/;

/**
 * Lines with a control character other than tab and the line ends: what a path such as
 * `C:\b...` leaves behind when its backslashes were read as escapes. 1-based line numbers.
 */
export function controlLines(text: string): number[] {
  // eslint-disable-next-line no-control-regex
  const control = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;
  return text.split('\n').flatMap((l, i) => (control.test(l) ? [i + 1] : []));
}
