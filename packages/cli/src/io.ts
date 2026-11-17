// What a command may touch: its output streams, the environment and the working folder.
// Commands get this instead of reaching for process globals, so tests run them in
// process with captured output.

export interface Io {
  out(text: string): void;
  err(text: string): void;
  env: NodeJS.ProcessEnv;
  cwd: string;
  /** True when stdout is a terminal. Colour also needs NO_COLOR unset. */
  tty: boolean;
  now(): number;
}

export function processIo(): Io {
  return {
    out: (t) => process.stdout.write(t),
    err: (t) => process.stderr.write(t),
    env: process.env,
    cwd: process.cwd(),
    tty: process.stdout.isTTY,
    now: Date.now,
  };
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

/** Removes control characters from stored text before it reaches a terminal. */
export function printable(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '?');
}
