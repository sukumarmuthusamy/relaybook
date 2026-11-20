# 0005. Hooks, the spool and the handoff packet

- Status: accepted (2026-11-18)
- Date: 2026-11-17

## Context

Handing a session from one tool to another needs three things the first build stage, which added the journal and search, didn't have: a record of how a session ended, a way to build a short note from it quickly enough to run when a new session starts, and a way to put that note in front of the next tool. Claude Code and Codex both run user commands at session events ("hooks") and give them a JSON object on stdin. A hook runs on every session start and every turn, inside the tool, so it can slow the tool down and it can break it.

What the tools send, checked against `claude` 2.1.318 and `codex-cli 0.169.0-alpha.11.1` on Windows 11:

- Both send `Stop` after a turn and `SessionEnd` when the session ends. In every session checked, `SessionEnd` carried the reason `other`.
- Codex ends a hook's child processes when `SessionEnd` finishes. A process started from `Stop` survives.
- Claude Code uses the `SessionStart` hook's stdout as context for the model. So does Codex, for a hook given on the command line. Codex runs the same hook from a project file only after you've reviewed it in the terminal UI, a step with no command-line form; once reviewed, all three hooks ran from the file.

## Decision

**A hook writes one line and starts a sync; it doesn't write the journal.** `Stop`, `StopFailure` and `SessionEnd` append a line to `spool/<tool>.jsonl` (session id, time, reason code, source) and start a detached `relaybook sync`, which takes the line into the journal as a stop record, under the writer lock, with the masking and off-record checks every other event gets. The hook never takes the lock, so it can't wait on a sync that's running. The line is 1,024 bytes at most and holds no text from the session.

**A stop reason is recorded only when a tool's field says so.** `Stop` is `done`, a finished turn, which isn't a reason the session is over. `StopFailure` with `rate_limit` is `limit`, any other `StopFailure` is `error`. `SessionEnd` with `prompt_input_exit` or `logout` is `user`; everything else, `other` included, is `unknown`. A session with no stop record shows `unknown (no stop record)`. Relaybook never infers a limit, an error or a person leaving from silence.

**The packet lists what happened and doesn't advise.** It's built from the index, a live read of the newest unsynced lines of the one transcript (up to 4 MiB, masked, never written), and `git status` and `git log`. It has no summary and no next step, because a model that's told what to do next from a stale record does it. It's masked when built and again when rendered, and it goes to a model only inside the fence MCP results use ([privacy.md](../privacy.md)).

**Relaybook picks a session only when that's safe.** The candidates are the sessions in the current project, newest first. It builds no packet and lists them instead when the second is within 15 minutes of the first, or when more than one may still be active (a record in the last five minutes and no stop record after it). The 15 minutes is `handoff.ambiguityMinutes` in `config.json`. An explicit `--session` skips the check.

**The hook entry is one bundle.** `scripts/bundle-hook.ts` bundles it with esbuild into `packages/hooks/dist/bundle/`, so a session start loads a few files and not the full module graph. esbuild is a development dependency; nothing is added to what a user installs. See [docs/DEPENDENCIES.md](../DEPENDENCIES.md).

**Hooks can't block the tool.** Every path exits 0 and prints nothing on failure. A timer ends the process in 1 s (`Stop`), 0.8 s (`SessionEnd`) or 2 s (`SessionStart`), inside the tool's own `timeout` that `connect` writes (5, 3, 3 and 2 s).

**`connect` writes one project's files and prints first.** It edits `.claude/settings.local.json`, `.mcp.json` and `.codex/hooks.json`, with backups, and doesn't write TOML or a user-level file. See [commands.md](../commands.md).

## Windows session-start timing

The approved gates for a session start, on Windows, are a p95 overhead over bare `node -e ""` of 250 ms and a p95 of 400 ms in all. They're unchanged here, and **on the Windows machine this was built on the gate isn't met reliably.** It isn't declared passed.

How it was measured: `node --conditions=source bench/hooks.ts --paired --runs 50 --blocks 6 --sessions 1000` (Windows 11, Node 24.14.0, one laptop, bundled hook, a store of 1,000 sessions). It times 50 pairs per block, each a bare `node -e ""` and a hook run back to back, and reports the gate's own number (hook p95 minus bare p95, from the block) beside the median of the paired differences. There were 22 blocks in two runs, on two stores: one with 25 sessions in the selected project and one with all 1,000. The second run raised the benchmark's process priority one step (`--priority=-7`, which Node maps to Windows' above-normal class; child processes inherit it).

| Measure                                     | Result over the 22 blocks                   |
| ------------------------------------------- | ------------------------------------------- |
| Median of the paired differences, per block | 206.9 to 289 ms; the middle one is 214.4 ms |
| Gate overhead (hook p95 minus bare p95)     | 212.7 to 784.4 ms; at most 250 in 8 of 22   |
| Hook p95 on its own                         | 322.3 to 1,130 ms; at most 400 in 11 of 22  |
| Bare `node -e ""` p95                       | 108 to 345.6 ms                             |
| Both gates met in the same block            | 8 of 22                                     |

What this shows:

- **The typical cost is stable, and it's under the gate.** The median extra time over bare Node is about 214 ms in nearly every block, 36 ms inside the 250 ms allowance. Nothing in these runs looks like a regression from one run or one store to another.
- **The p95 isn't stable, and the noise isn't Relaybook's.** Bare Node's own p95 moves between 108 and 346 ms from block to block, with the machine under 10% busy in all but one block. Raising the priority one step changed nothing: 4 of 10 blocks met the overhead gate in that run, 4 of 12 in the other. A p95 over 50 runs is the slowest two or three runs, and on this machine a slow patch hits them regardless of what's being started.
- **There's no margin for the tail.** A median of 214 ms leaves 36 ms for the gap between the median and the p95, and the gap is usually larger. The 400 ms ceiling is harder: bare Node alone is about 100 ms here, so the hook's median run is about 315 ms.
- **Where the time goes.** A one-off trace of a single run, which isn't part of this repository, put the largest share in one round of four concurrent `git` processes (the project id, the repository's first commit, `git status` and the recent log). The git calls are already started together and overlap the loading of the bundle. Fewer of them would help by a few tens of milliseconds, not by enough to settle the gate.

These were the options. The first was taken (see the end of this section):

1. **Keep the gate and report that Windows misses it.** The hook still can't block a session, and the extra time is about a fifth of a second at the start of a session.
2. **Change what's gated.** For example the median of the paired differences, which is stable here at about 214 ms, with the p95 reported and not gated. This changes the approved rule.
3. **Raise the Windows numbers.** Any figure we pick would be a guess from one machine, which is what the provisional gate was meant to avoid. A GitHub-hosted Windows runner's numbers, from the `hooks-timing` job, would be a second data point.
4. **Cut the work.** Remember the project id for a working folder, or leave `git status` out of the session-start packet, which would drop the "uncommitted files" line from it. Neither is a small change to behaviour, and the likely saving is on the order of 25 to 35 ms.

### On the CI runners

The `hooks-timing` CI job runs `bench/hooks.ts` on GitHub's Linux, Windows and macOS runners (Node 24.22.x, the same bundled hook, a store of 1,000 sessions). Its first run, on the change that added the hooks, gave:

| Measure (p95 over 50 runs, ms)              | Linux | Windows | macOS (reported) |
| ------------------------------------------- | ----- | ------- | ---------------- |
| Bare `node -e ""`                           | 25.1  | 54.3    | 32.7             |
| Stop, spool one line: overhead              | 4.9   | 14.3    | -1.2             |
| Session start, 25 in the project: overhead  | 45.4  | 172.7   | 25               |
| Session start, 25 in the project: p95       | 70.5  | 227     | 57.7             |
| Session start, all in the project: overhead | 55    | 149.7   | 32.1             |
| Session start, all in the project: p95      | 80.1  | 204     | 64.8             |

Session start meets its gates on the Linux and Windows runners, with room. The Windows runner starts Node in about half the time of the laptop (bare p95 54 ms against about 110), so the same hook costs about 150 to 175 ms there against about 215 on the laptop. A second run, in the full benchmark run, gave overheads of 38.2 and 37.8 ms on Linux and 152.8 and 146.5 ms on Windows. The gate is judged the same way on every change.

### A stop that starts the background sync

`bench/hooks.ts` also times a `Stop` hook that starts the background sync, with the one-per-three-seconds marker cleared before each run so every run starts one. It's reported and has no gate: the gate for a `Stop` is for one that appends a line, and this one also starts a Node process. At first the row was gated like the other `Stop` rows, and it missed on two of the three runners in every measurement:

| Median of a `Stop` hook, ms       | Linux | Windows | macOS |
| --------------------------------- | ----- | ------- | ----- |
| Spool one line                    | 27.2  | 58.7    | 29.2  |
| Spool one line and start the sync | 51.3  | 130.2   | 32.6  |

On Linux the overhead was 46.1 ms and then 54.5 ms against what would have been a gate of 30 (a second run gave 36.0 and 35.4), and on Windows 236.2 ms and then 162.8 ms against 60 (a second run gave 271 and 67). The cost is starting a Node process, which is slow on Windows and costs about 24 ms on the Linux runner. It's paid by the first `Stop` after three quiet seconds, so at most once per turn. The spool-only hook meets its gate on all three systems.

Other choices if the cost matters: gate the row with limits that include a process start, or have `Stop` write only the spool line and let the next sync take it. The second makes stop records reach the journal later, so a packet built right after a session can show `unknown (no stop record)` more often.

The `hooks-timing` job records these measurements on every change.

## Decisions of 2026-11-18

- **The Windows session-start gates stay as approved**: 250 ms over bare Node and 400 ms in all, at p95. They are judged on the hosted Windows runner, which meets them. The laptop this was built on misses them in most blocks, and that remains an unresolved local limitation: it is reported here and is not claimed as passed. Option 1 above is the decision; options 2 to 4 are not taken.
- **The stop that starts the background sync stays report-only.** The gates that stay mandatory are the ones for a `Stop` and a `SessionEnd` that only append a spool line.
- **A session end after a normal turn gets a more precise line.** When the newest stop is a `SessionEnd` with reason `other` and the stop before it, after the newest prompt, is a `Stop` `done`, the packet says the last turn ended normally and then the session ended. Every other case keeps its line, and no cause is inferred.
- **Codex.** The CLI integration and the project hook file are verified, after a review in the terminal UI. The desktop app is not tested, and nothing here claims it works.

## Consequences

- Stop records arrive at the next sync, not at the moment of the stop. A packet built before then reads the unsynced transcript, which doesn't hold stop records, so a session that just ended can show `unknown (no stop record)` for a moment.
- The packet's stop line shows the newest stop record. After a normal turn followed by a session end `other` it says so in those words. A session end `other` with no normal turn before it still reads `unknown, other`. This is the price of not guessing.
- Uncommitted files are read when the packet is built, and the commit window has a minute of slack before the session's first record, so both can show work that isn't the source session's.
- One more build step: `npm run build` has to bundle the hook, and the path `connect` writes is absolute, so a moved checkout needs `connect` again.
- Codex's project hooks need a one-time review by the user per hook, so they can't be set up by `connect` alone. MCP and the clipboard don't need it.

## Revisit when

- A tool sends a documented stop field that says more than `other` for a session end.
- A tool lets a hook finish a detached sync from `SessionEnd`.
- The session-start gate is settled, one way or another (see the timing section).
- Codex gives a command-line way to review a hook, or the desktop app is tested.
