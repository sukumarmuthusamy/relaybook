// What a command may touch: its output streams, the environment and the working folder.
// Commands get this instead of reaching for process globals, so tests run them in
// process with captured output.

import { readSync } from 'node:fs';

export interface Io {
  out(text: string): void;
  err(text: string): void;
  env: NodeJS.ProcessEnv;
  cwd: string;
  /** True when stdout is a terminal. Colour also needs NO_COLOR unset. */
  tty: boolean;
  now(): number;
  /** All of stdin, at most `maxBytes`; refuses a terminal and anything longer. Not set in most tests. */
  stdin?(maxBytes: number): string;
}

export function processIo(): Io {
  return {
    out: (t) => process.stdout.write(t),
    err: (t) => process.stderr.write(t),
    env: process.env,
    cwd: process.cwd(),
    tty: process.stdout.isTTY,
    now: Date.now,
    stdin: readStdin,
  };
}

/** Reads piped input up to `maxBytes`. A terminal, or more than that, is a usage error. */
function readStdin(maxBytes: number): string {
  if (process.stdin.isTTY)
    throw new CliError(
      'usage',
      'There is no input: nothing was piped in.',
      'Pass --file <path>, or pipe the JSON in.',
      EXIT.usage,
    );
  const chunks: Buffer[] = [];
  let total = 0;
  const buf = Buffer.alloc(64 * 1024);
  for (;;) {
    let n: number;
    try {
      n = readSync(0, buf, 0, buf.length, null);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EOF') break;
      if (code === 'EAGAIN') continue;
      throw new CliError(
        'usage',
        'The input could not be read.',
        'Pass --file <path> instead.',
        EXIT.usage,
      );
    }
    if (n === 0) break;
    total += n;
    if (total > maxBytes)
      throw new CliError(
        'usage',
        `The input is larger than ${String(maxBytes)} bytes.`,
        'Send fewer findings, or split them into several files.',
        EXIT.usage,
      );
    chunks.push(Buffer.from(buf.subarray(0, n)));
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** Exit codes, documented in docs/commands.md. */
export const EXIT = {
  ok: 0,
  error: 1,
  usage: 2,
  busy: 3,
  problems: 4,
} as const;

/** An error a person can act on: what happened, and one line saying how to fix it. */
export class CliError extends Error {
  readonly fix: string;
  readonly exit: number;
  readonly code: string;
  constructor(code: string, message: string, fix: string, exit: number = EXIT.error) {
    super(message);
    this.name = 'CliError';
    this.code = code;
    this.fix = fix;
    this.exit = exit;
  }
}

export interface Style {
  bold(s: string): string;
  dim(s: string): string;
  red(s: string): string;
  yellow(s: string): string;
  green(s: string): string;
}

export function styleFor(io: Io): Style {
  const noColor = io.env['NO_COLOR'] !== undefined && io.env['NO_COLOR'] !== '';
  const on = io.tty && !noColor && io.env['TERM'] !== 'dumb';
  const wrap =
    (open: number, close: number) =>
    (s: string): string =>
      on ? `\u001b[${String(open)}m${s}\u001b[${String(close)}m` : s;
  return {
    bold: wrap(1, 22),
    dim: wrap(2, 22),
    red: wrap(31, 39),
    yellow: wrap(33, 39),
    green: wrap(32, 39),
  };
}

/**
 * Removes control characters and the Unicode bidirectional controls (which can make a line
 * read differently from what it says) from stored text before it reaches a terminal.
 */
export function printable(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f؜‎‏‪-‮⁦-⁩]/g, '?');
}
