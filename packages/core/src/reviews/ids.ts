// Review and finding ids.
//
// A review id is `r` and eight random Crockford base32 characters. A finding id is the
// review id, a dash, and the first ten or more hex characters of a hash of the finding's
// content. It's stored in the record, so it never depends on where a finding sits in a
// list. The same finding sent twice has the same id; that is what makes a submit safe to
// repeat.

import { createHash, randomBytes } from 'node:crypto';
import type { Tool } from '../events.ts';
import type { Severity } from './types.ts';
import { FID, RID } from './types.ts';

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

export function newRid(random: (n: number) => Uint8Array = randomBytes): string {
  const bytes = random(8);
  let out = 'r';
  for (let i = 0; i < 8; i++) out += ALPHABET[(bytes[i] ?? 0) & 31] ?? '0';
  return out;
}

/** A record id: random, and unique per record. */
export const newRecordId = (): string => randomBytes(8).toString('hex');

/** The full hash a finding id starts from. The text is the masked text. */
export function findingDigest(
  rid: string,
  reviewer: Tool,
  severity: Severity,
  file: string | null,
  line: number | null,
  text: string,
): string {
  return createHash('sha256')
    .update(
      [rid, reviewer, severity, file ?? '', line === null ? '' : String(line), text].join('\0'),
    )
    .digest('hex');
}

/** Starts at ten hex characters and grows while another finding in the review holds the id. */
export function chooseFid(rid: string, digest: string, taken: ReadonlySet<string>): string {
  for (let n = 10; n <= 64; n += 2) {
    const fid = `${rid}-${digest.slice(0, n)}`;
    if (!taken.has(fid)) return fid;
  }
  // 64 hex characters can't collide with a different digest. Not reached.
  return `${rid}-${digest}`;
}

/**
 * Brings what someone typed to the stored form: `r`, then upper-case base32 for a review
 * id, and lower-case hex after the dash.
 */
export function normalizeId(input: string): string {
  const t = input.trim();
  const dash = t.indexOf('-');
  const head = dash === -1 ? t : t.slice(0, dash);
  // Only an r (or R) is a review id's first letter; anything else is left to match nothing.
  const fixed =
    head.length === 0
      ? head
      : head.startsWith('r') || head.startsWith('R')
        ? `r${head.slice(1).toUpperCase()}`
        : head.toUpperCase();
  return dash === -1 ? fixed : `${fixed}-${t.slice(dash + 1).toLowerCase()}`;
}

export type Resolved =
  { kind: 'one'; id: string } | { kind: 'none' } | { kind: 'many'; ids: string[] };

/** The one id that `prefix` starts, or why there isn't one. A full id matches itself. */
export function resolvePrefix(prefix: string, ids: readonly string[]): Resolved {
  const p = normalizeId(prefix);
  if (p.length < 3 || !/^r[0-9A-Z]/.test(p)) return { kind: 'none' };
  if (ids.includes(p)) return { kind: 'one', id: p };
  const hits = ids.filter((id) => id.startsWith(p));
  if (hits.length === 1 && hits[0] !== undefined) return { kind: 'one', id: hits[0] };
  return hits.length === 0 ? { kind: 'none' } : { kind: 'many', ids: hits.slice(0, 10) };
}

export const isRid = (v: unknown): v is string => typeof v === 'string' && RID.test(v);
export const isFid = (v: unknown): v is string => typeof v === 'string' && FID.test(v);
export const ridOf = (fid: string): string => fid.slice(0, fid.indexOf('-'));
