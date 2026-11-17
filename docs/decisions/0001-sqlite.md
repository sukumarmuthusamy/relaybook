# 0001. SQLite driver for the search index

- Status: provisional. Windows evidence only. It becomes final once the same scripts have run on Linux and macOS with Node 24 and 26.
- Date: 2026-11-16

## Context

The search index is a SQLite database with FTS5, rebuilt from the journal when needed. Readers also open other tools' SQLite stores read-only while those tools are running. There are two candidate drivers:

- `node:sqlite`, built into Node. It's experimental on Node 24 (see ADR 0002) and prints an `ExperimentalWarning` to stderr the first time it loads.
- `better-sqlite3`, a native module with prebuilt binaries.

Both were tested with the same code. `spikes/sqlite/probes.ts` holds the feature probes, `spikes/sqlite/bench.ts` the scale benchmark, and `spikes/sqlite-native/` runs both against `better-sqlite3`.

**Machine:** Windows 11 Pro x64, Intel Core i7-6820HQ (4 cores), 16 GB RAM, SATA SSD, Node 24.14.0. The machine wasn't idle during the runs, so treat small differences as noise.

### Features (probes)

All 12 probes pass on both drivers:

- FTS5 with `unicode61 remove_diacritics 2`, and FTS5 `trigram`
- `bm25()` with column weights
- external-content FTS5 kept in sync by triggers, including `rebuild` and `integrity-check`
- `snippet()` and `highlight()`
- transactions, savepoints and rollback
- `user_version` migrations
- JSON functions
- WAL on a file database
- a writer process and a reader process at the same time with `busy_timeout`
- a read-only open of a WAL database that another live process holds, plus reading a copy of the db, `-wal` and `-shm` files
- on Windows, renaming or deleting an open database fails with `EBUSY` or `EPERM`, which the probe asserts

The fast probes take about 0.6 s in `npm test`. The two cross-process probes account for most of it.

|                           | node:sqlite           | better-sqlite3 13.0.3                                                                                                                  |
| ------------------------- | --------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| SQLite version            | 3.51.2                | 3.53.4                                                                                                                                 |
| Compile options both need | FTS5, JSON (built in) | FTS5, JSON (built in)                                                                                                                  |
| Install                   | none                  | Prebuilt Node-API binaries for win32, linux, linuxmusl and darwin (x64 and arm64) ship inside the package. See the install note below. |

**Install note (npm 11.9.0, Windows, no C++ toolchain installed):**

- `npm install` without a lockfile finished in 9 s and used the bundled prebuilt binary.
- `npm ci` from the committed lockfile ran `node-gyp rebuild` for better-sqlite3 and failed, because it couldn't find Visual Studio. That happened even though the package sets `"gypfile": false` and has no install script.
- `npm ci --ignore-scripts` finished in 5 s, used the prebuilt binary, and passed every probe.

The spike scripts and CI use `--ignore-scripts`. An end user's install of a package that depends on better-sqlite3 can't be told to do that.

### Scale (`bench.ts`, two runs each, seeds 1 and 2)

The corpus is synthetic text: 1,000,000 passages of 20 to 59 words from a skewed 20,000-word vocabulary. There are 200 queries per run: a third single terms, a third two-term AND, a third three-letter prefixes. Each query returns the top 20 by `bm25()` with a `snippet()`. "Insert" covers the first 100,000 rows in transactions of 1,000 and includes generating the text in JavaScript.

|                    | node:sqlite run 1 | node:sqlite run 2 | better-sqlite3 run 1 | better-sqlite3 run 2 |
| ------------------ | ----------------- | ----------------- | -------------------- | -------------------- |
| Module import, p50 | 6.7 ms            | 6.3 ms            | 61.4 ms              | 49.2 ms              |
| Insert, rows/s     | 8,138             | 8,677             | 6,194                | 7,528                |
| Build 1M passages  | 152 s             | 134 s             | 144 s                | 134 s                |
| Query p50          | 31.8 ms           | 33.8 ms           | 7.8 ms               | 5.6 ms               |
| Query p95          | 114 ms            | 163 ms            | 96 ms                | 83 ms                |
| Query max          | 779 ms            | 809 ms            | 1,007 ms             | 1,057 ms             |
| Database size      | 464 MiB           | 466 MiB           | 464 MiB              | 466 MiB              |

Raw JSON is written to `bench/results/local/`, which is git-ignored. CI uploads the same JSON as artifacts.

### The stderr warning

`node:sqlite` writes the `ExperimentalWarning` to stderr only; stdout stays clean. A listener alone doesn't stop the warning, because Node's default printer is already registered at startup. Turning it off takes `--disable-warning=ExperimentalWarning` (also through `NODE_OPTIONS`) or removing the default `warning` listeners before the first import. We don't suppress it unless a real MCP client or hook host is shown to mishandle stderr.

## Decision

Provisionally, **`node:sqlite`**, behind the small driver interface in `spikes/sqlite/driver.ts`. That interface becomes the store's internal seam in Phase 1.

- **Features:** it passes every probe, which is the bar the decision rule sets.
- **No native module:** nothing to compile and no install script. The install note above shows the native path failing on a machine without a C++ toolchain, depending on how npm is invoked.
- **Startup:** importing it costs about 7 ms against about 50 to 60 ms for `better-sqlite3`. That matters for hooks, which start a fresh process every time.

## Consequences

- **Query latency at 1M passages is 4 to 6 times worse at p50** than `better-sqlite3` in this test, and somewhat worse at p95. We don't know the cause yet. It could be the older bundled SQLite (3.51.2 against 3.53.4) or the binding. The Node 26 cells in CI carry a newer bundled SQLite and should separate the two.
- **Experimental API:** `node:sqlite` is experimental on Node 24, so its API could change in a minor release. The driver interface keeps the rest of the code away from it.
- **Users see one stderr line** the first time a process loads it, unless the warning is turned off.
- **`better-sqlite3` stays usable** through the same interface. Switching back is a driver change, not a store rewrite.

## Revisit when

- The 0b CI matrix shows a probe failing on any OS and Node cell.
- The Phase 1 search budget, measured on a realistic generated store, isn't met by `node:sqlite` but is met by `better-sqlite3`.
- An MCP client or hook host breaks on the stderr warning.
- `node:sqlite` changes its API or is removed.
