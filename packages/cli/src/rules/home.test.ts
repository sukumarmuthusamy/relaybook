// Walking up from a folder with no git ancestor must not mistake Relaybook's own data
// folder for a project's `.relaybook` folder.

import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EXIT } from '../io.ts';
import { main } from '../main.ts';
import { NOW, makeRig, RULES } from './test-support/rig.ts';
import type { Rig } from './test-support/rig.ts';

let rig: Rig;
let user: string;
let downloads: string;
let dataFolder: string;
beforeEach(() => {
  rig = makeRig('rb-rules-home-');
  // A person's home folder with no git in it or above it, and a data folder named as the
  // default one is: `.relaybook` in the home folder.
  user = path.join(rig.dir, 'user');
  downloads = path.join(user, 'Downloads');
  dataFolder = path.join(user, '.relaybook');
  mkdirSync(downloads, { recursive: true });
});
afterEach(() => {
  rig.cleanup();
});

async function run(
  args: string[],
  cwd = downloads,
  home: string | undefined = dataFolder,
): Promise<{ code: number; out: string; err: string }> {
  const sink = { out: '', err: '' };
  const code = await main(args, {
    out: (t) => (sink.out += t),
    err: (t) => (sink.err += t),
    env: { ...rig.env, RELAYBOOK_HOME: home },
    cwd,
    tty: false,
    now: () => NOW,
  });
  return { code, ...sink };
}

describe('the data folder is not a project folder', () => {
  it('is skipped when it is a link, so doctor and check find no rules', async () => {
    const elsewhere = path.join(rig.dir, 'elsewhere');
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, dataFolder, 'junction');
    const check = await run(['rules', 'check']);
    expect(check.code).toBe(EXIT.error);
    expect(check.err).toContain('There is no .relaybook/rules.md here');
    const doctor = await run(['doctor', '--json']);
    const checks = (JSON.parse(doctor.out) as { checks: { name: string; level: string }[] }).checks;
    expect(checks.find((c) => c.name === 'rules')).toMatchObject({ level: 'ok' });
  });

  it('is skipped when it is the default ~/.relaybook and RELAYBOOK_HOME is not set', async () => {
    const elsewhere = path.join(rig.dir, 'elsewhere');
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, dataFolder, 'junction');
    const check = await run(['rules', 'check'], downloads, undefined);
    expect(check.err).toContain('There is no .relaybook/rules.md here');
  });

  it('is skipped when a rules.md sits in it', async () => {
    mkdirSync(dataFolder);
    writeFileSync(path.join(dataFolder, 'rules.md'), RULES);
    const check = await run(['rules', 'check']);
    expect(check.code).toBe(EXIT.error);
    expect(check.err).toContain('There is no .relaybook/rules.md here');
  });

  it('is not where init puts a source', async () => {
    mkdirSync(dataFolder);
    const r = await run(['rules', 'init'], user);
    expect(r.code).toBe(EXIT.error);
    expect(r.err).toContain('own data folder');
    expect(r.err).toContain('Fix:');
  });

  it('does not stop a project folder under it from being found', async () => {
    const project = path.join(downloads, 'proj');
    mkdirSync(path.join(project, '.relaybook'), { recursive: true });
    writeFileSync(path.join(project, '.relaybook', 'rules.md'), RULES);
    const sink = { out: '', err: '' };
    const code = await main(['rules', 'check', '--json'], {
      out: (t) => (sink.out += t),
      err: (t) => (sink.err += t),
      env: { ...rig.env, RELAYBOOK_HOME: dataFolder },
      cwd: project,
      tty: false,
      now: () => NOW,
    });
    expect(code).toBe(EXIT.problems);
    expect(sink.out).toContain('"action": "check"');
  });
});
