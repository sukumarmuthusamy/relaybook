// Writes, failures and what `doctor` says about them. The file operations are wrapped so a
// write can fail, or a file can change, at a chosen step.

import { acquireLock, ensureHome, homeAt, Masker } from '@relaybook/core';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ConnectFs } from '../connect/fs.ts';
import { realFs } from '../connect/fs.ts';
import { EXIT } from '../io.ts';
import { main } from '../main.ts';
import {
  applySync,
  failedFile,
  pendingFile,
  planRules,
  projectKey,
  RulesFailure,
} from './engine.ts';
import type { RulesContext } from './engine.ts';
import { NOW, makeRig, RULES, SOURCE } from './test-support/rig.ts';
import type { Rig } from './test-support/rig.ts';

let rig: Rig;
beforeEach(() => {
  rig = makeRig('rb-rules-engine-');
});
afterEach(() => {
  rig.cleanup();
});

const ctxOf = (fs: ConnectFs = realFs): RulesContext => ({
  home: homeAt(rig.home),
  fs,
  now: () => NOW,
  masker: new Masker(),
});

/** The real operations, with `write` calls failing or changing a file, counted from 1. */
function faulty(o: { failWrites?: number[]; beforeWrite?: (n: number, file: string) => void }): {
  fs: ConnectFs;
  writes: () => number;
} {
  let n = 0;
  return {
    writes: () => n,
    fs: {
      ...realFs,
      write(file, data, expect) {
        n++;
        o.beforeWrite?.(n, file);
        if (o.failWrites?.includes(n) === true) throw new Error('disk full');
        realFs.write(file, data, expect);
      },
    },
  };
}

const rulesSync = (): string => path.join(rig.home, 'rules-sync');
const leftovers = (): string[] =>
  existsSync(rulesSync()) ? readdirSync(rulesSync()).filter((n) => n !== '.lock') : [];
const bytes = (rel: string): Buffer => readFileSync(path.join(rig.repo, rel));

describe('a write that fails', () => {
  beforeEach(() => {
    rig.write(SOURCE, RULES);
    rig.write('CLAUDE.md', '# Mine\n');
    rig.write('AGENTS.md', '# Agents\r\n');
  });

  it('puts the first file back byte for byte when the second fails, and leaves nothing behind', () => {
    const before = [bytes('CLAUDE.md'), bytes('AGENTS.md')];
    const { fs } = faulty({ failWrites: [2] });
    expect(() => applySync(ctxOf(fs), rig.repo, { force: false, only: null })).toThrow(
      RulesFailure,
    );
    expect(bytes('CLAUDE.md').equals(before[0] ?? Buffer.alloc(0))).toBe(true);
    expect(bytes('AGENTS.md').equals(before[1] ?? Buffer.alloc(0))).toBe(true);
    // No record, no backup and no marker: the next run starts clean.
    expect(leftovers()).toEqual([]);
    expect(readdirSync(rig.repo).sort()).toEqual(['.git', '.relaybook', 'AGENTS.md', 'CLAUDE.md']);
    // And it works afterwards.
    const done = applySync(ctxOf(), rig.repo, { force: false, only: null });
    expect(done.write.written).toHaveLength(2);
  });

  it('removes a file it created when a later write fails', () => {
    rig.write('CLAUDE.md', '# Mine\n');
    const mod = makeRig('rb-rules-engine-create-');
    try {
      mod.write(SOURCE, RULES);
      const { fs } = faulty({ failWrites: [2] });
      const ctx: RulesContext = { ...ctxOf(fs), home: homeAt(mod.home) };
      expect(() => applySync(ctx, mod.repo, { force: false, only: null })).toThrow(RulesFailure);
      expect(existsSync(path.join(mod.repo, 'CLAUDE.md'))).toBe(false);
      expect(existsSync(path.join(mod.repo, 'AGENTS.md'))).toBe(false);
    } finally {
      mod.cleanup();
    }
  });

  it('writes a marker, keeps the backups and fails doctor when a file can not be put back', async () => {
    const original = bytes('CLAUDE.md');
    const { fs } = faulty({ failWrites: [2, 3] });
    let failure: unknown;
    try {
      applySync(ctxOf(fs), rig.repo, { force: false, only: null });
    } catch (err) {
      failure = err;
    }
    expect(failure).toBeInstanceOf(RulesFailure);
    const f = failure as RulesFailure;
    expect(f.report).toContainEqual({
      file: path.join(rig.repo, 'CLAUDE.md'),
      outcome: 'restore-failed',
    });
    const un = f.unrestored[0];
    expect(un?.file).toBe(path.join(rig.repo, 'CLAUDE.md'));
    // The backup holds the original, and the marker names it.
    expect(readFileSync(un?.backup ?? '').equals(original)).toBe(true);
    const key = projectKey(rig.repo);
    expect(existsSync(failedFile(homeAt(rig.home), key))).toBe(true);
    expect(existsSync(pendingFile(homeAt(rig.home), key))).toBe(false);
    // doctor fails and says what to copy where.
    const doctor = await runDoctor();
    const check = doctor.checks.find((c) => c.name === 'rules writes');
    expect(check?.level).toBe('fail');
    expect(check?.fix).toContain(`copy ${un?.backup ?? ''} over ${un?.file ?? ''}`);
    expect(doctor.code).toBe(EXIT.problems);
    // A later write is refused until the marker is dealt with, and writes nothing.
    rig.write(SOURCE, `${RULES}More.\n`);
    const again = await rig.run(['sync', '--write']);
    expect(again.code).toBe(EXIT.error);
    expect(again.err).toContain('An earlier rules write did not finish');
  });

  it('stops cleanly when a file changes between the plan and the write', () => {
    const edited = '# Mine\nedited in an editor\n';
    const { fs } = faulty({
      beforeWrite: (n, file) => {
        if (n === 1) writeFileSync(file, edited);
      },
    });
    let message = '';
    try {
      applySync(ctxOf(fs), rig.repo, { force: false, only: null });
    } catch (err) {
      message = err instanceof RulesFailure ? err.message : String(err);
    }
    expect(message).toContain('changed while Relaybook was working on it');
    expect(readFileSync(path.join(rig.repo, 'CLAUDE.md'), 'utf8')).toBe(edited);
    expect(bytes('AGENTS.md').toString('utf8')).toBe('# Agents\r\n');
    expect(leftovers()).toEqual([]);
  });

  it('leaves no backup and no record after a successful write', () => {
    const r = applySync(ctxOf(), rig.repo, { force: false, only: null });
    expect(r.write.kept).toEqual([]);
    expect(leftovers()).toEqual([]);
  });

  it('has backed up every file and written its intent before the first file is touched', () => {
    const seen: { pending: unknown; backups: string[] }[] = [];
    const { fs } = faulty({
      beforeWrite: (n) => {
        if (n !== 1) return;
        const marker = pendingFile(homeAt(rig.home), projectKey(rig.repo));
        const backups = path.join(rulesSync(), 'backups', projectKey(rig.repo));
        seen.push({
          pending: JSON.parse(readFileSync(marker, 'utf8')) as unknown,
          backups: readdirSync(backups).sort(),
        });
      },
    });
    applySync(ctxOf(fs), rig.repo, { force: false, only: null });
    expect(seen).toHaveLength(1);
    const first = seen[0];
    expect(first?.backups).toHaveLength(2);
    expect(first?.backups.some((n) => n.startsWith('CLAUDE.md.'))).toBe(true);
    expect(first?.pending).toMatchObject({
      v: 1,
      files: [{ before: expect.any(String) as string }, {}],
    });
  });

  it('leaves the source alone when a pull can not be written', async () => {
    await rig.run(['sync', '--write']);
    rig.write('CLAUDE.md', rig.read('CLAUDE.md').replace('Be kind.', 'Be kind, always.'));
    const source = rig.read(SOURCE);
    const { fs } = faulty({ failWrites: [1] });
    const r = rig.runWith(['diff', '--pull', 'claude-code', '--write'], fs);
    expect(r.code).toBe(EXIT.error);
    expect(r.err).toContain('put the files back');
    expect(rig.read(SOURCE)).toBe(source);
    expect(leftovers()).toEqual([]);
  });
});

describe('an unfinished write', () => {
  it('a leftover intent record fails doctor and stops the next write', async () => {
    rig.write(SOURCE, RULES);
    rig.write('CLAUDE.md', '# Mine\n');
    mkdirSync(rulesSync(), { recursive: true });
    const marker = pendingFile(homeAt(rig.home), projectKey(rig.repo));
    writeFileSync(
      marker,
      JSON.stringify({
        v: 1,
        files: [{ file: path.join(rig.repo, 'CLAUDE.md'), backup: path.join(rig.dir, 'b.bak') }],
      }),
    );
    // Messages name the record under the canonical data folder, which differs from the
    // raw temp path where it is a symlink (macOS /var) or an 8.3 name (Windows runners).
    const shown = path.join(realpathSync.native(rulesSync()), path.basename(marker));
    const doctor = await runDoctor();
    const check = doctor.checks.find((c) => c.name === 'rules writes');
    expect(check).toMatchObject({ level: 'fail' });
    expect(check?.fix).toContain('CLAUDE.md');
    expect(check?.fix).toContain(`delete ${shown}`);
    const before = bytes('CLAUDE.md');
    const r = await rig.run(['sync', '--write']);
    expect(r.code).toBe(EXIT.error);
    expect(r.err).toContain(shown);
    expect(bytes('CLAUDE.md').equals(before)).toBe(true);
    // Nothing to write means nothing is refused.
    writeFileSync(path.join(rig.repo, 'CLAUDE.md'), '# Mine\n');
  });

  it('ok when there is none', async () => {
    const doctor = await runDoctor();
    expect(doctor.checks.find((c) => c.name === 'rules writes')).toMatchObject({ level: 'ok' });
  });
});

describe('locks', () => {
  it('a held rules lock gives exit 3 and writes nothing', async () => {
    rig.write(SOURCE, RULES);
    mkdirSync(rulesSync(), { recursive: true });
    const lock = acquireLock(path.join(rulesSync(), '.lock'));
    try {
      const r = await rig.run(['sync', '--write']);
      expect(r.code).toBe(EXIT.busy);
      expect(r.err).toContain('Another Relaybook command is writing rules');
      expect(existsSync(path.join(rig.repo, 'CLAUDE.md'))).toBe(false);
    } finally {
      lock.release();
    }
  });

  it('a held data lock does not block rules sync, and rules sync does not take it', async () => {
    rig.write(SOURCE, RULES);
    const home = homeAt(rig.home);
    ensureHome(home);
    const lock = acquireLock(home.lock);
    try {
      const r = await rig.run(['sync', '--write']);
      expect(r.code, r.err).toBe(EXIT.ok);
      expect(existsSync(path.join(rig.repo, 'CLAUDE.md'))).toBe(true);
    } finally {
      lock.release();
    }
  });

  it('check takes no lock and works while one is held', async () => {
    rig.write(SOURCE, RULES);
    await rig.run(['sync', '--write']);
    const lock = acquireLock(path.join(rulesSync(), '.lock'));
    try {
      expect((await rig.run(['check'])).code).toBe(EXIT.ok);
    } finally {
      lock.release();
    }
  });
});

describe('doctor: rules', () => {
  const rulesCheck = async (): Promise<{ level: string; detail: string; fix?: string }> => {
    const d = await runDoctor();
    const c = d.checks.find((x) => x.name === 'rules');
    expect(c).toBeDefined();
    return c ?? { level: '', detail: '' };
  };

  it('is ok where there is no source, and when every file is in step', async () => {
    expect(await rulesCheck()).toMatchObject({ level: 'ok' });
    rig.write(SOURCE, RULES);
    await rig.run(['sync', '--write']);
    expect(await rulesCheck()).toMatchObject({ level: 'ok' });
  });

  it('warns on drift with the command that fixes it', async () => {
    rig.write(SOURCE, RULES);
    await rig.run(['sync', '--write']);
    rig.write(SOURCE, `${RULES}More.\n`);
    const c = await rulesCheck();
    expect(c.level).toBe('warn');
    expect(c.detail).toContain('CLAUDE.md is out of date');
    expect(c.fix).toBe('relaybook rules sync --write');
  });

  it('warns on a hand edit and names both ways out', async () => {
    rig.write(SOURCE, RULES);
    await rig.run(['sync', '--write']);
    rig.write('AGENTS.md', rig.read('AGENTS.md').replace('Be kind.', 'Be rude.'));
    const c = await rulesCheck();
    expect(c.level).toBe('warn');
    expect(c.fix).toContain('rules diff --pull codex');
    expect(c.fix).toContain('--force');
  });

  it('warns about a block in a tool file that is not enabled', async () => {
    rig.write(SOURCE, RULES);
    await rig.run(['sync', '--write']);
    rig.write(SOURCE, '---\ntargets: [codex]\n---\nrules\n');
    await rig.run(['sync', '--write']);
    const c = await rulesCheck();
    expect(c.level).toBe('warn');
    expect(c.detail).toContain('CLAUDE.md holds a block but its tool is not enabled');
  });

  it('fails on a block it can not read, and on a source that is not valid', async () => {
    rig.write(SOURCE, RULES);
    rig.write('CLAUDE.md', '<!-- relaybook:end -->\n');
    expect(await rulesCheck()).toMatchObject({ level: 'fail' });
    rig.write(SOURCE, 'bad' + String.fromCharCode(0) + '\n');
    const c = await rulesCheck();
    expect(c.level).toBe('fail');
    expect(c.detail).toContain('NUL');
  });

  it('only reads: it writes nothing and leaves the data folder alone', async () => {
    rig.write(SOURCE, RULES);
    const before = readdirSync(rig.repo).sort();
    await runDoctor();
    expect(readdirSync(rig.repo).sort()).toEqual(before);
    expect(existsSync(rulesSync())).toBe(false);
  });
});

describe('planning', () => {
  it('reads and writes nothing, and starts no process', () => {
    rig.write(SOURCE, RULES);
    rig.write('CLAUDE.md', '# Mine\n');
    const calls: string[] = [];
    const fs: ConnectFs = {
      ...realFs,
      write: () => {
        calls.push('write');
      },
      copy: () => {
        calls.push('copy');
      },
      remove: () => {
        calls.push('remove');
      },
      mkdirp: () => {
        calls.push('mkdirp');
      },
    };
    const plan = planRules(ctxOf(fs), rig.repo);
    expect(plan.targets.map((t) => [t.id, t.plan.state])).toEqual([
      ['claude-code', 'append'],
      ['codex', 'create'],
    ]);
    expect(calls).toEqual([]);
    expect(existsSync(rig.home)).toBe(false);
  });
});

/** Runs `relaybook doctor --json` in the project and parses it. */
async function runDoctor(): Promise<{
  code: number;
  checks: { name: string; level: string; detail: string; fix?: string }[];
}> {
  const sink = { out: '', err: '' };
  const code = await main(['doctor', '--json'], {
    out: (t) => (sink.out += t),
    err: (t) => (sink.err += t),
    env: rig.env,
    cwd: rig.repo,
    tty: false,
    now: () => NOW,
  });
  const parsed = JSON.parse(sink.out) as {
    checks: { name: string; level: string; detail: string; fix?: string }[];
  };
  return { code, checks: parsed.checks };
}

describe('doctor shows only masked, printable text for the rules checks', () => {
  const token = ['ghp_', '1234567890abcdefghijklmnopqrstuvwxyz'].join('');
  const esc = String.fromCharCode(0x1b);
  const rlo = String.fromCharCode(0x202e);

  /** The raw text doctor prints, in plain and in JSON mode. */
  async function doctorOutput(): Promise<string[]> {
    const outputs: string[] = [];
    for (const args of [['doctor'], ['doctor', '--json']]) {
      const sink = { out: '', err: '' };
      await main(args, {
        out: (t) => (sink.out += t),
        err: (t) => (sink.err += t),
        env: rig.env,
        cwd: rig.repo,
        tty: false,
        now: () => NOW,
      });
      outputs.push(sink.out + sink.err);
    }
    return outputs;
  }

  it('masks a secret that a source error quotes', async () => {
    rig.write(SOURCE, `---\n${token}: [codex]\n---\n# Rules\n`);
    // The rules command already masks it; doctor has to as well.
    const direct = await rig.run(['check']);
    expect(direct.out + direct.err).not.toContain(token);
    for (const out of await doctorOutput()) {
      expect(out).toContain('is not valid');
      expect(out).not.toContain(token);
      expect(out).toContain('[masked:');
    }
  });

  it('masks a secret in a directive id of the source', async () => {
    rig.write(
      SOURCE,
      `# Rules\n<!-- relaybook:only ${token} -->\nx\n<!-- relaybook:end-only -->\n`,
    );
    for (const out of await doctorOutput()) expect(out).not.toContain(token);
  });

  it('removes escapes and direction controls from the paths in a leftover record', async () => {
    mkdirSync(rulesSync(), { recursive: true });
    writeFileSync(
      pendingFile(homeAt(rig.home), projectKey(rig.repo)),
      JSON.stringify({
        v: 1,
        files: [{ file: `a${esc}[31m${rlo}b`, backup: `c${esc}]0;x${rlo}` }],
      }),
    );
    for (const out of await doctorOutput()) {
      expect(out).toContain('copy c');
      expect(out).not.toContain(esc);
      expect(out).not.toContain(rlo);
    }
  });
});
