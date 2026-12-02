import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  symlinkSync,
} from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EXIT } from '../io.ts';
import { makeRig, RULES, SOURCE } from './test-support/rig.ts';
import type { Rig } from './test-support/rig.ts';

let rig: Rig;
beforeEach(() => {
  rig = makeRig();
});
afterEach(() => {
  rig.cleanup();
});

const BOM = String.fromCharCode(0xfeff);
const START = '<!-- relaybook:start (managed, edit .relaybook/rules.md instead) -->';
const files = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir).sort() : []);

/** A file symlink, or null where the account may not make one (Windows without a privilege). */
function fileLink(target: string, link: string): boolean {
  try {
    symlinkSync(target, link, 'file');
    return true;
  } catch {
    return false;
  }
}

describe('rules init', () => {
  it('creates the source and nothing else, in the git root, with the default tools', async () => {
    mkdirSync(path.join(rig.repo, 'a', 'b'), { recursive: true });
    const r = await rig.run(['init', '--json'], { cwd: path.join(rig.repo, 'a', 'b') });
    expect(r.code, r.err).toBe(EXIT.ok);
    expect(rig.json(r)).toMatchObject({ action: 'init', targets: ['claude-code', 'codex'] });
    expect(rig.read(SOURCE)).toContain('targets: [claude-code, codex]');
    expect(files(rig.repo)).toEqual(['.git', '.relaybook', 'a']);
    expect(existsSync(rig.home)).toBe(false);
  });

  it('takes --targets, and refuses an unknown tool', async () => {
    expect((await rig.run(['init', '--targets', 'codex'])).code).toBe(EXIT.ok);
    expect(rig.read(SOURCE)).toContain('targets: [codex]');
    const bad = await rig.run(['init', '--targets', 'cursor']);
    expect(bad.code).toBe(EXIT.usage);
    expect(bad.err).toContain('cursor');
  });

  it('refuses when the source exists, and leaves it as it is', async () => {
    rig.write(SOURCE, RULES);
    const r = await rig.run(['init']);
    expect(r.code).toBe(EXIT.error);
    expect(r.err).toContain('already exists');
    expect(rig.read(SOURCE)).toBe(RULES);
  });

  it('refuses a .relaybook that is a file or a link', async () => {
    rig.write('.relaybook', 'not a folder');
    const r = await rig.run(['init']);
    expect(r.code).toBe(EXIT.error);
    expect(r.err).toContain('a file');
  });

  it('accepts an existing .relaybook, and works beside the review folder', async () => {
    rig.write('.relaybook/local/.gitignore', '*');
    rig.write('.relaybook/local/REVIEW-rABCDEFGH.md', 'brief');
    expect((await rig.run(['init'])).code).toBe(EXIT.ok);
    expect(files(path.join(rig.repo, '.relaybook'))).toEqual(['local', 'rules.md']);
    expect(files(path.join(rig.repo, '.relaybook', 'local'))).toEqual([
      '.gitignore',
      'REVIEW-rABCDEFGH.md',
    ]);
  });

  it('never touches a tool file', async () => {
    rig.write('CLAUDE.md', 'mine\n');
    await rig.run(['init']);
    expect(rig.read('CLAUDE.md')).toBe('mine\n');
    expect(existsSync(path.join(rig.repo, 'AGENTS.md'))).toBe(false);
  });
});

describe('rules sync', () => {
  it('shows what it would do and writes nothing without --write', async () => {
    rig.write(SOURCE, RULES);
    const r = await rig.run(['sync']);
    expect(r.code).toBe(EXIT.ok);
    expect(r.out).toContain('CLAUDE.md: missing; it would be created');
    expect(r.out).toContain('AGENTS.md: missing; it would be created');
    expect(r.out).toContain('Nothing was written. Add --write');
    expect(existsSync(path.join(rig.repo, 'CLAUDE.md'))).toBe(false);
    expect(existsSync(rig.home)).toBe(false);
  });

  it('creates the listed tool files, and a second run writes nothing and makes no backup', async () => {
    rig.write(SOURCE, RULES);
    const first = await rig.run(['sync', '--write']);
    expect(first.code, first.err).toBe(EXIT.ok);
    expect(rig.read('CLAUDE.md')).toBe(rig.read('AGENTS.md'));
    expect(rig.read('CLAUDE.md')).toContain(`${START}\n<!-- relaybook:hash sha256:`);
    expect(rig.read('CLAUDE.md')).toContain(
      '# Rules\n\nBe kind.\nWrite tests.\n<!-- relaybook:end -->',
    );
    const before = rig.readBytes('CLAUDE.md');
    const second = await rig.run(['sync', '--write', '--json']);
    expect(rig.json(second)).toMatchObject({ status: 'in-sync', written: false, backups: [] });
    expect(rig.readBytes('CLAUDE.md').equals(before)).toBe(true);
    // No backup and no record is left behind by either run.
    expect(files(path.join(rig.home, 'rules-sync')).filter((n) => n !== '.lock')).toEqual([]);
  });

  it('with no tools listed, updates only the files that exist and creates none', async () => {
    rig.write(SOURCE, '# Rules\nBe kind.\n');
    rig.write('AGENTS.md', '# Agents\n');
    const r = await rig.run(['sync', '--write']);
    expect(r.code).toBe(EXIT.ok);
    expect(rig.read('AGENTS.md').startsWith('# Agents\n\n' + START)).toBe(true);
    expect(existsSync(path.join(rig.repo, 'CLAUDE.md'))).toBe(false);
    const none = makeRig();
    try {
      none.write(SOURCE, '# Rules\nBe kind.\n');
      const r2 = await none.run(['sync']);
      expect(r2.out).toContain('No tool rules files to keep in step');
      expect((await none.run(['check'])).code).toBe(EXIT.ok);
    } finally {
      none.cleanup();
    }
  });

  it('keeps every byte outside the markers, including CRLF and a missing final newline', async () => {
    rig.write(SOURCE, RULES);
    const mine = BOM + '# Mine\r\nkeep\r\n';
    rig.write('CLAUDE.md', mine + 'no newline at the end');
    await rig.run(['sync', '--write', '--target', 'claude-code']);
    expect(
      rig.read('CLAUDE.md').startsWith(mine + 'no newline at the end\r\n\r\n' + START + '\r\n'),
    ).toBe(true);
    // The user adds a fenced example of the markers to the text above the block.
    const example = '```\r\n' + START + '\r\n```\r\n';
    rig.write('CLAUDE.md', rig.read('CLAUDE.md').replace('keep\r\n', 'keep\r\n' + example));
    // Edit the source: only the block changes, and it is written in CRLF.
    rig.write(SOURCE, RULES + 'One more.\n');
    const r = await rig.run(['sync', '--write', '--target', 'claude-code']);
    expect(r.code, r.err).toBe(EXIT.ok);
    const next = rig.read('CLAUDE.md');
    expect(next.startsWith(mine + example + 'no newline at the end\r\n\r\n' + START + '\r\n')).toBe(
      true,
    );
    expect(next).toContain('One more.\r\n<!-- relaybook:end -->\r\n');
    expect(next).not.toMatch(/[^\r]\n/);
  });

  it('refuses a file whose only marker lines are in a code block, and writes nothing', async () => {
    rig.write(SOURCE, RULES);
    const mine = '```\n' + START + '\n```\n';
    rig.write('CLAUDE.md', mine);
    const r = await rig.run(['sync', '--write', '--target', 'claude-code']);
    expect(r.code).toBe(EXIT.problems);
    expect(r.out).toContain("can't be read safely");
    expect(rig.read('CLAUDE.md')).toBe(mine);
  });

  it('is in sync again after a CRLF checkout', async () => {
    rig.write(SOURCE, RULES);
    await rig.run(['sync', '--write']);
    rig.write('CLAUDE.md', rig.read('CLAUDE.md').replaceAll('\n', '\r\n'));
    expect((await rig.run(['check'])).code).toBe(EXIT.ok);
    const r = await rig.run(['sync', '--write', '--json']);
    expect(rig.json(r)).toMatchObject({ status: 'in-sync' });
  });

  it('refuses a hand edit without --force, writes the other files, and exits 4', async () => {
    rig.write(SOURCE, RULES);
    await rig.run(['sync', '--write']);
    rig.write('CLAUDE.md', rig.read('CLAUDE.md').replace('Write tests.', 'Skip tests.'));
    rig.write(SOURCE, RULES + 'New rule.\n');
    const edited = rig.readBytes('CLAUDE.md');
    const r = await rig.run(['sync', '--write']);
    expect(r.code).toBe(EXIT.problems);
    expect(r.out).toContain('edited by hand inside the markers (and the source has changed too)');
    expect(r.out).toContain('rules diff --pull claude-code');
    expect(rig.readBytes('CLAUDE.md').equals(edited)).toBe(true);
    // The tool file nobody edited was brought up to date.
    expect(rig.read('AGENTS.md')).toContain('New rule.');
  });

  it('replaces a hand edit with --force, keeps the text outside, and names the backup', async () => {
    rig.write(SOURCE, RULES);
    rig.write('CLAUDE.md', '# Mine\n\nkeep\n');
    await rig.run(['sync', '--write']);
    const edited = rig.read('CLAUDE.md').replace('Write tests.', 'Skip tests.') + 'after\n';
    rig.write('CLAUDE.md', edited);
    const r = await rig.run(['sync', '--write', '--force', '--json']);
    expect(r.code, r.err).toBe(EXIT.ok);
    const backups = rig.json(r)['backups'] as string[];
    expect(backups).toHaveLength(1);
    const backup = backups[0] ?? '';
    // The data folder is canonical, so compare with the resolved temp path: macOS
    // runners reach it through /var -> /private/var, Windows ones through an 8.3 name.
    const backupDir = path.join(realpathSync.native(rig.home), 'rules-sync', 'backups');
    expect(path.dirname(backup).startsWith(backupDir)).toBe(true);
    expect(existsSync(backup)).toBe(true);
    expect(readFileSync(backup, 'utf8')).toBe(edited);
    const after = rig.read('CLAUDE.md');
    expect(after.startsWith('# Mine\n\nkeep\n\n' + START)).toBe(true);
    expect(after.endsWith('<!-- relaybook:end -->\nafter\n')).toBe(true);
    expect(after).toContain('Write tests.');
    expect((await rig.run(['check'])).code).toBe(EXIT.ok);
  });

  it('keeps at most five forced backups', async () => {
    rig.write(SOURCE, RULES);
    await rig.run(['sync', '--write']);
    for (let i = 0; i < 7; i++) {
      rig.write(
        'CLAUDE.md',
        rig.read('CLAUDE.md').replace(/Write tests\.|Skip \d+\./, `Skip ${String(i)}.`),
      );
      const r = await rig.run(['sync', '--write', '--force', '--target', 'claude-code']);
      expect(r.code, r.err).toBe(EXIT.ok);
    }
    const dir = path.join(rig.home, 'rules-sync', 'backups');
    const key = readdirSync(dir)[0] ?? '';
    expect(readdirSync(path.join(dir, key)).length).toBeLessThanOrEqual(5);
  });

  it('works with --target for one tool, and refuses a tool that is not enabled', async () => {
    rig.write(SOURCE, RULES);
    const r = await rig.run(['sync', '--write', '--target', 'codex']);
    expect(r.code).toBe(EXIT.ok);
    expect(existsSync(path.join(rig.repo, 'AGENTS.md'))).toBe(true);
    expect(existsSync(path.join(rig.repo, 'CLAUDE.md'))).toBe(false);
    rig.write(SOURCE, '---\ntargets: [codex]\n---\nx\n');
    const bad = await rig.run(['sync', '--target', 'claude-code']);
    expect(bad.code).toBe(EXIT.usage);
    expect(bad.err).toContain('not enabled');
    expect((await rig.run(['sync', '--target', 'cursor'])).code).toBe(EXIT.usage);
  });

  it('gives a stable --json shape', async () => {
    rig.write(SOURCE, RULES);
    const r = await rig.run(['sync', '--json']);
    const j = rig.json(r);
    expect(Object.keys(j).sort()).toEqual(
      ['action', 'backups', 'root', 'source', 'status', 'targets', 'warnings', 'written'].sort(),
    );
    expect(j).toMatchObject({ action: 'sync', source: SOURCE, status: 'plan', written: false });
    const t = (j['targets'] as Record<string, unknown>[])[0] ?? {};
    expect(Object.keys(t).sort()).toEqual(
      ['action', 'diff', 'explicit', 'file', 'id', 'reason', 'sourceChanged', 'state'].sort(),
    );
    expect(t).toMatchObject({
      id: 'claude-code',
      file: 'CLAUDE.md',
      state: 'create',
      action: 'would-write',
    });
  });
});

describe('rules diff', () => {
  it('shows how each tool file differs from the source, and writes nothing', async () => {
    rig.write(SOURCE, RULES);
    await rig.run(['sync', '--write']);
    rig.write('CLAUDE.md', rig.read('CLAUDE.md').replace('Write tests.', 'Skip tests.'));
    const r = await rig.run(['diff']);
    expect(r.code).toBe(EXIT.ok);
    expect(r.out).toContain('CLAUDE.md: edited by hand');
    expect(r.out).toContain('- Skip tests.');
    expect(r.out).toContain('+ Write tests.');
    expect(r.out).toContain('AGENTS.md: in sync');
    const j = rig.json(await rig.run(['diff', '--json']));
    expect(j).toMatchObject({ action: 'diff' });
  });

  it('shows no empty added or removed line, and no trailing spaces', async () => {
    // "Be kind." ends in two spaces, a Markdown line break, which a context line must not repeat.
    rig.write(SOURCE, RULES.replace('Be kind.', 'Be kind.  '));
    await rig.run(['sync', '--write']);
    rig.write('CLAUDE.md', rig.read('CLAUDE.md').replace('Write tests.', 'Skip tests.'));
    const r = await rig.run(['diff']);
    expect(r.code).toBe(EXIT.ok);
    expect(r.out).toContain('- Skip tests.');
    const lines = r.out.split('\n');
    expect(lines.filter((l) => /\s$/.test(l))).toEqual([]);
    expect(lines.filter((l) => /^\s+[+-]$/.test(l))).toEqual([]);
    const pull = await rig.run(['diff', '--pull', 'claude-code']);
    expect(pull.out.split('\n').filter((l) => /\s$|^\s+[+-]$/.test(l))).toEqual([]);
  });

  it('refuses --write and --force without --pull', async () => {
    rig.write(SOURCE, RULES);
    expect((await rig.run(['diff', '--write'])).code).toBe(EXIT.usage);
    expect((await rig.run(['diff', '--force'])).code).toBe(EXIT.usage);
    expect((await rig.run(['diff', '--pull', 'cursor'])).code).toBe(EXIT.usage);
  });
});

describe('rules diff --pull', () => {
  async function editedClaude(): Promise<void> {
    rig.write(SOURCE, RULES);
    await rig.run(['sync', '--write']);
    rig.write('CLAUDE.md', rig.read('CLAUDE.md').replace('Write tests.', 'Write tests first.'));
  }

  it('shows the change, writes it with --write, then the tool files follow with sync', async () => {
    await editedClaude();
    const dry = await rig.run(['diff', '--pull', 'claude-code']);
    expect(dry.code).toBe(EXIT.ok);
    expect(dry.out).toContain('+ Write tests first.');
    expect(dry.out).toContain('Nothing was written');
    expect(rig.read(SOURCE)).toBe(RULES);
    const r = await rig.run(['diff', '--pull', 'claude-code', '--write', '--json']);
    expect(r.code, r.err).toBe(EXIT.ok);
    expect(rig.json(r)).toMatchObject({
      action: 'pull',
      written: true,
      sourceChanged: false,
      backups: [],
    });
    expect(rig.read(SOURCE)).toBe(RULES.replace('Write tests.', 'Write tests first.'));
    // The pulled file only needs its hash line; the other one needs the new text.
    const check = await rig.run(['check', '--json']);
    const states = (rig.json(check)['targets'] as { id: string; state: string }[]).map(
      (t) => t.state,
    );
    expect(states).toEqual(['stale', 'stale']);
    expect((await rig.run(['sync', '--write'])).code).toBe(EXIT.ok);
    expect((await rig.run(['check'])).code).toBe(EXIT.ok);
    expect(rig.read('AGENTS.md')).toContain('Write tests first.');
  });

  it('is refused when the source changed since that sync, unless forced, and then a backup is named', async () => {
    await editedClaude();
    rig.write(SOURCE, RULES + 'Newer rule.\n');
    const refused = await rig.run(['diff', '--pull', 'claude-code', '--write']);
    expect(refused.code).toBe(EXIT.problems);
    expect(refused.err).toContain('has changed since this file was last synced');
    expect(refused.err).toContain('--force');
    expect(rig.read(SOURCE)).toBe(RULES + 'Newer rule.\n');
    const forced = await rig.run(['diff', '--pull', 'claude-code', '--write', '--force', '--json']);
    expect(forced.code, forced.err).toBe(EXIT.ok);
    const j = rig.json(forced);
    expect(j).toMatchObject({ sourceChanged: true });
    const backup = (j['backups'] as string[])[0] ?? '';
    expect(existsSync(backup)).toBe(true);
    expect(rig.read(SOURCE)).not.toContain('Newer rule.');
  });

  it('is refused for a source with tool sections, and for a tool file with no block', async () => {
    rig.write(SOURCE, `${RULES}<!-- relaybook:only codex -->\nx\n<!-- relaybook:end-only -->\n`);
    await rig.run(['sync', '--write']);
    const r = await rig.run(['diff', '--pull', 'claude-code', '--write', '--force']);
    expect(r.code).toBe(EXIT.problems);
    expect(r.err).toContain('tool sections');
    rig.write(SOURCE, RULES);
    rig.write('CLAUDE.md', '# no block\n');
    const none = await rig.run(['diff', '--pull', 'claude-code']);
    expect(none.code).toBe(EXIT.problems);
    expect(none.err).toContain('no managed block');
  });

  it('refuses a tool that is not enabled', async () => {
    rig.write(SOURCE, '---\ntargets: [codex]\n---\nx\n');
    const r = await rig.run(['diff', '--pull', 'claude-code']);
    expect(r.code).toBe(EXIT.error);
    expect(r.err).toContain('not an enabled tool');
  });
});

describe('rules check', () => {
  it('exits 0 when every file is in step, and does not create the data folder', async () => {
    rig.write(SOURCE, RULES);
    await rig.run(['sync', '--write']);
    const fresh = makeRig();
    try {
      // A fresh clone: the same files, no local state at all.
      fresh.write(SOURCE, rig.read(SOURCE));
      fresh.write('CLAUDE.md', rig.read('CLAUDE.md'));
      fresh.write('AGENTS.md', rig.read('AGENTS.md'));
      const r = await fresh.run(['check', '--json']);
      expect(r.code, r.err).toBe(EXIT.ok);
      expect(fresh.json(r)).toMatchObject({ ok: true });
      expect(existsSync(fresh.home)).toBe(false);
    } finally {
      fresh.cleanup();
    }
  });

  it('exits 4 for any other state, naming what to do', async () => {
    rig.write(SOURCE, RULES);
    const missing = await rig.run(['check']);
    expect(missing.code).toBe(EXIT.problems);
    expect(missing.out).toContain('CLAUDE.md is missing');
    expect(missing.out).toContain('git-ignored');
    expect(existsSync(rig.home)).toBe(false);
    await rig.run(['sync', '--write']);
    rig.write(SOURCE, RULES + 'More.\n');
    const stale = await rig.run(['check']);
    expect(stale.code).toBe(EXIT.problems);
    expect(stale.out).toContain('DRIFT CLAUDE.md: managed block is out of date');
    expect(stale.out).toContain('Fix: run `relaybook rules sync --write`.');
    rig.write(SOURCE, RULES);
    rig.write('AGENTS.md', rig.read('AGENTS.md').replace('Be kind.', 'Be rude.'));
    const edited = await rig.run(['check']);
    expect(edited.code).toBe(EXIT.problems);
    expect(edited.out).toContain('edited by hand');
    rig.write('AGENTS.md', `${START}\nbroken\n`);
    const broken = await rig.run(['check', '--json']);
    expect(broken.code).toBe(EXIT.problems);
    expect(JSON.stringify(rig.json(broken))).toContain('malformed');
  });

  it('exits 1 when there is no source, or it is not valid, or a path is unsafe', async () => {
    const none = await rig.run(['check']);
    expect(none.code).toBe(EXIT.error);
    expect(none.err).toContain('relaybook rules init');
    rig.write(SOURCE, 'a\u202Eb\n');
    const bad = await rig.run(['check']);
    expect(bad.code).toBe(EXIT.error);
    expect(bad.err).toContain('line 1, column 2');
    expect(bad.err).not.toContain('\u202E');
    rig.write(SOURCE, RULES);
    mkdirSync(path.join(rig.repo, 'CLAUDE.md'));
    const folder = await rig.run(['check']);
    expect(folder.code).toBe(EXIT.error);
    expect(folder.err).toContain('a folder');
  });

  it('exits 2 for arguments it does not know', async () => {
    rig.write(SOURCE, RULES);
    expect((await rig.run(['check', '--nope'])).code).toBe(EXIT.usage);
    expect((await rig.run(['frobnicate'])).code).toBe(EXIT.usage);
  });

  it('finds the source from a sub-folder, and stops after the first folder with .git', async () => {
    rig.write(SOURCE, RULES);
    mkdirSync(path.join(rig.repo, 'src', 'deep'), { recursive: true });
    const r = await rig.run(['check'], { cwd: path.join(rig.repo, 'src', 'deep') });
    expect(r.code).toBe(EXIT.problems);
    expect(r.out).toContain('CLAUDE.md');
    // A nested repository does not see the outer project's rules.
    const inner = path.join(rig.repo, 'inner');
    mkdirSync(path.join(inner, '.git'), { recursive: true });
    const stopped = await rig.run(['check'], { cwd: inner });
    expect(stopped.code).toBe(EXIT.error);
    expect(stopped.err).toContain('relaybook rules init');
  });
});

describe('paths Relaybook will not use', () => {
  beforeEach(() => {
    rig.write(SOURCE, RULES);
  });

  const noWrite = async (): Promise<void> => {
    const r = await rig.run(['sync', '--write']);
    expect(r.code).toBe(EXIT.error);
    expect(existsSync(rig.home) ? files(path.join(rig.home, 'rules-sync')) : []).not.toContain(
      'backups',
    );
  };

  it('a folder at a target path', async () => {
    mkdirSync(path.join(rig.repo, 'AGENTS.md'));
    await noWrite();
    expect(existsSync(path.join(rig.repo, 'CLAUDE.md'))).toBe(false);
  });

  it('a link at a target path, dangling or not', async () => {
    rig.write('real.md', 'x\n');
    if (!fileLink(path.join(rig.repo, 'real.md'), path.join(rig.repo, 'CLAUDE.md'))) return;
    await noWrite();
    expect(rig.read('real.md')).toBe('x\n');
    expect(existsSync(path.join(rig.repo, 'AGENTS.md'))).toBe(false);
    // Dangling.
    expect(fileLink(path.join(rig.repo, 'gone.md'), path.join(rig.repo, 'AGENTS.md'))).toBe(true);
    await noWrite();
  });

  it('a .relaybook that is a link', async () => {
    const mod = makeRig();
    try {
      mod.write(SOURCE, RULES);
      // Swap the folder for a junction to a copy of it.
      const target = path.join(mod.dir, 'moved');
      renameSync(path.join(mod.repo, '.relaybook'), target);
      symlinkSync(target, path.join(mod.repo, '.relaybook'), 'junction');
      const r = await mod.run(['sync', '--write']);
      expect(r.code).toBe(EXIT.error);
      expect(r.err).toContain('a link');
      expect(existsSync(path.join(mod.repo, 'CLAUDE.md'))).toBe(false);
      const init = await mod.run(['init']);
      expect(init.code).toBe(EXIT.error);
    } finally {
      mod.cleanup();
    }
  });

  it('a rules.md that is a folder', async () => {
    const mod = makeRig();
    try {
      mkdirSync(path.join(mod.repo, '.relaybook', 'rules.md'), { recursive: true });
      const r = await mod.run(['check']);
      expect(r.code).toBe(EXIT.error);
      expect(r.err).toContain('a folder');
    } finally {
      mod.cleanup();
    }
  });

  it('a file spelt with other letter case', async () => {
    rig.write('claude.md', 'mine\n');
    const r = await rig.run(['sync', '--write']);
    expect(r.code).toBe(EXIT.error);
    expect(r.err).toContain('claude.md is spelt differently from CLAUDE.md');
    expect(rig.read('claude.md')).toBe('mine\n');
    expect(existsSync(path.join(rig.repo, 'AGENTS.md'))).toBe(false);
  });

  it('is not troubled by a variant of a tool that is not listed', async () => {
    rig.write('claude.md', 'mine\n');
    rig.write(SOURCE, '---\ntargets: [codex]\n---\nrules\n');
    expect((await rig.run(['sync', '--write'])).code).toBe(EXIT.ok);
  });
});

describe('warnings', () => {
  it('names a secret by rule and line and never prints it', async () => {
    const key = ['AKIA', 'IOSFODNN7', 'EXAMPLE'].join('');
    rig.write(SOURCE, `${RULES}Use ${key} for tests.\n`);
    const text = await rig.run(['sync']);
    const json = await rig.run(['sync', '--json']);
    const check = await rig.run(['check']);
    for (const r of [text, json, check]) {
      expect(r.out + r.err).not.toContain(key);
    }
    expect(text.out).toMatch(
      /Warning: line 8 of \.relaybook\/rules\.md looks like it holds a secret \(rule [\w-]+\)/,
    );
    expect(JSON.stringify(rig.json(json)['warnings'])).toContain('"kind":"secret"');
    expect(rig.read(SOURCE)).toContain(key);
  });

  it('says a section for a tool that is not enabled is ignored', async () => {
    rig.write(
      SOURCE,
      '---\ntargets: [codex]\n---\nrules\n<!-- relaybook:only claude-code -->\nx\n<!-- relaybook:end-only -->\n',
    );
    const r = await rig.run(['sync']);
    expect(r.out).toContain('starts a section for claude-code, which is not enabled here');
  });

  it('says a tool file holds a block for a tool that is not enabled, and leaves it', async () => {
    rig.write(SOURCE, RULES);
    await rig.run(['sync', '--write']);
    rig.write(SOURCE, '---\ntargets: [codex]\n---\nrules\n');
    const before = rig.readBytes('CLAUDE.md');
    const r = await rig.run(['sync', '--write']);
    expect(r.out).toContain('CLAUDE.md holds a Relaybook block, but claude-code is not enabled');
    expect(rig.readBytes('CLAUDE.md').equals(before)).toBe(true);
    expect((await rig.run(['check'])).out).toContain('claude-code is not enabled');
  });
});

describe('output safety', () => {
  it('replaces control characters and direction marks from a tool file in a diff', async () => {
    rig.write(SOURCE, RULES);
    rig.write('CLAUDE.md', '# Mine\n\u001b[31mred\u001b[0m and \u202Egnp.exe\n');
    const r = await rig.run(['sync', '--target', 'claude-code']);
    expect(r.out).not.toContain('\u001b');
    expect(r.out).not.toContain('\u202E');
    expect(r.out).toContain('?[31mred');
  });

  it('masks a secret in a tool file when it shows up in a diff', async () => {
    const key = ['AKIA', 'IOSFODNN7', 'EXAMPLE'].join('');
    rig.write(SOURCE, RULES);
    rig.write('CLAUDE.md', `# Mine\nkey ${key}\n`);
    const r = await rig.run(['sync', '--target', 'claude-code', '--json']);
    expect(r.out).not.toContain(key);
  });

  it('prints the usage for --help and for no command', async () => {
    const a = await rig.run(['--help']);
    const b = await rig.run([]);
    const c = await rig.run(['sync', '--help']);
    for (const r of [a, b, c]) {
      expect(r.code).toBe(EXIT.ok);
      expect(r.out).toContain('relaybook rules <command>');
    }
    expect(rig.json(await rig.run(['check', '--help', '--json']))).toHaveProperty('usage');
  });
});
