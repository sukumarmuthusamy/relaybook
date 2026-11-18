// Putting text on the clipboard with the operating system's own tool. No dependency.
//
// The text goes in on stdin as UTF-8 and never in the command line, so it can't be read
// from a process list and its size doesn't hit a command-line limit. Programs are started
// by an absolute path found on PATH (or, for PowerShell, in the system folder).

import { resolveProgram } from '@relaybook/core';
import { spawnSync } from 'node:child_process';
import path from 'node:path';

export interface ClipboardCommand {
  /** What to start, as an absolute path. */
  file: string;
  args: string[];
  /** A name for messages: `Set-Clipboard`, `pbcopy`, `wl-copy`, `xclip` or `xsel`. */
  name: string;
}

/** Runs a command with `input` on stdin. Returns whether it exited with 0. */
export type ClipboardRunner = (cmd: ClipboardCommand, input: string) => boolean;

export const runClipboardCommand: ClipboardRunner = (cmd, input) => {
  try {
    const r = spawnSync(cmd.file, cmd.args, {
      input,
      encoding: 'utf8',
      timeout: 5_000,
      windowsHide: true,
      stdio: ['pipe', 'ignore', 'ignore'],
    });
    return r.status === 0 && r.error === undefined;
  } catch {
    return false;
  }
};

export interface ClipboardEnv {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
}

/** PowerShell reads stdin as UTF-8 only when told to; its default would be the OEM code page. */
const POWERSHELL_SCRIPT =
  '[Console]::InputEncoding = New-Object System.Text.UTF8Encoding $false; ' +
  'Set-Clipboard -Value ([Console]::In.ReadToEnd())';

/** The tools that could copy on this system, in the order to try them. */
export function clipboardCommands(
  e: ClipboardEnv,
  find: (program: string) => string | null = (p) =>
    resolveProgram(p, e.env['PATH'] ?? e.env['Path'], e.platform),
): ClipboardCommand[] {
  const out: ClipboardCommand[] = [];
  const add = (program: string, args: string[], name: string): void => {
    const file = find(program);
    if (file !== null) out.push({ file, args, name });
  };
  if (e.platform === 'win32') {
    const root = e.env['SystemRoot'] ?? e.env['SYSTEMROOT'] ?? 'C:\\Windows';
    const ps = path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    out.push({
      file: ps,
      args: ['-NoProfile', '-NonInteractive', '-Command', POWERSHELL_SCRIPT],
      name: 'Set-Clipboard',
    });
    return out;
  }
  if (e.platform === 'darwin') {
    add('pbcopy', [], 'pbcopy');
    return out;
  }
  const wayland = (e.env['WAYLAND_DISPLAY'] ?? '') !== '';
  const x11 = (e.env['DISPLAY'] ?? '') !== '';
  if (wayland) add('wl-copy', [], 'wl-copy');
  if (x11 || !wayland) {
    add('xclip', ['-selection', 'clipboard'], 'xclip');
    add('xsel', ['--clipboard', '--input'], 'xsel');
  }
  if (!wayland) add('wl-copy', [], 'wl-copy');
  return out;
}

export type CopyResult = { ok: true; via: string } | { ok: false; reason: 'none' | 'failed' };

/** Copies `text`, trying each tool until one works. */
export function copyToClipboard(
  text: string,
  e: ClipboardEnv = { platform: process.platform, env: process.env },
  run: ClipboardRunner = runClipboardCommand,
  commands: ClipboardCommand[] = clipboardCommands(e),
): CopyResult {
  if (commands.length === 0) return { ok: false, reason: 'none' };
  for (const c of commands) if (run(c, text)) return { ok: true, via: c.name };
  return { ok: false, reason: 'failed' };
}
