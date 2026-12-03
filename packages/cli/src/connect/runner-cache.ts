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

/**
 * The runner whose temporary folder holds one of `paths`, or null when none does. On Windows
 * and macOS, whose file systems ignore letter case by default, the folder names match in any
 * case, so a short (8.3) name such as `BUNX-1~1` counts too.
 */
export function runnerCache(
  paths: readonly string[],
  platform: NodeJS.Platform = process.platform,
): { runner: string; path: string } | null {
  const caseless = platform === 'win32' || platform === 'darwin';
  for (const p of paths)
    for (const { runner, pattern } of RUNNER_CACHES) {
      const re =
        caseless && !pattern.flags.includes('i') ? new RegExp(pattern.source, 'i') : pattern;
      if (re.test(p)) return { runner, path: p };
    }
  return null;
}
