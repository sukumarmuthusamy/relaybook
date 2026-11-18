import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ClipboardCommand } from './clipboard.ts';
import { clipboardCommands, copyToClipboard } from './clipboard.ts';

const found =
  (names: string[]) =>
  (program: string): string | null =>
    names.includes(program) ? `/usr/bin/${program}` : null;

describe('which tool copies', () => {
  it('uses PowerShell by its full path on Windows, with the text on stdin as UTF-8', () => {
    const [c, ...rest] = clipboardCommands({
      platform: 'win32',
      env: { SystemRoot: String.raw`C:\Windows` },
    });
    expect(rest).toEqual([]);
    expect(c?.file).toBe(
      path.win32.join(
        String.raw`C:\Windows`,
        'System32',
        'WindowsPowerShell',
        'v1.0',
        'powershell.exe',
      ),
    );
    expect(c?.args).toContain('-NoProfile');
    // The text is never in the command line.
    expect(c?.args.join(' ')).toContain('[Console]::In.ReadToEnd()');
    expect(c?.args.join(' ')).toContain('UTF8Encoding $false');
  });

  it('uses pbcopy on macOS', () => {
    const cmds = clipboardCommands({ platform: 'darwin', env: {} }, found(['pbcopy']));
    expect(cmds.map((c) => c.name)).toEqual(['pbcopy']);
  });

  it('prefers wl-copy under Wayland, then X tools; and takes what is installed', () => {
    const all = found(['wl-copy', 'xclip', 'xsel']);
    expect(
      clipboardCommands({ platform: 'linux', env: { WAYLAND_DISPLAY: 'wayland-0' } }, all).map(
        (c) => c.name,
      )[0],
    ).toBe('wl-copy');
    expect(
      clipboardCommands({ platform: 'linux', env: { DISPLAY: ':0' } }, all).map((c) => c.name),
    ).toEqual(['xclip', 'xsel', 'wl-copy']);
    const xclip = clipboardCommands({ platform: 'linux', env: { DISPLAY: ':0' } }, all)[0];
    expect(xclip?.args).toEqual(['-selection', 'clipboard']);
    expect(
      clipboardCommands({ platform: 'linux', env: {} }, found(['xsel'])).map((c) => c.name),
    ).toEqual(['xsel']);
    expect(clipboardCommands({ platform: 'linux', env: {} }, found([]))).toEqual([]);
  });
});

describe('copyToClipboard', () => {
  const a: ClipboardCommand = { file: '/a', args: [], name: 'a' };
  const b: ClipboardCommand = { file: '/b', args: [], name: 'b' };
  const env = { platform: 'linux' as const, env: {} };

  it('hands the text to the first tool that takes it', () => {
    const seen: [string, string][] = [];
    const r = copyToClipboard(
      'héllo ✓',
      env,
      (c, input) => {
        seen.push([c.name, input]);
        return c.name === 'b';
      },
      [a, b],
    );
    expect(r).toEqual({ ok: true, via: 'b' });
    expect(seen).toEqual([
      ['a', 'héllo ✓'],
      ['b', 'héllo ✓'],
    ]);
  });

  it('says when there is no tool, and when every tool failed', () => {
    expect(copyToClipboard('x', env, () => true, [])).toEqual({ ok: false, reason: 'none' });
    expect(copyToClipboard('x', env, () => false, [a, b])).toEqual({ ok: false, reason: 'failed' });
  });
});

// This one puts text on the real clipboard, so it runs in CI, or when asked for. It keeps
// the text that was there and puts it back. Windows only: it checks the PowerShell script.
const real =
  process.platform === 'win32' &&
  (process.env['CI'] !== undefined || process.env['RELAYBOOK_TEST_CLIPBOARD'] === '1');
describe('the real Windows clipboard', () => {
  (real ? it : it.skip)('round-trips text with accents, symbols and line breaks', () => {
    const ps = (script: string, input?: string): string => {
      const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
        encoding: 'utf8',
        ...(input === undefined ? {} : { input }),
        timeout: 15_000,
        windowsHide: true,
      });
      return r.status === 0 ? r.stdout : '';
    };
    const before = ps('[Console]::OutputEncoding = [Text.Encoding]::UTF8; Get-Clipboard -Raw');
    const text = ['Handoff — café ✓ 日本語', 'second line', 'third "quoted" line', ''].join('\r\n');
    try {
      expect(copyToClipboard(text)).toMatchObject({ ok: true });
      const back = ps('[Console]::OutputEncoding = [Text.Encoding]::UTF8; Get-Clipboard -Raw');
      // PowerShell ends what it prints with a line break of its own; the clipboard has none.
      expect(back.endsWith('\r\n') ? back.slice(0, -2) : back).toBe(text);
    } finally {
      spawnSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `Set-Clipboard -Value ([Console]::In.ReadToEnd())`,
        ],
        {
          input: before,
          encoding: 'utf8',
          timeout: 15_000,
          windowsHide: true,
        },
      );
    }
  });
});
