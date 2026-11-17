import { defineConfig } from 'vitest/config';

export default defineConfig({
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
      thresholds: { lines: 50, functions: 50, branches: 50, statements: 50 },
    },
  },
});
