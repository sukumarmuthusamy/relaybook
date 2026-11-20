// Reading and checking `.relaybook/rules.md`, the one source of the rules. Pure: bytes in,
// a parsed source or a list of problems out.

import { isTargetId, TARGET_IDS, targetById, TARGETS } from './registry.ts';
import type { TargetId } from './registry.ts';
import {
  decodeUtf8,
  END_ONLY,
  fenceCloses,
  fenceOpens,
  firstInvalidUtf8,
  isConflictLine,
  lineEnding,
  MARKER_LIKE,
  ONLY_LINE,
  splitLines,
} from './text.ts';
import type { Eol, Fence } from './text.ts';

export const MAX_SOURCE_BYTES = 256 * 1024;
export const MAX_FRONT_MATTER_BYTES = 16 * 1024;

export interface Issue {
  message: string;
  line: number | null;
  column: number | null;
  fix: string;
}

/** A line of the body, with the section it belongs to. */
export interface BodyLine {
  text: string;
  /** 1-based line in the file. */
  line: number;
  /** A directive line: never rendered. */
  directive: boolean;
  /** The one tool this line is for, or null for every tool. */
  only: TargetId | null;
}

export interface ParsedSource {
  /** The text as decoded: the byte order mark and the line endings are still there. */
  text: string;
  /** The tools listed in the front matter, or null when it lists none. */
  targets: TargetId[] | null;
  /** Where the body starts in `text`: after the byte order mark and the front matter. */
  bodyStart: number;
  lines: BodyLine[];
  sections: { id: TargetId; line: number }[];
  eol: Eol;
}

export type SourceResult =
  { ok: true; source: ParsedSource; issues: [] } | { ok: false; issues: Issue[] };

const FIX_EDIT = 'Edit .relaybook/rules.md.';

function bad(message: string, line: number | null, column: number | null, fix = FIX_EDIT): Issue {
  return { message, line, column, fix };
}

const BIDI = new Set([
  0x061c, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069,
]);

function describeChar(cp: number): string {
  return `U+${cp.toString(16).toUpperCase().padStart(4, '0')}`;
}

/** The first disallowed character in a line, as an issue, or null. */
function badCharacter(text: string, line: number): Issue | null {
  let column = 0;
  for (const ch of text) {
    column++;
    const cp = ch.codePointAt(0) ?? 0;
    if (cp === 0)
      return bad('The file has a NUL character.', line, column, 'Remove it; rules.md is text.');
    if (cp === 0x1b)
      return bad('The file has an escape character (ESC).', line, column, 'Remove it.');
    if (cp < 0x20 && cp !== 0x09 && cp !== 0x0d)
      return bad(
        `The file has a control character (${describeChar(cp)}).`,
        line,
        column,
        'Remove it.',
      );
    if (BIDI.has(cp))
      return bad(
        `The file has a text direction control (${describeChar(cp)}), which can hide what a line says.`,
        line,
        column,
        'Remove it. This also rejects left-to-right and right-to-left marks.',
      );
  }
  return null;
}

const FRONT_KEY = /^([A-Za-z_][\w-]*):(.*)$/;

interface FrontMatter {
  targets: TargetId[] | null;
  issues: Issue[];
}

function parseFrontMatter(lines: readonly { text: string; number: number }[]): FrontMatter {
  const issues: Issue[] = [];
  let targets: TargetId[] | null = null;
  let seen = false;
  let i = 0;
  while (i < lines.length) {
    const entry = lines[i];
    i++;
    if (entry === undefined) break;
    const t = entry.text.trim();
    if (t === '' || t.startsWith('#')) continue;
    const key = FRONT_KEY.exec(entry.text);
    if (key === null) {
      issues.push(
        bad(
          'This front matter line is not "targets: ...".',
          entry.number,
          1,
          'The only key is targets, as a list of tool ids.',
        ),
      );
      continue;
    }
    if (key[1] !== 'targets') {
      issues.push(
        bad(
          `The front matter key "${key[1] ?? ''}" is not known.`,
          entry.number,
          1,
          'The only key is targets.',
        ),
      );
      continue;
    }
    if (seen) {
      issues.push(bad('The front matter has targets twice.', entry.number, 1));
      continue;
    }
    seen = true;
    const rest = (key[2] ?? '').trim();
    const ids: { id: string; line: number }[] = [];
    if (rest === '') {
      while (i < lines.length) {
        const item = lines[i];
        const m = item === undefined ? null : /^\s*-\s+(\S.*?)\s*$/.exec(item.text);
        if (item === undefined || m === null) break;
        ids.push({ id: m[1] ?? '', line: item.number });
        i++;
      }
    } else if (rest.startsWith('[') && rest.endsWith(']')) {
      const inner = rest.slice(1, -1).trim();
      if (inner !== '')
        for (const part of inner.split(',')) ids.push({ id: part.trim(), line: entry.number });
    } else {
      issues.push(
        bad(
          'targets must be a list.',
          entry.number,
          entry.text.length - rest.length + 1,
          `Write "targets: [${TARGET_IDS.join(', ')}]" or a list with one "- id" per line.`,
        ),
      );
      continue;
    }
    targets = [];
    if (ids.length === 0)
      issues.push(
        bad(
          'The targets list is empty.',
          entry.number,
          1,
          `List at least one of: ${TARGET_IDS.join(', ')}.`,
        ),
      );
    for (const { id, line } of ids) {
      if (!isTargetId(id))
        issues.push(
          bad(`"${id}" is not a known tool id.`, line, 1, `Known ids: ${TARGET_IDS.join(', ')}.`),
        );
      else if (targets.includes(id))
        issues.push(bad(`The tool id "${id}" is listed twice.`, line, 1));
      else targets.push(id);
    }
  }
  return { targets, issues };
}

/** The lines rendered for one tool: its own sections kept, the others dropped. */
export function linesFor(source: ParsedSource, id: TargetId): BodyLine[] {
  return source.lines.filter((l) => !l.directive && (l.only === null || l.only === id));
}

/**
 * Reads and checks the source. Every rule that can be checked without knowing which
 * tools are enabled is checked here, and the render for each built-in tool too.
 */
export function parseSource(bytes: Uint8Array): SourceResult {
  if (bytes.length > MAX_SOURCE_BYTES)
    return {
      ok: false,
      issues: [
        bad(
          `The file is ${String(bytes.length)} bytes; the limit is ${String(MAX_SOURCE_BYTES)} (256 KiB).`,
          null,
          null,
          'Shorten the rules.',
        ),
      ],
    };
  const text = decodeUtf8(bytes);
  if (text === null) {
    const at = firstInvalidUtf8(bytes);
    return {
      ok: false,
      issues: [
        bad(
          'The file is not valid UTF-8.',
          at?.line ?? null,
          at?.column ?? null,
          'Save it as UTF-8.',
        ),
      ],
    };
  }
  const bom = text.startsWith('\uFEFF') ? 1 : 0;
  const all = splitLines(text);
  const textOf = (i: number): string => {
    const l = all[i];
    return l === undefined ? '' : i === 0 ? l.text.slice(bom) : l.text;
  };
  const issues: Issue[] = [];

  // Characters, the words that belong to the managed block, and git conflict lines.
  all.forEach((_, i) => {
    const t = textOf(i);
    const ch = badCharacter(t, i + 1);
    if (ch !== null) issues.push(ch);
    if (t !== END_ONLY && /relaybook:(start|end|hash)/i.test(t))
      issues.push(
        bad(
          'This line has Relaybook marker text (relaybook:start, relaybook:end or relaybook:hash).',
          i + 1,
          t.search(/relaybook:/i) + 1,
          'Remove it; Relaybook writes those markers itself.',
        ),
      );
    if (isConflictLine(t))
      issues.push(
        bad(
          'This line looks like a git conflict marker, which would make the managed block unreadable.',
          i + 1,
          1,
          'Change the line (for example, underline a heading with dashes instead of =).',
        ),
      );
  });

  // Front matter.
  let bodyIndex = 0;
  let targets: TargetId[] | null = null;
  if (all.length > 0 && textOf(0) === '---') {
    let close = -1;
    for (let k = 1; k < all.length; k++)
      if (textOf(k) === '---') {
        close = k;
        break;
      }
    const closing = close === -1 ? undefined : all[close];
    const size =
      closing === undefined ? 0 : new TextEncoder().encode(text.slice(bom, closing.end)).length;
    if (closing === undefined || size > MAX_FRONT_MATTER_BYTES)
      issues.push(
        bad(
          closing === undefined
            ? 'The front matter is never closed.'
            : 'The front matter is longer than 16 KiB.',
          1,
          1,
          'Close it with a line holding only ---, or remove the first --- line.',
        ),
      );
    else {
      const fm = parseFrontMatter(
        all.slice(1, close).map((l, k) => ({ text: l.text, number: k + 2 })),
      );
      issues.push(...fm.issues);
      targets = fm.targets;
      bodyIndex = close + 1;
    }
  }
  const bodyStart = bodyIndex === 0 ? bom : (all[bodyIndex - 1]?.end ?? bom);

  // The body, and the sections meant for one tool.
  const lines: BodyLine[] = [];
  const sections: { id: TargetId; line: number }[] = [];
  let fence: Fence | null = null;
  let open: { id: TargetId | null; line: number } | null = null;
  for (let i = bodyIndex; i < all.length; i++) {
    const t = textOf(i);
    const n = i + 1;
    let directive = false;
    if (fence === null) {
      const only = ONLY_LINE.exec(t);
      if (only !== null) {
        directive = true;
        const id = only[1] ?? '';
        if (open !== null) issues.push(bad('A tool section can not sit inside another one.', n, 1));
        if (!isTargetId(id))
          issues.push(
            bad(`"${id}" is not a known tool id.`, n, 1, `Known ids: ${TARGET_IDS.join(', ')}.`),
          );
        open = { id: isTargetId(id) ? id : null, line: n };
        if (isTargetId(id)) sections.push({ id, line: n });
      } else if (t === END_ONLY) {
        directive = true;
        if (open === null) issues.push(bad('This end-only line closes no section.', n, 1));
        open = null;
      } else if (MARKER_LIKE.test(t)) {
        issues.push(
          bad(
            'This line looks like a Relaybook directive but is not spelt exactly.',
            n,
            1,
            'Use <!-- relaybook:only <id> --> and <!-- relaybook:end-only --> exactly, or put the text in a code block.',
          ),
        );
      }
    } else if (MARKER_LIKE.test(t) && !ONLY_LINE.test(t) && t !== END_ONLY) {
      issues.push(
        bad(
          'This line looks like a Relaybook marker. Even in a code block it would make the managed block unreadable.',
          n,
          1,
          'Remove it, or write the example without the Relaybook comment.',
        ),
      );
    }
    if (!directive) {
      if (fence === null) fence = fenceOpens(t);
      else if (fenceCloses(t, fence)) fence = null;
    }
    lines.push({ text: t, line: n, directive, only: directive ? null : (open?.id ?? null) });
  }
  if (open !== null)
    issues.push(
      bad('This tool section is never closed.', open.line, 1, 'Add <!-- relaybook:end-only -->.'),
    );

  const source: ParsedSource = {
    text,
    targets,
    bodyStart,
    lines,
    sections,
    eol: lineEnding(text),
  };

  // Every tool's render must close its code fences, and at least one must hold text.
  const reported = new Set<number>();
  let anyText = false;
  for (const t of TARGETS) {
    const rendered = linesFor(source, t.id);
    if (rendered.some((l) => l.text.trim() !== '')) anyText = true;
    let f: Fence | null = null;
    let at = 0;
    for (const l of rendered) {
      if (f === null) {
        f = fenceOpens(l.text);
        if (f !== null) at = l.line;
      } else if (fenceCloses(l.text, f)) f = null;
    }
    if (f !== null && !reported.has(at)) {
      reported.add(at);
      issues.push(
        bad(
          `A code block opened here is never closed (in the text for ${targetById(t.id).label}).`,
          at,
          1,
          'Close it with a matching fence line.',
        ),
      );
    }
  }
  if (!anyText && issues.length === 0)
    issues.push(
      bad('The file has no rules yet.', null, null, 'Write the rules under the front matter.'),
    );

  issues.sort((a, b) => (a.line ?? 0) - (b.line ?? 0) || (a.column ?? 0) - (b.column ?? 0));
  return issues.length === 0 ? { ok: true, source, issues: [] } : { ok: false, issues };
}

export interface Enabled {
  id: TargetId;
  /** Listed in the front matter: it is created when it is missing. */
  explicit: boolean;
}

/**
 * The tools to keep in step. A front matter list enables exactly those, and they are
 * created when missing. Without one, the built-in tools whose file already exists.
 */
export function enabledTargets(source: ParsedSource, existing: ReadonlySet<TargetId>): Enabled[] {
  if (source.targets !== null) return source.targets.map((id) => ({ id, explicit: true }));
  return TARGET_IDS.filter((id) => existing.has(id)).map((id) => ({ id, explicit: false }));
}

/** Tool sections for a tool that is not enabled: they are ignored, so the user is told. */
export function unusedSections(
  source: ParsedSource,
  enabled: readonly Enabled[],
): { id: TargetId; line: number }[] {
  return source.sections.filter((s) => !enabled.some((e) => e.id === s.id));
}

export interface SecretWarning {
  rule: string;
  line: number;
}

/** Where the masker would mask something. Never carries the match itself. */
export function secretWarnings(
  text: string,
  masker: { spans(text: string): { start: number; rule: string }[] },
): SecretWarning[] {
  return masker
    .spans(text)
    .map((s) => ({ rule: s.rule, line: text.slice(0, s.start).split('\n').length }))
    .sort((a, b) => a.line - b.line || a.rule.localeCompare(b.rule));
}
