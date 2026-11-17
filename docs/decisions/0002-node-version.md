# 0002. Node.js 24 as the minimum version

- Status: accepted
- Date: 2026-11-16

## Context

Relaybook runs as a CLI, an MCP server and short-lived hook processes on developer machines. Most of those machines already have Node.js because the coding tools need it, but the version varies.

Release lines as of 2026-11-16, from the Node.js release schedule (`nodejs/Release`, `schedule.json`) and `nodejs.org/dist/index.json`:

| Line | Status on 2026-11-16             | End of life | Latest release |
| ---- | -------------------------------- | ----------- | -------------- |
| 22   | Maintenance LTS                  | 2027-04-30  | 22.23.5        |
| 24   | Maintenance LTS since 2026-10-20 | 2028-04-30  | 24.22.3        |
| 26   | Active LTS since 2026-10-28      | 2029-04-30  | 26.13.1        |

We use these runtime features, all checked on Node 24.14.0 on Windows:

- `node:sqlite` (`DatabaseSync`), including FTS5, WAL and read-only opens. It's a release candidate from 24.15.0. Earlier 24.x releases mark it experimental and print an `ExperimentalWarning` to stderr. See ADR 0001.
- Running `.ts` files directly with type stripping, for spikes and repository scripts that need no build step.
- `import.meta.main`, so a module can be both imported by tests and run as a script.
- `zlib.zstdDecompressSync`, which Codex's compressed session files need.

Node 22 lacks some of these, and supporting it would mean a native SQLite module on every install.

## Decision

The minimum supported version is Node.js 24. `engines` says `>=24` in every package. CI tests Node 24 and 26 on Linux, Windows and macOS.

## Consequences

- No polyfills or fallbacks for Node 22 and older.
- 24 is already in maintenance, so new runtime features land in 26 first. We don't use anything that's 26-only while 24 is the minimum.
- `node:sqlite` is a release candidate on 24.15.0 and later, and experimental before that. Its API could still change within the 24 line, so the driver sits behind a small interface.
- The exact minimum 24.x minor isn't verified yet. Local work used 24.14.0, and CI uses the latest 24.x. Before the first release we pin `engines` to the oldest 24.x minor that CI has actually run, or test against one.

## Revisit when

- Node 24 nears end of life (2028-04-30). Then the minimum moves to 26.
- A feature we need exists only on 26.
- `node:sqlite` behaves differently on 24 and 26 in a way the driver interface can't absorb.
