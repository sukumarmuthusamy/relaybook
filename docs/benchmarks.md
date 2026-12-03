# Benchmarks

Every number in the README comes from a command on this page. The commands are in the repository, so you can run them yourself and compare. The current numbers are from GitHub's hosted runners. An earlier set from one laptop is kept further down, labelled as such, and wherever a number misses a budget this page says so.

## Run them

```bash
npm ci
npm run build

# Search, rebuild and sync on a generated store: 10,000 sessions, 2,000,000 events.
# Takes several minutes and about 2.5 GB in the temp folder.
npm run bench -- --out bench/results/local/full.json

# Hook timing, on the built hook bundle, with a store of 1,000 sessions.
node --conditions=source bench/hooks.ts --sessions 1000 --out bench/results/local/hooks.json

# The masking corpus.
npx vitest run packages/core/src/mask/corpus.test.ts
```

`bench/results/local/` is ignored by git, so your own runs never end up in a commit. `npm run bench -- --gate` exits 1 when a budget is missed, and without `--gate` it only reports. Both benchmarks generate their data from a fixed seed in a scratch folder, and the hook benchmark points every home and config variable into that folder, so neither reads your real sessions.

## Where the current numbers come from

The full-size numbers are from one manual run of the CI workflow, run 46945558638, on commit `f9d1fd0`, on 2026-12-02. The benchmark and hook timing jobs of that run succeeded. The run as a whole failed, on a macOS test that a later commit fixed.

Later commits changed code these benchmarks time. On Linux and macOS, opening the index and writing the spool now set owner-only permissions on the data folder and its files, which adds a few file-system calls to `relaybook sync`, `relaybook rebuild` and the hooks. The full-size benchmark hasn't been run again since. The smaller benchmark that every pull request runs has, and its numbers are in [The latest pull-request run](#the-latest-pull-request-run).

|        | Linux                                     | Windows                                                                 | macOS                                  |
| ------ | ----------------------------------------- | ----------------------------------------------------------------------- | -------------------------------------- |
| OS     | Ubuntu 26.04.1 LTS (image `ubuntu-26.04`) | Windows Server 2025 Datacenter 10.0.26100 (image `windows-2025-vs2026`) | macOS 26.7.2 (image `macos-26-arm64`)  |
| CPU    | AMD EPYC 7763, 2 vCPU, x64                | Intel Xeon Platinum 8573C, 2 vCPU, x64                                  | Apple M2 Pro (virtual), 5 cores, arm64 |
| RAM    | 7,932 MiB                                 | 8,187 MiB                                                               | 14,336 MiB                             |
| Node   | 24.22.3                                   | 24.22.3                                                                 | 24.22.3                                |
| SQLite | 3.54.1, through `node:sqlite`             | 3.54.1                                                                  | 3.54.1                                 |

The CPU and RAM are what the search and rebuild benchmark recorded. The hook timings ran in another job of the same run, on the same operating systems from slightly older image builds. That job doesn't record the CPU, and a hosted runner's CPU can change from one job to the next.

Node 24.22.3 is the 24.x release CI installs. It's newer than the 24.15.0 minimum, and these benchmarks haven't been run on 24.15.0 itself or on Node 26.

## What CI enforces

Not every number here is a gate. This is what fails a CI run and what's only printed:

- **Search, rebuild and sync, full store.** A manual run builds the 2,000,000-event store on Linux, Windows and macOS. Linux is gated: a missed budget fails the run. Windows and macOS print their numbers, and a miss there doesn't fail anything.
- **Search, rebuild and sync, small store.** Pull requests and pushes to `main` that change code run the same benchmark on 1,000 sessions, on Linux, and only report.
- **Hooks, 1,000 sessions.** Every run that changes code times the hooks on all three systems. Linux and Windows are gated, macOS is reported.
- **Hooks, 10,000 sessions.** A manual run adds a session start on a store ten times the size. It's reported on every system and gated on none.

When a hook row misses its gate, `bench/hooks.ts` measures every row once more. A row fails only if it misses both times, and the output keeps both numbers for it. The search and rebuild benchmark has no second try.

## Search, rebuild and sync

`npm run bench` generates 10,000 sessions of 200 events each (2,000,000 events, an 810 MB journal), rebuilds the index from the journal (1.71 GB), runs a fixed set of 120 queries three times after a warm-up pass (360 timings per row), and syncs one new session of 211 events twice.

| Measure                 | Linux, gated | Windows, reported | macOS, reported | Budget      |
| ----------------------- | ------------ | ----------------- | --------------- | ----------- |
| Rebuild                 | 156.4 s      | **245.8 s**       | 72.0 s          | under 180 s |
| Rebuild, peak memory    | 708 MiB      | 477 MiB           | 710 MiB         | under 1 GB  |
| Search p50              | 10.3 ms      | 10.5 ms           | 6.1 ms          |             |
| Search p95              | 28.9 ms      | 30.4 ms           | 21.1 ms         | under 60 ms |
| Sync of one new session | 67 and 53 ms | 131 and 92 ms     | 68 and 56 ms    | under 2 s   |

Linux met every budget, with 24 seconds to spare on the rebuild. **Windows missed the rebuild budget by 66 seconds.** The budget is only enforced on Linux, so the benchmark job still passed, but on a 2-core Windows machine a full rebuild of a store this size takes about four minutes. macOS met every budget. A normal `relaybook sync` reads only what's new; the rebuild time matters when you run `relaybook rebuild` or the index has to be built again from the whole journal.

Search p95 with different cache settings, same query set, in milliseconds. The first row is what Relaybook uses.

| Setting                    | Linux | Windows | macOS |
| -------------------------- | ----- | ------- | ----- |
| 32 MiB cache, 256 MiB mmap | 28.9  | 30.4    | 21.1  |
| 32 MiB cache, no mmap      | 29.1  | 31.5    | 23.5  |
| 2 MiB cache, 256 MiB mmap  | 33.8  | 36.3    | 24.3  |
| 2 MiB cache, no mmap       | 32.8  | 37.6    | 24.3  |

Searches with a filter cost more, and `--asof` is over the 60 ms line on Linux and Windows. The budget is for unfiltered search, which is what the tool does by default. p95 in milliseconds:

| Filter            | Linux | Windows | macOS |
| ----------------- | ----- | ------- | ----- |
| `--tool`          | 31.4  | 44.7    | 23.9  |
| `--since 30d`     | 28.5  | 28.2    | 21.3  |
| `--asof` 180 days | 71.3  | 123.8   | 55.2  |

`--asof` is the slowest because it has to check every match against the date. [architecture.md](architecture.md#the-index) explains why filters need a join.

## Hooks

`bench/hooks.ts` runs the built hook bundle the way a coding tool does: a new Node process each time, JSON on stdin. Each row is 50 runs after a warm-up, and the overhead is the p95 minus the p95 of a bare `node -e ""` measured in the same run. The gates are in [architecture.md](architecture.md#measured-overhead): on Linux a Stop or SessionEnd hook may add 30 ms and must finish in 80 ms, and a session start may add 120 ms and must finish in 200 ms. On Windows the same limits are 60 and 200 ms, and 250 and 400 ms.

A store of 1,000 sessions, p95 in milliseconds, with the overhead over bare Node in brackets:

| Hook                                        | Linux, gated   | Windows, gated                      | macOS, reported |
| ------------------------------------------- | -------------- | ----------------------------------- | --------------- |
| Bare `node -e ""`                           | 33.4           | 113.5                               | 45.9            |
| Stop, spool one line                        | 36.9 (+3.5)    | 84.7 (-28.8)                        | 45.6 (-0.3)     |
| SessionEnd, spool one line                  | 39.3 (+5.9)    | 85.1 (-28.4)                        | 40.7 (-5.2)     |
| Stop, spool and start the background sync   | 135.6 (+102.2) | 169.6 (+56.1)                       | 50.4 (+4.5)     |
| Session start, 25 sessions in the project   | 95.5 (+62.1)   | 394.9 (+281.4), then 273.1 (+201.9) | 74.5 (+28.6)    |
| Session start, every session in the project | 98.7 (+65.3)   | 348.6 (+235.1)                      | 85.4 (+39.5)    |
| Session start, 500 open review findings     | 103.5 (+70.1)  | 276.1 (+162.6)                      | 79.4 (+33.5)    |

The row that starts the background sync is reported and not gated on any system. The last row is the largest review log a single review can hold. The session-start packet printed 1,225 characters without findings and 1,543 with 500.

Linux met every gate on the first measurement. On Windows the bare Node p95 in that run was slower than the Stop and SessionEnd hooks, which is why their overhead is negative; both are judged on the overhead and the total, and both met. A session start with 25 sessions in the project missed its overhead limit on the first measurement and met it on the second, so it counts as met.

**Windows session start sits close to its 250 ms limit.** In three hosted runs on the current code, it met the gate on the first measurement once. In the other two runs one row, and then two rows, missed first and met on the second measurement. A run fails only when the same row misses twice, which didn't happen in these runs.

A store of 10,000 sessions, session start only, from the same run. These are reported on every system and gated on none:

| Session start                   | Linux         | Windows        | macOS         |
| ------------------------------- | ------------- | -------------- | ------------- |
| 25 sessions in the project      | 114.2 (+74.8) | 281.7 (+196.0) | 75.5 (+38.4)  |
| Every session in the project    | 113.8 (+74.4) | 270.0 (+184.3) | 101.5 (+64.4) |
| 25 in the project, 500 findings | 116.4 (+77.0) | 286.9 (+201.2) | 99.0 (+61.9)  |

## The latest pull-request run

CI run 47089019365, on commit `37cfd67`, on 2026-12-03, is the latest pull-request run, and it includes the owner-only permissions change. It ran on GitHub's hosted runners with Node 24.22.3 and SQLite 3.54.1; the runner images may have been newer builds than the ones in the table above. The search and rebuild benchmark in a pull request uses 1,000 sessions of 200 events (200,000 events), on Linux only, and reports without gating:

| Measure                       | Linux        |
| ----------------------------- | ------------ |
| Rebuild, 200,000 events       | 10.1 s       |
| Rebuild, peak memory          | 328 MiB      |
| Search p50                    | 3.0 ms       |
| Search p95                    | 5.4 ms       |
| Search p95, `--tool`          | 8.2 ms       |
| Search p95, `--since 30d`     | 3.9 ms       |
| Search p95, `--asof` 180 days | 5.8 ms       |
| Sync of one new session       | 65 and 49 ms |

Every budget was met. These numbers are for a store a tenth the size of the one above, so they can't be compared with it row by row.

Hooks, 1,000 sessions, p95 in milliseconds, with the overhead over bare Node in brackets:

| Hook                                        | Linux, gated | Windows, gated | macOS, reported |
| ------------------------------------------- | ------------ | -------------- | --------------- |
| Bare `node -e ""`                           | 29.3         | 73.3           | 36.6            |
| Stop, spool one line                        | 33.9 (+4.6)  | 53.7 (-19.6)   | 42.0 (+5.4)     |
| SessionEnd, spool one line                  | 33.4 (+4.1)  | 52.7 (-20.6)   | 39.9 (+3.3)     |
| Stop, spool and start the background sync   | 87.9 (+58.6) | 289.7 (+216.4) | 41.9 (+5.3)     |
| Session start, 25 sessions in the project   | 79.2 (+49.9) | 183.0 (+109.7) | 74.0 (+37.4)    |
| Session start, every session in the project | 92.5 (+63.2) | 188.6 (+115.3) | 73.1 (+36.5)    |
| Session start, 500 open review findings     | 88.9 (+59.6) | 189.6 (+116.3) | 67.9 (+31.3)    |

Every gated row met its gate on the first measurement. The run after the merge to `main`, 47090679255, rebuilt the same 200,000 events in 10.0 s.

## Masking

The masking corpus is generated secrets in realistic surroundings and look-alikes that must be left alone.

```
masking corpus: caught 399/399, false positives 0/408
```

That's the line the test prints on every run. The test fails if one secret in the corpus is missed or one look-alike is changed. Fifty more generated seeds must catch everything and change at most 1% of their look-alikes. The corpus is ours, so it measures the rules against what we thought to write, not against every secret in the world. [privacy.md](privacy.md#what-masking-misses) lists what masking is known to miss.

## Earlier measurements

These are kept as they were measured. They don't describe the current commit.

### One Windows laptop, 2026-11-19

The machine the project is built on, before the hosted run above. It's the slowest machine we've measured.

|          |                                                               |
| -------- | ------------------------------------------------------------- |
| Commit   | `10520d3`                                                     |
| OS       | Windows 11 Pro 10.0.22631                                     |
| CPU, RAM | Intel Core i7-6820HQ at 2.7 GHz (4 cores, 8 threads), 15.9 GB |
| Node     | 24.14.0                                                       |
| SQLite   | 3.51.2, through `node:sqlite`                                 |
| npm      | 11.9.0                                                        |

Node 24.14.0 is older than the 24.15.0 the package requires, and its SQLite is the slow one in the comparison in [ADR 0001](decisions/0001-sqlite.md). The CPU is a 2015 laptop part.

| Measure                 | Result                | Budget                  | Met |
| ----------------------- | --------------------- | ----------------------- | --- |
| Rebuild                 | 264.8 s, 460 MiB peak | under 180 s, under 1 GB | no  |
| Search p50              | 13.4 ms               |                         |     |
| Search p95              | 40.0 ms               | under 60 ms             | yes |
| Sync of one new session | 150 ms and 139 ms     | under 2 s               | yes |

The rebuild missed its time budget by 85 seconds, as it did in earlier runs on this laptop (about 280 s). With a filter, search p95 was 90.4 ms for `--tool`, 38.2 ms for `--since 30d` and 372.7 ms for `--asof` 180 days.

Hooks on the same laptop, one run, 1,000 sessions, p95 in milliseconds:

| Hook                                        | p50   | p95   | Over bare Node | Windows gate |
| ------------------------------------------- | ----- | ----- | -------------- | ------------ |
| Bare `node -e ""`                           | 97.4  | 107.7 |                |              |
| Stop, spool one line                        | 119.7 | 137.5 | +29.8          | met          |
| SessionEnd, spool one line                  | 118.8 | 154.3 | +46.6          | met          |
| Stop, spool and start the background sync   | 141.9 | 153.0 | +45.3          | not gated    |
| Session start, 25 sessions in the project   | 282.2 | 325.4 | +217.7         | met          |
| Session start, every session in the project | 281.7 | 294.4 | +186.7         | met          |
| Session start, 500 open review findings     | 293.5 | 320.0 | +212.3         | met          |

On this laptop the slowest two or three runs out of 50 move a lot: the bare Node p95 alone has ranged from 108 to 346 ms between blocks of runs, and earlier measurements missed the session-start gate in some blocks. [ADR 0005](decisions/0005-hooks-spool-and-packet.md#windows-session-start-timing) has all 22 blocks.

### GitHub's runners, before the review loop and rules sync

Search and rebuild on the same 10,000-session store, Node 24.22.2 and SQLite 3.53.4 on every runner ([ADR 0001](decisions/0001-sqlite.md#follow-up-2026-11-17), CI run 44161378105):

| Runner          | Rebuild | Peak RSS | Search p50 | Search p95 | Sync of one session |
| --------------- | ------- | -------- | ---------- | ---------- | ------------------- |
| Ubuntu, 2 vCPU  | 164 s   | 703 MiB  | 4.7 ms     | 19.8 ms    | 59 and 70 ms        |
| Windows, 2 vCPU | 176 s   | 455 MiB  | 8.6 ms     | 33.2 ms    | 101 and 105 ms      |
| macOS, 5 vCPU   | 91 s    | 708 MiB  | 5.3 ms     | 24.7 ms    | 64 and 74 ms        |

Hook overhead, p95 in milliseconds, from the first hosted run of the hook benchmark ([ADR 0005](decisions/0005-hooks-spool-and-packet.md#on-the-ci-runners)):

| Measure                                     | Linux | Windows | macOS (reported only) |
| ------------------------------------------- | ----- | ------- | --------------------- |
| Bare `node -e ""`                           | 25.1  | 54.3    | 32.7                  |
| Stop, spool one line: overhead              | 4.9   | 14.3    | -1.2                  |
| Session start, 25 in the project: overhead  | 45.4  | 172.7   | 25                    |
| Session start, all in the project: overhead | 55    | 149.7   | 32.1                  |

The Windows rebuild was under 180 s in that run and over it in the current one, on a different runner CPU, SQLite release and commit. We don't know which of those made the difference.

## What isn't measured

- **Node 24.15.0 and Node 26.** The benchmarks ran on Node 24.22.3. For a pull request, CI runs the test suite on Node 24 and 26 on all three systems, and on exactly 24.15.0 on Linux and Windows.
- **Real Claude Code and Codex sessions on Linux and macOS.** Everything above uses generated data. The integrations with the real tools were checked on Windows only.
- **Whether a handoff helps a model.** There's no benchmark that gives a model the same questions with and without Relaybook and grades the answers. The numbers above say how fast things are and how well masking works, and nothing about how useful the packets are.
- **The installed package.** These runs timed the core code and the hook bundle from a checkout. The npm package installs a hook built by the same script from the same source, but its command line is bundled differently, and none of these numbers was measured on an installed package.
- **Real-world stores.** The generated store has the right size and shape and none of the mess of years of use.
