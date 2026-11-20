# 0001. SQLite driver for the search index

- Status: accepted. The evidence covers Windows, Linux and macOS on Node 24 and 26.
- Date: 2026-11-16

> Reading this now: the record was written while the code was built in stages, and "Phase 1" below is the stage that added the journal, the index and search. Some things it lists as still to do were done in that stage or left out of 0.1.0. The driver interface is `packages/core/src/store/driver.ts`. It picks `Database` or `DatabaseSync`, whichever the running Node has, so neither name warns. And 0.1.0 opens no other tool's SQLite store: Codex is read from its rollout files. The numbers are as measured at the time; [benchmarks.md](../benchmarks.md) has the current ones.

## Context

The search index is a SQLite database with FTS5, rebuilt from the journal when needed. Readers also open other tools' SQLite stores read-only while those tools are running. There are two candidate drivers:

- `node:sqlite`, built into Node. Its stability is "1.2 - Release candidate" from Node 24.15.0 and 25.7.0. Before that it was experimental and printed an `ExperimentalWarning` to stderr the first time it loaded.
- `better-sqlite3`, a native module with prebuilt binaries.

Both were tested with the same code. `spikes/sqlite/probes.ts` holds the feature probes, `spikes/sqlite/bench.ts` the scale benchmark, and `spikes/sqlite-native/` runs both against `better-sqlite3`. CI runs all of it on `ubuntu-latest`, `windows-latest` and `macos-latest` with Node 24 and 26.

### Features (probes)

All 12 probes pass on both drivers, on every OS and Node version in CI and on the Windows machine below:

- FTS5 with `unicode61 remove_diacritics 2`, and FTS5 `trigram`
- `bm25()` with column weights
- external-content FTS5 kept in sync by triggers, including `rebuild` and `integrity-check`
- `snippet()` and `highlight()`
- transactions, savepoints and rollback
- `user_version` migrations, including a failed migration rolling back
- JSON functions
- WAL on a file database
- a writer process and a reader process at the same time with `busy_timeout`
- a read-only open of a WAL database that another live process holds, plus reading a copy of the db, `-wal` and `-shm` files
- on Windows, renaming or deleting an open database fails with `EBUSY` or `EPERM`, which the probe asserts

The fast probes take 0.1 to 0.7 s in `npm test`, depending on the runner. The two cross-process probes account for most of it.

|                           | node:sqlite                                                                     | better-sqlite3 13.0.3                                                                                                                  |
| ------------------------- | ------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| SQLite version            | 3.51.2 (Node 24.14.0), 3.53.4 (24.22.2), 3.54.1 (24.22.3 on macOS, and 26.13.1) | 3.53.4                                                                                                                                 |
| Compile options both need | FTS5, JSON (built in)                                                           | FTS5, JSON (built in)                                                                                                                  |
| Install                   | none                                                                            | Prebuilt Node-API binaries for win32, linux, linuxmusl and darwin (x64 and arm64) ship inside the package. See the install note below. |

The SQLite inside `node:sqlite` follows the Node patch release. In CI, `setup-node` resolved Node 24.22.3 on macOS and 24.22.2 on Linux and Windows, which is why the Node 24 cells don't all run the same SQLite.

**Install note (npm 11.9.0, Windows, no C++ toolchain installed):**

- `npm install` without a lockfile finished in 9 s and used the bundled prebuilt binary.
- `npm ci` from the committed lockfile ran `node-gyp rebuild` for better-sqlite3 and failed, because it couldn't find Visual Studio. That happened even though the package sets `"gypfile": false` and has no install script.
- `npm ci --ignore-scripts` finished in 5 s, used the prebuilt binary, and passed every probe.

The spike scripts and CI use `--ignore-scripts`. With it, the install took 1 to 2 s on every CI runner. An end user's install of a package that depends on better-sqlite3 can't be told to do that.

### Scale (`bench.ts`)

The corpus is synthetic text: 1,000,000 passages of 20 to 59 words from a skewed 20,000-word vocabulary. There are 200 queries per run: a third single terms, a third two-term AND, a third three-letter prefixes. Each query returns the top 20 by `bm25()` with a `snippet()`. "Insert" covers the first 100,000 rows in transactions of 1,000 and includes generating the text in JavaScript. "Build" covers every passage plus the finishing steps: FTS5 `optimize` and `wal_checkpoint(TRUNCATE)`. "Finalize" is those two steps on their own. Module import is the p50 of 20 runs after one warm-up.

**CI runners, one run per cell.** GitHub-hosted runners: macOS is arm64, Linux and Windows are x64. The database is 464 MiB on every runner.

| Runner     | Driver         | SQLite | Import p50 | Insert, rows/s | Build   | Finalize | Query p50 | Query p95 | Query max |
| ---------- | -------------- | ------ | ---------- | -------------- | ------- | -------- | --------- | --------- | --------- |
| macOS 24   | node:sqlite    | 3.54.1 | 2.1 ms     | 24,883         | 46.1 s  | 2.4 s    | 4.1 ms    | 46.4 ms   | 462 ms    |
| macOS 24   | better-sqlite3 | 3.53.4 | 6.4 ms     | 23,607         | 43.0 s  | 2.1 s    | 2.0 ms    | 27.1 ms   | 313 ms    |
| macOS 26   | node:sqlite    | 3.54.1 | 2.1 ms     | 25,976         | 40.7 s  | 1.8 s    | 2.7 ms    | 32.6 ms   | 328 ms    |
| macOS 26   | better-sqlite3 | 3.53.4 | 5.3 ms     | 27,212         | 43.9 s  | 2.0 s    | 2.0 ms    | 29.2 ms   | 318 ms    |
| Ubuntu 24  | node:sqlite    | 3.53.4 | 3.0 ms     | 16,949         | 76.1 s  | 4.9 s    | 4.4 ms    | 42.6 ms   | 401 ms    |
| Ubuntu 24  | better-sqlite3 | 3.53.4 | 8.4 ms     | 13,910         | 66.2 s  | 4.2 s    | 2.5 ms    | 38.8 ms   | 399 ms    |
| Ubuntu 26  | node:sqlite    | 3.54.1 | 2.7 ms     | 14,542         | 71.8 s  | 4.2 s    | 4.8 ms    | 42.4 ms   | 395 ms    |
| Ubuntu 26  | better-sqlite3 | 3.53.4 | 8.1 ms     | 16,849         | 75.4 s  | 4.1 s    | 2.7 ms    | 41.1 ms   | 390 ms    |
| Windows 24 | node:sqlite    | 3.53.4 | 3.6 ms     | 5,677          | 220.5 s | 19.0 s   | 10.2 ms   | 68.5 ms   | 630 ms    |
| Windows 24 | better-sqlite3 | 3.53.4 | 20.2 ms    | 5,520          | 248.9 s | 23.1 s   | 4.4 ms    | 59.8 ms   | 594 ms    |
| Windows 26 | node:sqlite    | 3.54.1 | 2.3 ms     | 6,025          | 218.3 s | 21.1 s   | 8.7 ms    | 50.2 ms   | 451 ms    |
| Windows 26 | better-sqlite3 | 3.53.4 | 13.6 ms    | 5,344          | 233.0 s | 21.8 s   | 4.3 ms    | 53.2 ms   | 548 ms    |

Shared runners have noisy neighbours and this is one run per cell, so a difference of 10 or 20 percent between two cells may not repeat.

**One Windows machine, two runs each (seeds 1 and 2).** Windows 11 Pro x64, Intel Core i7-6820HQ (4 cores), 16 GB RAM, SATA SSD, Node 24.14.0 with SQLite 3.51.2. The machine wasn't idle during the runs.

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

Raw JSON is written to `bench/results/local/`, which is git-ignored. CI uploads the same JSON as artifacts.

### What the numbers show

On this machine, `node:sqlite` queries are about 5 times slower at p50 than `better-sqlite3`. On the CI runners the gap is 1.3 to 2.3 times at p50, and at p95 the two drivers are within 15 percent of each other everywhere except macOS 24 (46.4 ms against 27.1 ms). The local machine is the only place `node:sqlite` runs SQLite 3.51.2, so the older SQLite probably accounts for most of the local gap. We haven't confirmed that with a controlled run on one machine.

Some gap remains when the SQLite version is held equal. On Ubuntu with Node 24 both drivers run 3.53.4, and `node:sqlite` is at 4.4 ms p50 against 2.5 ms. That points at the binding or how rows come back to JavaScript, not the query engine. The p95 there is close (42.6 ms against 38.8 ms).

Windows is the slow platform for both drivers: builds take 5 to 6 times as long as on macOS, and query p50 and p95 are higher than on any other runner. The one cell over a 60 ms p95 target is `node:sqlite` on Windows with Node 24, at 68.5 ms. `better-sqlite3` on the same runner is just under, at 59.8 ms.

### The stderr warning

On Node 24.14.0, `node:sqlite` writes an `ExperimentalWarning` to stderr the first time it loads. stdout stays clean. A listener alone doesn't stop the warning, because Node's default printer is already registered at startup. Turning it off takes `--disable-warning=ExperimentalWarning` (also through `NODE_OPTIONS`) or removing the default `warning` listeners before the first import.

The CI logs for Node 24.22.2, 24.22.3 and 26.13.1 contain no warning of any kind from the test, probe or benchmark jobs. That matches the stability change to release candidate in Node 24.15.0 and 25.7.0. Releases before 24.15.0 still print it.

## Decision

**`node:sqlite`**, behind the small driver interface in `spikes/sqlite/driver.ts`. That interface becomes the store's internal seam in Phase 1.

- **Features:** it passes every probe on every OS and Node version tested, which is the bar the decision rule sets.
- **No native module:** nothing to compile and no install script. The install note above shows the native path failing on a machine without a C++ toolchain, depending on how npm is invoked.
- **Startup:** importing it costs 2 to 4 ms on the CI runners against 5 to 20 ms for `better-sqlite3`, and 5 to 7 ms against 38 ms on the local machine. That matters for hooks, which start a fresh process every time.
- **Query speed:** with a current SQLite, the p50 gap is under 2.5 times and the p95 gap is under 15 percent on five of six runners. At 3 to 10 ms p50 on a million passages, the median isn't the concern. p95 on Windows is, and that's below.

## Consequences

- **p95 on Windows with Node 24 is over a 60 ms target** (68.5 ms, one run). Phase 1 has to measure its own search budget on a realistic store, on Windows, before that target is treated as met or missed. Page cache and memory-map settings (`cache_size`, `mmap_size`) are still at their defaults and are the first thing to try.
- **The SQLite version depends on the user's Node patch release.** Someone on an early Node 24 release gets SQLite 3.51.2 and the slower queries measured locally. The minimum Node version in ADR 0002 may need to move to a later 24.x if the Phase 1 budget isn't met on 24.14.
- **Release candidate, not stable:** the API can still change in a minor release. The driver interface keeps the rest of the code away from it.
- **`DatabaseSync` is renamed on Node 26.** The Node 26 docs document the class as `Database` and list `DatabaseSync` as a deprecated alias (DEP0210). The spikes use `DatabaseSync`, and CI showed no deprecation warning on 26.13.1. The driver has to pick whichever name the running Node provides before Phase 1 ships.
- **Users on Node 24.14 or earlier see one stderr line** the first time a process loads it, unless the warning is turned off.
- **`better-sqlite3` stays usable** through the same interface. Switching back is a driver change, not a store rewrite.

## Revisit when

- A probe fails on any OS and Node version in CI.
- The Phase 1 search budget, measured on a realistic generated store, isn't met by `node:sqlite` but is met by `better-sqlite3`.
- An MCP client or hook host breaks on the stderr warning on older Node 24 releases.
- `node:sqlite` changes its API, deprecates `DatabaseSync` at runtime, or is removed.

## Follow-up (2026-11-17)

Phase 1 measured the search budget on its own store, as the consequences above asked. `npm run bench` generates 10,000 sessions of 200 events each (2,000,000 events, an 810 MB journal), rebuilds the index from it (1.71 GB), runs a fixed set of 120 queries three times after a warm-up pass, and syncs one new 211-event session twice.

These numbers are from one machine: Windows 11, an Intel i7-6820HQ (4 cores, 8 threads) with 16 GB of memory, Node 24.14.0 and SQLite 3.51.2. That Node is older than the supported minimum, and its SQLite is the slow one from the table above. CI runs the same benchmark on Linux, Windows and macOS with current Node releases; the budget gates on Linux.

The first full-size run found three problems, all fixed:

| Problem                                                                                                                                               | Before                                          | After      |
| ----------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- | ---------- |
| One commit per journal file during a rebuild, so FTS5 wrote and merged a segment per session                                                          | 438 s rebuild                                   | 280 s      |
| The lanes joined the passages table under the BM25 ranking, reading a passage row for every match                                                     | p95 790 ms, max 1,248 ms (one pass)             | see below  |
| `node:sqlite` binds JavaScript numbers as REAL, and FTS5 ignores a `rowid` constraint that isn't an INTEGER, so the snippet query scanned every match | 135 ms for one snippet query on the small store | under 1 ms |

The fixes rank inside FTS5 and join only the top rows, put a token for the project into the full-text index, rank lanes that could match more than 10,000 passages by recency instead of BM25, and bind whole numbers as `bigint`. [architecture.md](../architecture.md) describes them.

After the fixes, on the same machine:

| Measure                 | Result                  | Budget                  |
| ----------------------- | ----------------------- | ----------------------- |
| Search p50              | 11 to 16 ms             |                         |
| Search p95              | 39 to 65 ms             | under 60 ms             |
| Sync of one new session | 150 and 184 ms          | under 2 s               |
| Rebuild                 | 280 s, 458 MiB peak RSS | under 180 s, under 1 GB |

The p95 range covers eight runs of the query set with the 32 MiB cache: two in the benchmark and six in a rerun that alternated the mmap setting. The 65 ms run came first, straight after the rebuild had written 1.7 GB. The seven later runs were 39 to 59 ms.

**`cache_size` and `mmap_size`:** we compared a 32 MiB and a 2 MiB page cache, each with a 256 MiB memory map and without one. The 2 MiB cache was slower (p95 85 to 87 ms). With the 32 MiB cache, mmap on and off changed places from run to run: 39 to 48 ms against 44 to 59 ms over three alternating rounds. The defaults stay at a 32 MiB cache and a 256 MiB map. A rebuild uses a 256 MiB cache, because the unique index on event ids takes random inserts.

**On CI** (run 44161378105, Node 24.22.2 and SQLite 3.53.4 on every runner, one run each), every budget is met:

| Runner          | Rebuild | Peak RSS | Search p50 | Search p95 | Sync of one session |
| --------------- | ------- | -------- | ---------- | ---------- | ------------------- |
| Ubuntu, 2 vCPU  | 164 s   | 703 MiB  | 4.7 ms     | 19.8 ms    | 59 and 70 ms        |
| Windows, 2 vCPU | 176 s   | 455 MiB  | 8.6 ms     | 33.2 ms    | 101 and 105 ms      |
| macOS, 5 vCPU   | 91 s    | 708 MiB  | 5.3 ms     | 24.7 ms    | 64 and 74 ms        |

The search numbers use the default 32 MiB cache with mmap. Turning mmap off moved p95 by under 1 ms on every runner.

**Still open:** the rebuild has little room on Linux and Windows: 164 and 176 s against 180 s. If it gets slower, the next step is to shrink the index. It keeps each prompt and reply in the events table and again in the passage text, and at 1.7 GB it's twice the size of the journal.
