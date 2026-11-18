// Reading and writing a JSON settings file without changing what isn't ours.
//
// The file's own style is kept: its indent, its line ending, a byte order mark and the
// final newline. Key order is kept because parse and stringify keep it. A file that isn't
// valid JSON, or whose top level isn't an object, is refused: Relaybook never guesses at
// a file it can't read.

import { createHash } from 'node:crypto';

export class ConnectError extends Error {
  readonly fix: string;
  constructor(message: string, fix: string) {
    super(message);
    this.name = 'ConnectError';
    this.fix = fix;
  }
}

export interface Style {
  indent: string;
  eol: '\n' | '\r\n';
  bom: boolean;
  finalNewline: boolean;
}

export const DEFAULT_STYLE: Style = { indent: '  ', eol: '\n', bom: false, finalNewline: true };

export type JsonObject = Record<string, unknown>;

export const sha256 = (data: Uint8Array | string): string =>
  createHash('sha256').update(data).digest('hex');

export const isObject = (v: unknown): v is JsonObject =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function detectIndent(text: string): string {
  const m = /^[ \t]+(?=\S)/m.exec(text);
  return m === null ? '  ' : m[0].slice(0, 8);
}

/** The parsed top-level object and the style to write it back in. */
export function parseJsonFile(
  bytes: Uint8Array,
  label: string,
): { value: JsonObject; style: Style } {
  let text = Buffer.from(bytes).toString('utf8');
  const bom = text.startsWith('﻿');
  if (bom) text = text.slice(1);
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new ConnectError(
      `${label} is not valid JSON, so Relaybook did not touch it.`,
      `Fix or remove ${label}, then run the command again.`,
    );
  }
  if (!isObject(value))
    throw new ConnectError(
      `${label} does not hold a JSON object at its top level, so Relaybook did not touch it.`,
      `Fix ${label}, then run the command again.`,
    );
  return {
    value,
    style: {
      indent: detectIndent(text),
      eol: text.includes('\r\n') ? '\r\n' : '\n',
      bom,
      finalNewline: text.endsWith('\n') || text.trim() === '',
    },
  };
}

export function serializeJson(value: JsonObject, style: Style): string {
  let text = JSON.stringify(value, null, style.indent);
  if (style.eol === '\r\n') text = text.replace(/\n/g, '\r\n');
  if (style.finalNewline) text += style.eol;
  return (style.bom ? '﻿' : '') + text;
}
