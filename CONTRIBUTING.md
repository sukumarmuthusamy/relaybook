# Contributing

Thanks for looking. This page covers how to build Relaybook, what a change needs before it's merged, and a few rules that come from what the tool does with people's session history.

## Set up

You need Node 24.15.0 or later and npm. The repository is a TypeScript monorepo, ESM only, with no native modules.

```bash
git clone https://github.com/sukumarmuthusamy/relaybook.git
cd relaybook
npm ci
npm run build
```

`npm ci` installs the development tools and the three runtime dependencies, which are listed with reasons in [docs/DEPENDENCIES.md](docs/DEPENDENCIES.md).

## Before you open a pull request

Run these. CI runs the same ones.

| Command                               | What it checks                                                                                     |
| ------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `npm run lint`                        | ESLint and a Prettier check                                                                        |
| `npm run typecheck`                   | TypeScript, strict, over the packages, the scripts and the benchmarks                              |
| `npm test`                            | The whole Vitest suite                                                                             |
| `npm run test:coverage`               | The same, with line and branch floors per package                                                  |
| `npm run build`                       | Compiles the packages and bundles the hook                                                         |
| `node scripts/check-tree.ts`          | Nothing is tracked that shouldn't be: secrets, local paths, big files                              |
| `node scripts/pack-release.ts`        | Builds the npm package from the source into `dist/release/` and checks its files                   |
| `node scripts/smoke-package.ts <tgz>` | Installs that package in a temporary folder and runs the installed command. Needs the npm registry |
| `npm run bench`                       | Optional. Takes several minutes. See [docs/benchmarks.md](docs/benchmarks.md)                      |

The version is written in the root and workspace manifests, the lockfile and `packages/core/src/index.ts`. `node scripts/release-version.ts set <x.y.z>` changes all of them at once, and a test fails if they disagree.

`npm run format` fixes formatting. Tests run against the TypeScript source, so you don't need a build first, except for tests that start the built command or hook.

## What a change needs

- **A test.** A bug fix comes with a test that fails without the fix. A new behaviour comes with a test for it.
- **Strict types.** `strict`, `noUncheckedIndexedAccess` and `exactOptionalPropertyTypes` are on, and `any` is an error. Use `unknown` and narrow it. Check data from outside (tool files, config, input on stdin) where it comes in.
- **No new runtime dependency** unless it's discussed first. A dependency needs a paragraph in `docs/DEPENDENCIES.md`: why, what dropping it would cost, its licence.
- **Windows, Linux and macOS.** Watch path separators, drive-letter case, CRLF, file locks and long paths. Use the helpers in `packages/core/src/paths.ts` rather than comparing paths as strings.
- **Docs that match.** If you change a command, its flags or its output, change [docs/commands.md](docs/commands.md) in the same pull request. `npm test` includes a check that every subcommand is documented and every relative link resolves.

## Rules that come from what Relaybook does

Relaybook reads people's coding sessions, which contain code, paths and sometimes secrets.

- Mask session text before it's written to Relaybook's storage or leaves it: the journal, the index, logs, briefs, packets, the clipboard. The only unmasked copies are backups of the user's own files, and the docs say so.
- Never store a tool's full output. Keep a one-line summary and the exit code.
- A hook never fails or blocks the tool that ran it. It has a hard timeout and prints nothing on any error.
- A tool's file format is a guess until it's checked against the tool's current documentation and a real file. Note the tool version and the date in that adapter's `VERIFIED.md`. If you can't check it, say so in the pull request.
- Tests and fixtures use synthetic sessions. Don't commit a real transcript.

## Commits and pull requests

Commit titles are `type(scope): what changed`, in lower case, without a full stop, under 72 characters: `fix(adapters/codex): skip a record with no timestamp`. The body says why.

A pull request description says what changed, why, how you tested it, and what a reviewer should look at closely.

## Writing

Docs, error messages, comments and commit messages should read like a developer explaining the thing to another developer. Say the specific thing, show real output rather than invented output, and say what doesn't work. Avoid hype words. Don't add a number to the docs that you didn't measure.

## Reporting a security problem

Not here. See [SECURITY.md](SECURITY.md).
