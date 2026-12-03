// A package runner (`npx`, `npm exec`, `pnpm dlx`, `yarn dlx`, `bunx`) installs a package
// into a cache folder for one run and may delete it later. `connect` writes its own path into
// a tool's configuration, so a connect from there would leave the project pointing at files
// that can disappear: the MCP server stops starting and every hook fails.

/** Folder shapes each runner uses for a one-off install. */
const RUNNER_CACHES: readonly { runner: string; pattern: RegExp }[] = [
  // npm 7 and later: <npm cache>/_npx/<hash>/node_modules/<package>.
  { runner: 'npx', pattern: /[\\/]_npx[\\/]/ },
  // pnpm: <pnpm cache folder>/dlx/..., the cache folder named pnpm or pnpm-cache.
  { runner: 'pnpm dlx', pattern: /[\\/]pnpm[^\\/]*[\\/]dlx[\\/]/i },
  // yarn 2 and later, and older pnpm: a temporary dlx-<pid> project.
  { runner: 'yarn dlx or pnpm dlx', pattern: /[\\/]dlx-\d+[\\/]/ },
  // bun: <temp>/bunx-<uid>-<package>@<version>.
  { runner: 'bunx', pattern: /[\\/]bunx-[^\\/]+[\\/]/ },
];

/** The runner whose temporary folder holds one of `paths`, or null when none does. */
export function runnerCache(paths: readonly string[]): { runner: string; path: string } | null {
  for (const p of paths)
    for (const { runner, pattern } of RUNNER_CACHES)
      if (pattern.test(p)) return { runner, path: p };
  return null;
}
