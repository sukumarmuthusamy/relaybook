// The operational log: logs/relaybook.log, one JSON object per line, rotated by size.
//
// The log never holds session text. Fields are numbers, booleans, null, or short
// strings made of id characters; anything else is replaced with "[dropped]". Errors
// are logged by their code only, because error messages can quote the input.
//
// Every string goes through the masker first, so there's no way to make a Logger that
// skips it. A string the masker changes, or that it fails on, is dropped: a masked
// token isn't an id, and the log has no use for one.

import { renameSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { appendFileSecure, errorCode, retryBusy } from './fsutil.ts';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
export type LogValue = number | boolean | null | string;
export type LogFields = Readonly<Record<string, LogValue>>;

const SAFE_STRING = /^[A-Za-z0-9._:@/+=-]{0,128}$/;
const SAFE_KEY = /^[A-Za-z][A-Za-z0-9_]{0,31}$/;
export const DROPPED = '[dropped]';

export interface LoggerOptions {
  dir: string;
  maxBytes: number;
  keep: number;
  /** The masker. Every string field and the code go through it. */
  mask: (s: string) => string;
  now?: () => number;
}

export class Logger {
  readonly file: string;
  private readonly options: LoggerOptions;

  constructor(options: LoggerOptions) {
    this.options = options;
    this.file = path.join(options.dir, 'relaybook.log');
  }

  debug(code: string, fields: LogFields = {}): void {
    this.write('debug', code, fields);
  }
  info(code: string, fields: LogFields = {}): void {
    this.write('info', code, fields);
  }
  warn(code: string, fields: LogFields = {}): void {
    this.write('warn', code, fields);
  }
  /** Logs an error by its code (ENOENT, SQLITE_BUSY) or name, never its message. */
  error(code: string, err: unknown, fields: LogFields = {}): void {
    const name = err instanceof Error ? err.name : typeof err;
    this.write('error', code, { ...fields, err: errorCode(err) ?? name });
  }

  /** The string if it's id-like and the masker leaves it alone, else DROPPED. Fails closed. */
  private safe(value: string): string {
    if (!SAFE_STRING.test(value)) return DROPPED;
    try {
      return this.options.mask(value) === value ? value : DROPPED;
    } catch {
      return DROPPED;
    }
  }

  private clean(fields: LogFields): Record<string, LogValue> {
    const out: Record<string, LogValue> = {};
    for (const [key, value] of Object.entries(fields)) {
      if (!SAFE_KEY.test(key)) continue;
      if (typeof value === 'string') {
        out[key] = this.safe(value);
      } else if (typeof value === 'number') {
        out[key] = Number.isFinite(value) ? value : null;
      } else {
        out[key] = value;
      }
    }
    return out;
  }

  private write(level: LogLevel, code: string, fields: LogFields): void {
    // Logging must never break the caller.
    try {
      const at = new Date((this.options.now ?? Date.now)()).toISOString();
      const line = JSON.stringify({
        at,
        level,
        code: this.safe(code),
        ...this.clean(fields),
      });
      this.rotateIfNeeded();
      appendFileSecure(this.file, `${line}\n`);
    } catch {
      // Nothing else to do: the log is the place errors would be reported.
    }
  }

  private rotateIfNeeded(): void {
    let size: number;
    try {
      size = statSync(this.file).size;
    } catch {
      return;
    }
    if (size < this.options.maxBytes) return;
    const { keep } = this.options;
    rmSync(`${this.file}.${String(keep)}`, { force: true });
    for (let i = keep - 1; i >= 1; i--) {
      const from = `${this.file}.${String(i)}`;
      try {
        retryBusy(() => {
          renameSync(from, `${this.file}.${String(i + 1)}`);
        });
      } catch {
        // A missing older file is normal.
      }
    }
    retryBusy(() => {
      renameSync(this.file, `${this.file}.1`);
    });
  }
}
