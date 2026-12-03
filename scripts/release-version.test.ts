import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  rootVersion,
  setVersion,
  sourceVersion,
  VERSION_FILE,
  versionProblems,
  WORKSPACES,
} from './release-version.ts';

const REPO = path.resolve(import.meta.dirname, '..');

describe('the repository', () => {
  it('has one version everywhere', () => {
    expect(versionProblems(REPO)).toEqual([]);
    expect(sourceVersion(REPO)).toBe(rootVersion(REPO));
  });
});

describe('versionProblems and setVersion', () => {
  let dir = '';
  beforeEach(() => {
    // A copy of just the files the version lives in.
    dir = mkdtempSync(path.join(tmpdir(), 'rb-version-'));
    for (const f of ['package.json', 'package-lock.json', VERSION_FILE]) {
      mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
      cpSync(path.join(REPO, f), path.join(dir, f));
    }
    for (const w of WORKSPACES) {
      mkdirSync(path.join(dir, 'packages', w), { recursive: true });
      cpSync(
        path.join(REPO, 'packages', w, 'package.json'),
        path.join(dir, 'packages', w, 'package.json'),
      );
    }
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const edit = (file: string, from: string | RegExp, to: string): void => {
    const p = path.join(dir, file);
    writeFileSync(p, readFileSync(p, 'utf8').replace(from, to));
  };

  it('accepts the copy as it is', () => {
    expect(versionProblems(dir)).toEqual([]);
  });

  it('names VERSION in core when it differs', () => {
    edit(VERSION_FILE, /VERSION = '[^']*'/, "VERSION = '9.9.9'");
    expect(versionProblems(dir)).toEqual([`${VERSION_FILE}: VERSION is 9.9.9`]);
  });

  it('names a workspace version and an internal dependency that differ', () => {
    edit('packages/mcp/package.json', /"version": "[^"]*"/, '"version": "9.9.9"');
    edit(
      'packages/cli/package.json',
      /"@relaybook\/hooks": "[^"]*"/,
      '"@relaybook/hooks": "^0.0.0"',
    );
    expect(versionProblems(dir)).toEqual([
      'packages/mcp/package.json: version is 9.9.9',
      'packages/cli/package.json: @relaybook/hooks is ^0.0.0',
    ]);
  });

  it('names the lockfile when it was left behind', () => {
    const lock = JSON.parse(readFileSync(path.join(dir, 'package-lock.json'), 'utf8')) as {
      packages: Record<string, { version?: string }>;
    };
    const core = lock.packages['packages/core'];
    if (core !== undefined) core.version = '9.9.9';
    writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify(lock, null, 2));
    expect(versionProblems(dir)).toEqual(['package-lock.json packages/core: version is 9.9.9']);
  });

  it('sets every place, so the check passes and --version would print it', () => {
    setVersion('0.1.0', dir);
    expect(versionProblems(dir)).toEqual([]);
    expect(rootVersion(dir)).toBe('0.1.0');
    expect(sourceVersion(dir)).toBe('0.1.0');
    const cli = JSON.parse(readFileSync(path.join(dir, 'packages/cli/package.json'), 'utf8')) as {
      private?: boolean;
      dependencies: Record<string, string>;
    };
    expect(cli.private).toBe(true);
    expect(Object.values(cli.dependencies)).toEqual(['0.1.0', '0.1.0', '0.1.0', '0.1.0']);
  });

  it.each(['1', '1.2', 'v1.2.3', '1.2.3 ', '1.2.3+build'])('refuses %j', (v) => {
    expect(() => {
      setVersion(v, dir);
    }).toThrow();
    expect(versionProblems(dir)).toEqual([]);
  });
});
