// A throwaway project and data folder for the rules tests. Nothing here touches the real
// checkout or the real data folder.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ConnectFs } from '../../connect/fs.ts';
import { createContext } from '../../context.ts';
import type { Io } from '../../io.ts';
import { CliError } from '../../io.ts';
import { main } from '../../main.ts';
import { runRulesCommand } from '../command.ts';

export const NOW = Date.UTC(2026, 10, 19, 12);

export interface Run {
  code: number;
  out: string;
  err: string;
}

export interface Rig {
  /** The folder holding everything. */
  dir: string;
  /** The project: a folder with a `.git` entry. */
  repo: string;
  home: string;
  env: NodeJS.ProcessEnv;
  write(rel: string, content: string | Buffer): void;
  read(rel: string): string;
  readBytes(rel: string): Buffer;
  run(args: string[], options?: { cwd?: string }): Promise<Run>;
  /** Runs `rules ...` in process with chosen file operations. */
  runWith(args: string[], fs: ConnectFs, options?: { cwd?: string }): Run;
  json(r: Run): Record<string, unknown>;
  cleanup(): void;
}

export function makeRig(prefix = 'rb-rules-'): Rig {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  const repo = path.join(dir, 'repo');
  const home = path.join(dir, 'home');
  mkdirSync(path.join(repo, '.git'), { recursive: true });
  const env: NodeJS.ProcessEnv = {
    RELAYBOOK_HOME: home,
    CLAUDE_CONFIG_DIR: path.join(dir, 'claude'),
    CODEX_HOME: path.join(dir, 'codex'),
    HOME: path.join(dir, 'user'),
    USERPROFILE: path.join(dir, 'user'),
    NO_COLOR: '1',
    PATH: process.env['PATH'] ?? '',
    SYSTEMROOT: process.env['SYSTEMROOT'] ?? '',
  };
  const ioFor = (cwd: string, sink: { out: string; err: string }): Io => ({
    out: (t) => (sink.out += t),
    err: (t) => (sink.err += t),
    env,
    cwd,
    tty: false,
    now: () => NOW,
  });
  const file = (rel: string): string => path.join(repo, ...rel.split('/'));
  return {
    dir,
    repo,
    home,
    env,
    write(rel, content) {
      mkdirSync(path.dirname(file(rel)), { recursive: true });
      writeFileSync(file(rel), content);
    },
    read: (rel) => readFileSync(file(rel), 'utf8'),
    readBytes: (rel) => readFileSync(file(rel)),
    async run(args, options = {}) {
      const sink = { out: '', err: '' };
      const code = await main(['rules', ...args], ioFor(options.cwd ?? repo, sink));
      return { code, ...sink };
    },
    runWith(args, fs, options = {}) {
      const sink = { out: '', err: '' };
      const io = ioFor(options.cwd ?? repo, sink);
      try {
        const out = runRulesCommand(createContext(io), args, { fs });
        const json = args.includes('--json');
        if (json) sink.out = `${JSON.stringify(out.json, null, 2)}\n`;
        else sink.out = out.text.length > 0 ? `${out.text.join('\n')}\n` : '';
        return { code: out.exit ?? 0, ...sink };
      } catch (err) {
        if (!(err instanceof CliError)) throw err;
        sink.err = `relaybook: ${err.message}\n  Fix: ${err.fix}\n`;
        return { code: err.exit, ...sink };
      }
    },
    json: (r) => JSON.parse(r.out) as Record<string, unknown>,
    cleanup() {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    },
  };
}

export const SOURCE = '.relaybook/rules.md';
export const RULES = '---\ntargets: [claude-code, codex]\n---\n# Rules\n\nBe kind.\nWrite tests.\n';
