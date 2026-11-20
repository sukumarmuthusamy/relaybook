# Benchmarks

Every number in the README comes from a command on this page. The commands are in the repository, so you can run them yourself and compare. The numbers below are from one laptop, they're labelled with what it is, and where they miss a budget this page says so.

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

## The machine

|          |                                                               |
| -------- | ------------------------------------------------------------- |
| Date     | 2026-11-19                                                    |
| Commit   | `10520d3`                                                     |
| OS       | Windows 11 Pro 10.0.22631                                     |
| CPU, RAM | Intel Core i7-6820HQ at 2.7 GHz (4 cores, 8 threads), 15.9 GB |
| Node     | 24.14.0                                                       |
| SQLite   | 3.51.2, through `node:sqlite`                                 |
| npm      | 11.9.0                                                        |

**Treat these numbers as provisional.** The package requires Node 24.15.0 or later, and this machine runs 24.14.0. Its SQLite is older than the one that ships with later Node releases, and it's the slow one in the comparison in [ADR 0001](decisions/0001-sqlite.md). The CPU is a 2015 laptop part. The measurements are real, and they're a worst case more than a typical one.

## Search, rebuild and sync

`npm run bench` generates 10,000 sessions of 200 events each (2,000,000 events, an 810 MB journal), rebuilds the index from the journal (1.71 GB), runs a fixed set of 120 queries three times after a warm-up pass (360 timings per row), and syncs one new session of 211 events twice.

| Measure                 | Result                | Budget                  | Met |
| ----------------------- | --------------------- | ----------------------- | --- |
| Rebuild                 | 264.8 s, 460 MiB peak | under 180 s, under 1 GB | no  |
| Search p50              | 13.4 ms               |                         |     |
| Search p95              | 40.0 ms               | under 60 ms             | yes |
| Sync of one new session | 150 ms and 139 ms     | under 2 s               | yes |

The rebuild misses its time budget here, by 85 seconds. It also missed it in earlier runs on this laptop (about 280 s). GitHub's runners met it in an earlier run, with little room on Linux and Windows (164 and 176 s, see below), so we haven't relaxed the budget. We think this machine is slow, but this page only shows that it missed.

Search with different cache settings, same query set. The first row is what Relaybook uses.

| Setting                    | p50     | p95     | max     |
| -------------------------- | ------- | ------- | ------- |
| 32 MiB cache, 256 MiB mmap | 13.4 ms | 40.0 ms | 74.5 ms |
| 32 MiB cache, no mmap      | 13.6 ms | 36.8 ms | 48.0 ms |
| 2 MiB cache, 256 MiB mmap  | 20.5 ms | 68.1 ms | 97.7 ms |
| 2 MiB cache, no mmap       | 22.7 ms | 71.7 ms | 98.6 ms |

Searches with a filter cost more, and two of them are over the 60 ms line. The budget is for unfiltered search, which is what the tool does by default.

| Filter            | p50     | p95      | max      |
| ----------------- | ------- | -------- | -------- |
| `--tool`          | 28.8 ms | 90.4 ms  | 97.7 ms  |
| `--since 30d`     | 15.9 ms | 38.2 ms  | 74.5 ms  |
| `--asof` 180 days | 31.2 ms | 372.7 ms | 587.1 ms |

`--asof` is the slowest because it has to check every match against the date. [architecture.md](architecture.md#the-index) explains why filters need a join.

## Hooks

`bench/hooks.ts` runs the built hook bundle the way a coding tool does: a new Node process each time, JSON on stdin. Each row is 50 runs after a warm-up, and the overhead is the p95 minus the p95 of a bare `node -e ""` measured in the same run. The gates are the Windows ones from [architecture.md](architecture.md#hooks): a Stop or SessionEnd hook must add at most 60 ms and finish in 200 ms, and a session start must add at most 250 ms and finish in 400 ms.

| Hook                                        | p50   | p95   | Over bare Node | Gate      |
| ------------------------------------------- | ----- | ----- | -------------- | --------- |
| Bare `node -e ""`                           | 97.4  | 107.7 |                |           |
| Stop, spool one line                        | 119.7 | 137.5 | +29.8          | met       |
| SessionEnd, spool one line                  | 118.8 | 154.3 | +46.6          | met       |
| Stop, spool and start the background sync   | 141.9 | 153.0 | +45.3          | not gated |
| Session start, 25 sessions in the project   | 282.2 | 325.4 | +217.7         | met       |
| Session start, every session in the project | 281.7 | 294.4 | +186.7         | met       |
| Session start, 500 open review findings     | 293.5 | 320.0 | +212.3         | met       |

All times are in milliseconds. The last row is the largest review log a single review can hold. The session-start packet printed 1,225 characters without findings and 1,543 with 500.

This was one run. A p95 over 50 runs is decided by the slowest two or three, and on this laptop those move a lot: the bare Node p95 alone has ranged from 108 to 346 ms between blocks of runs, and earlier measurements missed the session-start gate in some blocks. [ADR 0005](decisions/0005-hooks-spool-and-packet.md#windows-session-start-timing) has all 22 blocks. This run met every gate, and we wouldn't promise that the next one will.

## Masking

The masking corpus is generated secrets in realistic surroundings and look-alikes that must be left alone.

```
masking corpus: caught 399/399, false positives 0/408
```

That's the line the test prints on every run. The test fails if one secret in the corpus is missed or one look-alike is changed. Fifty more generated seeds must catch everything and change at most 1% of their look-alikes. The corpus is ours, so it measures the rules against what we thought to write, not against every secret in the world. [privacy.md](privacy.md#what-masking-misses) lists what masking is known to miss.

## Earlier runs on GitHub's runners

These were measured on GitHub-hosted runners on earlier commits, before the review loop and rules sync existed. We copied them from the decision records, and we haven't repeated them on the current commit. **Hosted CI hasn't run on this one.** Don't read the tables below as measurements of this commit. They show what Linux and macOS looked like when they were last measured.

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

The runners were faster than this laptop on search, rebuild and hook overhead, which is why we read the laptop as the slow end.

## What isn't measured

- **Linux and macOS on this commit.** Nothing here ran on them.
- **Whether a handoff helps a model.** There's no benchmark that gives a model the same questions with and without Relaybook and grades the answers. The numbers above say how fast things are and how well masking works, and nothing about how useful the packets are.
- **Real-world stores.** The generated store has the right size and shape and none of the mess of years of use.
