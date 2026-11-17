// Checks every tracked file for things that must never be committed: local agent
// and tool folders, local state and benchmark output, environment files, private
// keys, secret-shaped strings (also inside media and binary metadata), and binaries
// outside the media allowlist. Runs in CI and needs no npm install.
// Usage: node scripts/check-tree.ts
import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { extname, posix } from 'node:path';

export const TEXT_MAX_BYTES = 5 * 1024 * 1024;
export const MEDIA_MAX_BYTES = 10 * 1024 * 1024;

const MEDIA_EXT = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.ico',
  '.mp4',
  '.webm',
  '.woff',
  '.woff2',
]);

// Local agent instructions and tool state live next to the code but stay local.
const ROOT_FILES = new Set(['claude.md', 'agents.md', 'gemini.md', '.mcp.json']);
const TOOL_DIRS = new Set(['.claude', '.codex', '.cursor', '.gemini', '.agents', '.windsurf']);
const PRIVATE_DIR = '.internal';
const KEY_EXT = new Set(['.pem', '.key', '.p12', '.pfx']);
const SSH_KEY = /^id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/;

export function pathProblems(path: string): string[] {
  const normalized = path.replaceAll('\\', '/');
  const lower = normalized.toLowerCase();
  const segments = lower.split('/');
  const base = segments[segments.length - 1] ?? '';
  const problems: string[] = [];

  if (segments.includes(PRIVATE_DIR)) problems.push('private working folder');
  if (segments.some((s) => TOOL_DIRS.has(s))) problems.push('local agent tool folder');
  if (segments.length === 1 && ROOT_FILES.has(base)) problems.push('local agent instructions');
  if (base === 'claude.local.md') problems.push('local agent instructions');
  if (lower === '.github/copilot-instructions.md') problems.push('local agent instructions');
  if (/(^|\/)\.relaybook\/local(\/|$)/.test(lower)) problems.push('local relaybook state');
  if (/^bench\/results\/local(\/|$)/.test(lower)) problems.push('local benchmark results');
  if (/^\.env(\..+)?$/.test(base) && base !== '.env.example') problems.push('environment file');
  if (KEY_EXT.has(posix.extname(base)) || SSH_KEY.test(base)) problems.push('key file');
  return problems;
}

// Each pattern matches the shape of a real credential, not the pattern text itself.
const SECRET_SHAPES: [string, RegExp][] = [
  ['private key block', /-----BEGIN [A-Z ]{0,20}PRIVATE KEY-----/],
  ['AWS access key id', /\bAKIA[0-9A-Z]{16}\b/],
  ['GitHub token', /\bgh[pousr]_[A-Za-z0-9]{36,}\b/],
  ['GitHub fine-grained token', /\bgithub_pat_[A-Za-z0-9_]{60,}\b/],
  ['Anthropic API key', /\bsk-ant-[A-Za-z0-9_-]{20,}/],
  ['OpenAI API key', /\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}/],
  ['Slack token', /\bxox[abposr]-[A-Za-z0-9-]{10,}/],
  ['npm token', /\bnpm_[A-Za-z0-9]{36}\b/],
  ['Google API key', /\bAIza[0-9A-Za-z_-]{35}\b/],
];

const PRIVATE_REF = /\.internal[\\/]/i;

export function contentProblems(path: string, bytes: Uint8Array): string[] {
  const problems: string[] = [];
  const isMedia = MEDIA_EXT.has(extname(path).toLowerCase());
  const isBinary = bytes.subarray(0, 8000).includes(0);
  if (isMedia && bytes.length > MEDIA_MAX_BYTES) {
    problems.push('media file over 10 MB');
    return problems;
  }
  if (!isMedia && isBinary) problems.push('binary file outside the media allowlist');
  if (!isBinary && bytes.length > TEXT_MAX_BYTES) {
    problems.push('text file over 5 MB');
    return problems;
  }
  // Binary files are scanned as latin1 too: PNG text chunks, EXIF fields and video
  // metadata can hold a local path or a pasted token.
  const text = Buffer.from(bytes).toString(isBinary ? 'latin1' : 'utf8');
  if (path !== '.gitignore' && PRIVATE_REF.test(text)) {
    problems.push('reference to the private working folder');
  }
  for (const [name, shape] of SECRET_SHAPES) {
    if (shape.test(text)) problems.push(`looks like a ${name}`);
  }
  return problems;
}

export function checkFiles(paths: readonly string[], read: (path: string) => Uint8Array): string[] {
  const report: string[] = [];
  for (const path of paths) {
    const problems = [...pathProblems(path), ...contentProblems(path, read(path))];
    for (const problem of problems) report.push(`${path}: ${problem}`);
  }
  return report;
}

function main(): void {
  const out = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8', maxBuffer: 64 << 20 });
  const paths = out.split('\0').filter((p) => p !== '');
  const report = checkFiles(paths, (path) => {
    // Submodules and deleted-but-tracked paths have nothing to read.
    if (!statSync(path, { throwIfNoEntry: false })?.isFile()) return new Uint8Array();
    return readFileSync(path);
  });
  if (report.length > 0) {
    process.stderr.write(`${report.join('\n')}\n`);
    process.stderr.write(
      `\n${String(report.length)} problem(s) in ${String(paths.length)} files.\n`,
    );
    process.exitCode = 1;
    return;
  }
  process.stdout.write(`Checked ${String(paths.length)} files. No problems found.\n`);
}

if (import.meta.main) main();
