// The operational log: logs/relaybook.log, one JSON object per line, rotated by size.
//
// The log never holds session text. Fields are numbers, booleans, null, or short
// strings made of id characters; anything else is replaced with "[dropped]". Errors
// are logged by their code only, because error messages can quote the input.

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
  /** Applied to every string field that passes the id check. The masker plugs in here. */
  mask?: (s: string) => string;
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

  private clean(fields: LogFields): Record<string, LogValue> {
    const out: Record<string, LogValue> = {};
    for (const [key, value] of Object.entries(fields)) {
      if (!SAFE_KEY.test(key)) continue;
      if (typeof value === 'string') {
        const masked = this.options.mask ? this.options.mask(value) : value;
        out[key] = SAFE_STRING.test(masked) ? masked : DROPPED;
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
        code: SAFE_STRING.test(code) ? code : DROPPED,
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
