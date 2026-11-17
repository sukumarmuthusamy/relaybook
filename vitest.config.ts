import { defineConfig } from 'vitest/config';

// Workspace packages export a `source` condition that points at their TypeScript
// source, so tests run against the code without a build step first.
const conditions = ['source'];

export default defineConfig({
  resolve: { conditions },
  ssr: { resolve: { conditions } },
  test: {
    include: [
      'packages/*/src/**/*.test.ts',
      'spikes/sqlite/**/*.test.ts',
      'spikes/startup/**/*.test.ts',
      'scripts/**/*.test.ts',
    ],
    // Dot-directories hold local tool state and scratch clones, never tests.
    exclude: ['**/node_modules/**', '**/dist/**', '**/.*/**'],
    testTimeout: 20_000,
    coverage: {
      provider: 'v8',
      include: ['packages/*/src/**/*.ts'],
      exclude: ['**/*.test.ts'],
      // Floors rise per package as each milestone lands, toward 85% lines for core,
      // adapters and mcp, and 70% for the rest.
      thresholds: {
        lines: 50,
        functions: 50,
        branches: 50,
        statements: 50,
        'packages/core/src/**': { lines: 85, functions: 85, branches: 75, statements: 85 },
      },
    },
  },
});
