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
      'bench/**/*.test.ts',
    ],
    // Dot-directories hold local tool state and scratch clones, never tests.
    exclude: ['**/node_modules/**', '**/dist/**', '**/.*/**'],
    testTimeout: 20_000,
    coverage: {
      provider: 'v8',
      include: ['packages/*/src/**/*.ts'],
      // The hook entry only runs as a child process, where coverage can't see it; its
      // behaviour is tested through entry.test.ts and everything it calls is covered.
      exclude: ['**/*.test.ts', 'packages/hooks/src/hook.ts'],
      // Line floors per package: 85% for core, adapters, hooks and mcp, 70% for cli, whose
      // entry point and doctor run mostly in child processes that coverage can't see.
      thresholds: {
        lines: 50,
        functions: 50,
        branches: 50,
        statements: 50,
        'packages/core/src/**': { lines: 85, functions: 85, branches: 75, statements: 85 },
        'packages/adapters/src/**': { lines: 85, functions: 85, branches: 75, statements: 85 },
        'packages/mcp/src/**': { lines: 85, functions: 80, branches: 55, statements: 80 },
        'packages/hooks/src/**': { lines: 85, functions: 85, branches: 70, statements: 85 },
        'packages/cli/src/**': { lines: 70, functions: 70, branches: 60, statements: 70 },
      },
    },
  },
});
