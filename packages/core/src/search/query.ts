// Turning what a person typed into FTS5 queries. Every term is quoted, so nothing the
// user types is read as FTS5 syntax.

/** Terms kept from one query. */
export const MAX_TERMS = 16;

/**
 * Splits text into terms the way the index's unicode61 tokenizer (with diacritics
 * removed) does: runs of letters and digits, lower-cased, without accents.
 */
export function terms(text: string): string[] {
  const plain = text
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase();
  const out: string[] = [];
  for (const m of plain.matchAll(/[\p{L}\p{N}]+/gu)) {
    if (!out.includes(m[0])) out.push(m[0]);
    if (out.length === MAX_TERMS) break;
  }
  return out;
}

const quote = (t: string): string => `"${t.replaceAll('"', '""')}"`;

/** Every term must appear. */
export function allOf(ts: readonly string[]): string {
  return ts.map(quote).join(' ');
}

/** Any term may appear. */
export function anyOf(ts: readonly string[]): string {
  return ts.map(quote).join(' OR ');
}

/** The terms in this order, next to each other. */
export function phrase(ts: readonly string[]): string {
  return quote(ts.join(' '));
}

/** Any term, in the edited-files column only. */
export function inFiles(ts: readonly string[]): string {
  return `files : (${anyOf(ts)})`;
}
