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

The corpus is synthetic text: 1,000,000 passages of 20 to 59 words from a skewed 20,000-word vocabulary. There are 200 queries per run: a third single terms, a third two-term AND, a third three-letter prefixes. Each query returns the top 20 by `bm25()` with a `snippet()`. "Insert" covers the first 100,000 rows in transactions of 1,000 and includes generating the text in JavaScript. "Build" covers every passage plus the finishing steps: FTS5 `optimize` and `wal_checkpoint(TRUNCATE)`. "Finalize" is those two steps on their own.

|                    | node:sqlite seed 1 | node:sqlite seed 2 | better-sqlite3 seed 1 | better-sqlite3 seed 2 |
| ------------------ | ------------------ | ------------------ | --------------------- | --------------------- |
| Module import, p50 | 7.4 ms             | 5.2 ms             | 38.7 ms               | 37.8 ms               |
| Insert, rows/s     | 9,369              | 11,326             | 9,590                 | 10,580                |
| Build 1M passages  | 127 s              | 102 s              | 99 s                  | 105 s                 |
| of which finalize  | 7.0 s              | 6.2 s              | 6.2 s                 | 6.7 s                 |
| Query p50          | 23.8 ms            | 22.3 ms            | 4.7 ms                | 5.0 ms                |
| Query p95          | 103 ms             | 105 ms             | 59 ms                 | 76 ms                 |
| Query max          | 614 ms             | 640 ms             | 576 ms                | 570 ms                |
| Database size      | 464 MiB            | 466 MiB            | 464 MiB               | 466 MiB               |

Module import is the p50 of 20 runs after one warm-up.

These runs replace an earlier pair whose build time stopped before the finishing steps. The earlier runs also had a busier machine, so every figure there was somewhat slower, but they showed the same gap between the drivers.

Raw JSON is written to `bench/results/local/`, which is git-ignored. CI uploads the same JSON as artifacts.

### The stderr warning

`node:sqlite` writes the `ExperimentalWarning` to stderr only; stdout stays clean. A listener alone doesn't stop the warning, because Node's default printer is already registered at startup. Turning it off takes `--disable-warning=ExperimentalWarning` (also through `NODE_OPTIONS`) or removing the default `warning` listeners before the first import. We don't suppress it unless a real MCP client or hook host is shown to mishandle stderr.

## Decision

Provisionally, **`node:sqlite`**, behind the small driver interface in `spikes/sqlite/driver.ts`. That interface becomes the store's internal seam in Phase 1.

- **Features:** it passes every probe, which is the bar the decision rule sets.
- **No native module:** nothing to compile and no install script. The install note above shows the native path failing on a machine without a C++ toolchain, depending on how npm is invoked.
- **Startup:** importing it costs about 5 to 7 ms against about 38 ms for `better-sqlite3`. That matters for hooks, which start a fresh process every time.

## Consequences

- **Query latency at 1M passages is about 5 times worse at p50** than `better-sqlite3` in this test (22 to 24 ms against 5 ms), and worse at p95 (103 to 105 ms against 59 to 76 ms). That p95 is well over a 60 ms search target, and `better-sqlite3` only meets it on one of the two runs. We don't know the cause yet. Candidates:
  - the older bundled SQLite (3.51.2 against 3.53.4)
  - page cache and memory-map settings (`cache_size`, `mmap_size`), left at their defaults here
  - the binding

  The Node 26 cells in CI carry a newer bundled SQLite, and a run with tuned pragmas should separate these. Phase 1 has to measure its own search budget on a realistic store before this decision is final.

- **Experimental API:** `node:sqlite` is experimental on Node 24, so its API could change in a minor release. The driver interface keeps the rest of the code away from it.
- **Users see one stderr line** the first time a process loads it, unless the warning is turned off.
- **`better-sqlite3` stays usable** through the same interface. Switching back is a driver change, not a store rewrite.

## Revisit when

- The 0b CI matrix shows a probe failing on any OS and Node cell.
- The Phase 1 search budget, measured on a realistic generated store, isn't met by `node:sqlite` but is met by `better-sqlite3`.
- An MCP client or hook host breaks on the stderr warning.
- `node:sqlite` changes its API or is removed.
