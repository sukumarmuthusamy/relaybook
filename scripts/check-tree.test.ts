import { describe, expect, it } from 'vitest';
import {
  MEDIA_MAX_BYTES,
  TEXT_MAX_BYTES,
  checkFiles,
  contentProblems,
  pathProblems,
} from './check-tree.ts';

const text = (s: string): Uint8Array => new TextEncoder().encode(s);
// Fake credentials are assembled at runtime so no secret-shaped literal is committed.
const fake = (...parts: string[]): string => parts.join('');
const repeat = (c: string, n: number): string => c.repeat(n);
const privateDir = fake('.', 'internal');

describe('pathProblems', () => {
  it.each([
    [`${privateDir}/notes.md`],
    [`packages/x/${privateDir.toUpperCase()}/a.ts`],
    ['CLAUDE.md'],
    ['Agents.md'],
    ['GEMINI.md'],
    ['docs/CLAUDE.local.md'],
    ['.claude/settings.json'],
    ['packages/core/.codex/config.toml'],
    ['.mcp.json'],
    ['.github/copilot-instructions.md'],
    ['.relaybook/local/brief.md'],
    ['.env'],
    ['config/.env.production'],
    ['certs/server.pem'],
    ['id_ed25519'],
    ['dir\\.cursor\\rules.md'],
    // Nested local state, local benchmark output and public keys (guard parity).
    ['packages/x/.relaybook/local/brief.md'],
    ['.Relaybook/Local'],
    ['bench/results/local/sqlite.json'],
    ['bench\\results\\local\\run.json'],
    ['home/id_rsa.pub'],
  ])('flags %s', (path) => {
    expect(pathProblems(path)).not.toEqual([]);
  });

  it.each([
    ['README.md'],
    ['.env.example'],
    ['packages/core/src/index.ts'],
    ['docs/agents/CLAUDE.md'],
    ['spikes/sqlite/probes.ts'],
    ['.github/workflows/ci.yml'],
    ['internal/notes.md'],
    ['bench/results/README.md'],
    ['.relaybook/config.json'],
  ])('allows %s', (path) => {
    expect(pathProblems(path)).toEqual([]);
  });
});

describe('contentProblems', () => {
  it('flags secret shapes', () => {
    const samples = [
      fake('-----BEGIN ', 'OPENSSH PRIVATE', ' KEY-----'),
      fake('AKIA', repeat('Q', 16)),
      fake('gh', 'p_', repeat('a', 36)),
      fake('github', '_pat_', repeat('b', 70)),
      fake('sk-', 'ant-', repeat('c', 30)),
      fake('sk-', 'proj-', repeat('d', 40)),
      fake('xo', 'xb-', repeat('1', 12)),
      fake('xo', 'xo-', repeat('2', 12)),
      fake('np', 'm_', repeat('f', 36)),
      fake('AI', 'za', repeat('e', 35)),
    ];
    for (const sample of samples) {
      expect(contentProblems('a.ts', text(`const x = '${sample}';`)), sample).not.toEqual([]);
    }
  });

  it('flags references to the private folder outside .gitignore', () => {
    const ref = `see ${privateDir}/plan.md`;
    expect(contentProblems('README.md', text(ref))).toContain(
      'reference to the private working folder',
    );
    expect(contentProblems('.gitignore', text(ref))).toEqual([]);
    expect(contentProblems('a.ts', text(`x${privateDir}Name`))).toEqual([]);
    expect(contentProblems('a.md', text(`see ${privateDir.toUpperCase()}\\x`))).toContain(
      'reference to the private working folder',
    );
  });

  it('flags binaries outside the media allowlist', () => {
    const bin = new Uint8Array([1, 2, 0, 3]);
    expect(contentProblems('data.db', bin)).toEqual(['binary file outside the media allowlist']);
    expect(contentProblems('shot.PNG', bin)).toEqual([]);
  });

  // A PNG-like file: magic bytes, a NUL, then a tEXt-style chunk with metadata.
  const mediaWith = (metadata: string): Uint8Array => {
    const meta = Buffer.from(metadata, 'latin1');
    return new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, ...meta, 0xff]);
  };

  it('scans media metadata for private paths and tokens', () => {
    expect(contentProblems('shot.png', mediaWith(`Source\0${privateDir}/notes.md`))).toEqual([
      'reference to the private working folder',
    ]);
    expect(
      contentProblems('demo.mp4', mediaWith(`comment\0${fake('gh', 'p_', repeat('z', 36))}`)),
    ).toEqual(['looks like a GitHub token']);
    expect(contentProblems('clean.png', mediaWith('Software\0Example 1.0'))).toEqual([]);
  });

  it('reports both the binary type and any secret inside it', () => {
    expect(contentProblems('dump.bin', mediaWith(fake('np', 'm_', repeat('k', 36))))).toEqual([
      'binary file outside the media allowlist',
      'looks like a npm token',
    ]);
  });

  it('enforces size limits', () => {
    expect(contentProblems('big.txt', new Uint8Array(TEXT_MAX_BYTES + 1).fill(97))).toEqual([
      'text file over 5 MB',
    ]);
    expect(contentProblems('big.mp4', new Uint8Array(MEDIA_MAX_BYTES + 1))).toEqual([
      'media file over 10 MB',
    ]);
  });

  it('passes ordinary source', () => {
    expect(contentProblems('a.ts', text("export const skip = 'sk-short';\n"))).toEqual([]);
  });
});

describe('checkFiles', () => {
  it('reports path and content problems with the file name', () => {
    const files: Record<string, string> = { 'CLAUDE.md': 'rules', 'ok.ts': 'export {};' };
    const report = checkFiles(Object.keys(files), (p) => text(files[p] ?? ''));
    expect(report).toEqual(['CLAUDE.md: local agent instructions']);
  });
});
