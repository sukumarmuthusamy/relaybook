import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { MIN_NODE, VERSION } from './index.ts';

describe('core', () => {
  const pkg: unknown = JSON.parse(
    readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
  );

  it('exports the package version', () => {
    expect(pkg).toMatchObject({ version: VERSION });
  });

  it('states the same minimum Node as engines', () => {
    expect(pkg).toMatchObject({ engines: { node: `>=${MIN_NODE}` } });
  });
});
