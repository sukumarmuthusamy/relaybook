// Text from a reviewer is untrusted: it's quoted to people and to models. Before it's shown it
// loses what could rewrite a terminal or hide what a line says: control characters, ANSI
// escape sequences and the Unicode bidirectional controls. The same pass runs before a
// value is masked, so a secret can't be split by a control character and then read as one
// word after the controls are gone.

import type { Masker } from '../mask/masker.ts';

const chars = (...codes: number[]): string => codes.map((c) => String.fromCodePoint(c)).join('');
const range = (from: number, to: number): string => chars(from, 0x2d, to);

/* eslint-disable no-control-regex */
// ESC sequences: CSI (ESC [ ... final), OSC (ESC ] ... BEL or ESC then a backslash), and
// the two-character ones (ESC and one more character).
const ANSI =
  /\x1b\[[\x30-\x3f]*[\x20-\x2f]*[\x40-\x7e]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\x5c)?|\x1b[\x20-\x7e]?/g;
/** C0 except tab and line feed, DEL, and C1. */
const CONTROLS = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;
/* eslint-enable no-control-regex */
/** U+061C, U+200E, U+200F, U+202A to U+202E, U+2066 to U+2069. */
const BIDI = new RegExp(
  `[${chars(0x61c, 0x200e, 0x200f)}${range(0x202a, 0x202e)}${range(0x2066, 0x2069)}]`,
  'g',
);
/** U+200B, U+2060 and U+FEFF: invisible, and able to split a secret past the masker. */
const INVISIBLE = new RegExp(`[${chars(0x200b, 0x2060, 0xfeff)}]`, 'g');
/** A surrogate half with no partner: it can't be written as UTF-8, so it would read back changed. */
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;
/** U+2028 and U+2029. */
const LINE_SEPARATORS = new RegExp(`[${chars(0x2028, 0x2029)}]`, 'g');

/**
 * Removes escape sequences, control characters and bidirectional controls. Line feeds and
 * tabs stay, a carriage return becomes a line feed (or is dropped after a line feed), and
 * U+2028 and U+2029 become line feeds.
 */
export function sanitizeText(text: string): string {
  return text
    .replace(ANSI, '')
    .replace(/\r\n?/g, '\n')
    .replace(LINE_SEPARATORS, '\n')
    .replace(CONTROLS, '')
    .replace(BIDI, '')
    .replace(INVISIBLE, '')
    .replace(LONE_SURROGATE, chars(0xfffd));
}

/** One line: every break and run of white space becomes one space. */
export function sanitizeLine(text: string): string {
  return sanitizeText(text).replace(/\s+/g, ' ').trim();
}

/** At most `max` characters, ending in an ellipsis when it was cut. */
export function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  // Not in the middle of a surrogate pair.
  let end = max - 1;
  const c = text.charCodeAt(end - 1);
  if (c >= 0xd800 && c <= 0xdbff) end--;
  // Not in the middle of a mask token either: back up to where it starts.
  const open = text.lastIndexOf('[masked:', end - 1);
  if (open !== -1 && open < end) {
    const close = text.indexOf(']', open);
    if (close === -1 || close >= end) end = open;
  }
  return `${text.slice(0, end)}…`;
}

export interface CleanOptions {
  max: number;
  /** One line (file names, names, reasons) or text that may have line breaks. */
  line: boolean;
}

/**
 * Sanitized, then masked, then cut to size. In this order so that controls can't split a
 * secret past the masker, and so that a mask token is never cut in half before the masker
 * has seen it.
 */
export function cleanText(masker: Masker, text: string, o: CleanOptions): string {
  const plain = o.line ? sanitizeLine(text) : sanitizeText(text).trim();
  return clip(masker.mask(plain), o.max);
}
