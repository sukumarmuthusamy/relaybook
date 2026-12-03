# Architecture

Relaybook reads coding tools' session transcripts, keeps a masked journal of what happened, and indexes it for search and for handoffs between tools, from the command line, over MCP and through session hooks. This page describes the code as it is, package by package.

```
transcripts ──► adapter ──► mask ──► journal ──► index ──► search ──► CLI
(~/.claude)     parse        │       (JSONL)     (SQLite)      │
(~/.codex)                   │                       │         └────► MCP server
                     off-record check                │
                                                     └──► handoff ──► CLI, MCP, session-start hook
                                                             ▲
                                           newest unsynced lines + git

hooks (Stop, SessionEnd) ──► spool ──► the next sync, as stop records

review request ──► brief (in the repository) ──► reviewing tool ──► findings ──► review log
                                                                                    │
                                          builder's next session start ◄────────────┘

.relaybook/rules.md ──► rules sync ──► CLAUDE.md, AGENTS.md (a block between markers)
```

The same picture, drawn from the package folders:

![Relaybook's packages and what flows between them: transcripts are read by adapters, masked in core, kept in the journal and index, and reach you through the CLI, the MCP server and hooks. Reviews and rules sync sit beside them.](assets/architecture.svg)

A sync reads only what's new in each transcript. The journal is the record, and the index is a cache that can be rebuilt from it at any time.

## Packages

There are five, under `packages/`. `core` depends on no other package. `adapters` and `mcp` depend on `core`, and `hooks` on `core` and `adapters`. `cli` depends on all four: it loads `mcp` to run `relaybook mcp`, and takes the hook command line and timeout from `hooks` when `connect` writes a tool's settings. Nothing else imports `cli`.

They aren't published one by one. `scripts/pack-release.ts` builds one npm package, `relaybook`, from their source: esbuild bundles the command line into `dist/bin.js` and the hook into `dist/hooks/hook.js`, each with chunks that load on demand, and the package depends only on `@modelcontextprotocol/server` and `zod`, which only `relaybook mcp` loads. `connect` writes those two paths into a tool's settings, so they stay the same from one release to the next.

### `@relaybook/core`

The library. It doesn't know any tool's file format.

- **Events** (`events.ts`): the event kinds, their checks, and stable event ids. See [ADR 0003](decisions/0003-event-model-and-journal.md).
- **Data folder** (`home.ts`, `config.ts`, `fsutil.ts`, `lock.ts`, `log.ts`): where things live, the config file, owner-only file modes, the writer lock, and a log that records codes and counts, all masked.
- **Paths and projects** (`paths.ts`, `project.ts`): one canonical form for every stored or compared path (separators, drive-letter case, `\\?\` and UNC forms, symlinks), and the project id, which is a repository's first commit or a folder path.
- **Masking** (`mask/`): the rules, the entropy check, and the risk check for user patterns. See [ADR 0004](decisions/0004-masking.md).
- **Off the record** (`offrecord.ts`): sessions marked `[off-record]` and the sessions they started are deleted and tombstoned by hash.
- **Journal and cursors** (`journal.ts`, `cursors.ts`): append-only JSONL per session, and how far each transcript has been read. Cursors also notice a file that was truncated or replaced.
- **Store** (`store/`): the SQLite driver over `node:sqlite`, schema migrations, and the index. Events go in one table, passages in another, and an FTS5 table over the passages' text and edited paths. See [ADR 0001](decisions/0001-sqlite.md).
- **Search** (`search/`): query parsing, ranking, file history and time filters.
- **Sync** (`sync.ts`): discover, read, parse, check off-record, mask, append, index. One writer at a time, under the lock. It also takes the stop lines hooks left in the spool into the journal.
- **Handoff** (`handoff/`): chooses the source session, builds the packet from the index, a live read of the newest unsynced lines and `git`, and renders it for a terminal, a hook, MCP or the clipboard within a token budget. Git runs through one hardened caller (`handoff/git.ts`, with the executable lookup in `gitexe.ts`). The fence that wraps everything a model receives is `fence.ts`, one level up.
- **Reviews** (`reviews/`): the review log, the brief, and the checks on what a reviewing tool files. The log is an append-only JSONL file per project in `reviews/` in the data folder, with its own lock, so filing a finding never waits for a sync and never opens the index. The brief is written into the repository under `.relaybook/local/`, after git confirms the path is ignored. Findings are masked, stripped of control characters and capped before they're written. See [review-loop.md](review-loop.md).
- **Spool** (`spool.ts`): the format and limits of the one-line files hooks append to.

### `@relaybook/adapters`

One folder per tool, each exporting an `Adapter`: `discover()` lists the transcript files, and `parse()` turns lines into events. Parsing has no side effects and never throws on bad input; it counts bad lines and unknown records instead. It can also say "read again from here" when the last lines may still change, such as a tool call whose result hasn't been written yet.

`claude-code/` and `codex/` exist. Codex rollouts can be plain JSONL or zstd; a compressed file is read whole through `zlib`, with a 64 MiB cap on what it expands to. Each folder has a `VERIFIED.md` that records which tool version the format was checked against, on what date, and what the parser assumes. Text a tool injects into a conversation (Codex's instructions, and context a hook added) is recognised and skipped, so a handoff isn't read back as a prompt.

### `@relaybook/mcp`

The MCP server: six tools over stdio. Four only read (`relay_search`, `relay_read`, `relay_file`, `relay_handoff`), `relay_review_status` reads the review log, and `relay_review_submit` adds findings to it. It renders results as plain text and fences everything quoted from storage. See [commands.md](commands.md#mcp) and [privacy.md](privacy.md#what-the-mcp-server-returns).

### `@relaybook/hooks`

The entry a coding tool runs for a hook: `node hook.js <tool> <event>`, JSON on stdin. `scripts/bundle-hook.ts` (esbuild, a dev dependency only) bundles it into `dist/hooks/` in the npm package and into `packages/hooks/dist/bundle/` in a built checkout, so a session start loads a few files instead of dozens. See [Hooks](#hooks).

### `@relaybook/cli`

The `relaybook` command. It parses arguments with `node:util`, builds a context (the data folder, config, masker, log, adapters), runs one command, and maps errors to exit codes. `doctor` lives here, because it checks the machine as much as the data. So do `connect` and `disconnect` (`connect/`), which read and write one project's tool files and nothing else, and `rules` (`rules/`), which keeps a project's `CLAUDE.md` and `AGENTS.md` in step with one source file. See [commands.md](commands.md) and [rules-sync.md](rules-sync.md).

`rules/` is plain functions over text and a small write engine. The text modules (`source`, `render`, `block`, `classify`, `pull`) do no file I/O. `root` finds the project and checks its paths, `engine` plans and writes through the `connect` file helpers, and `command` is the CLI surface. It starts no git process, and nothing in `core`, `hooks` or `mcp` imports it; the hook bundle holds none of its code.

## The index

`index.db` uses WAL mode, so a search or the MCP server can read while a sync writes. Writers take the lock file first; readers open the database read-only and don't take it.

Search runs several ranked lists, called lanes, and fuses them by reciprocal rank (k = 60):

- **all:** passages with every term, by BM25
- **any:** passages with any term, by BM25
- **phrase:** the terms next to each other
- **files:** the terms in edited file paths
- **recent:** the passages the lanes above found, newest first
- **project:** in a search of every project, the ones from the current project

Terms in more than a fifth of all passages, like `ts` from every `.ts` path, are left out of the any and files lanes when the query has other terms that the searched project has. Ranking every passage that has one would cost more than it adds.

Search reports a direct match when one passage in scope has every term. It also reports one when every term is somewhere in scope and one passage has all the rare terms, those in under 5% of passages, so common words in a question don't have to match. Otherwise it lists the closest records and names any term that nothing in scope has.

A few choices keep search fast on a large store, each found by profiling the benchmark:

- **The project is in the full-text index.** Each passage carries a token made from a hash of its project, so a search in one project is part of the FTS5 match rather than a check on every matching row.
- **Ranking happens inside FTS5.** Each lane ranks its matches in the full-text table and joins only its top 100 to the passages table. Joining under the ranking read a passage row for every match, which took close to a second for a common word on the benchmark store.
- **Very common words are ranked by time.** BM25 scores every matching passage, so its cost grows with the match. When a lane could match more than 10,000 passages, it takes the newest matches instead, which FTS5 returns in rowid order without scoring the rest. Rowids follow time: a sync indexes sessions as they arrive, and a rebuild goes in the order sessions started.
- **Whole numbers are bound as SQLite integers.** `node:sqlite` binds every JavaScript number as a REAL by default, and FTS5 then ignores a `rowid` constraint, returning every match instead.

The `tool`, `since` and `asof` filters still need the join under the ranking, so a filtered search of a very common word is slower than an unfiltered one.

## Reading transcripts safely

- Relaybook opens tool folders read-only and never writes to them.
- Git is run read-only, with no optional locks and the file system monitor off, so working out a project id never changes the repository.
- A transcript that can't be read is counted as an error, and the sync moves on to the next file.
- Lines that end mid-record are left for the next sync.

## Budgets

`npm run bench` builds a generated store of 10,000 sessions and 2,000,000 events (`bench/`). It measures a full rebuild, search over a fixed set of 120 queries, and a sync of one new session. Pull requests run it on a smaller store and report the numbers. A manual CI run builds the full store on Linux, Windows and macOS, and gates on Linux. Windows and macOS are reported, and the Windows runner's rebuild is over the time budget:

| Measure                 | Budget                                  |
| ----------------------- | --------------------------------------- |
| Search p95              | under 60 ms                             |
| Sync of one new session | under 2 s                               |
| Rebuild                 | under 3 minutes, under 1 GB peak memory |

Measured numbers are in [ADR 0001](decisions/0001-sqlite.md#follow-up-2026-11-17) and [benchmarks.md](benchmarks.md).

## Hooks

A hook is a command a coding tool runs at a point in a session and gives a JSON object on stdin. Relaybook registers three kinds of event, and each tool decides whether to run them (see the [install guides](install/claude-code.md)):

- **`SessionStart`** builds a handoff packet with a 400-token budget and prints it, with a short block of open review findings when the project has any (read from the review log, with the branch taken from `.git/HEAD` and no extra process). With neither an index nor a review log, it loads nothing and prints nothing. Printing nothing is a valid answer, and it's what any error produces.
- **`Stop`** and **`SessionEnd`** (and Claude Code's `StopFailure`) append one line to `spool/<tool>.jsonl` in the data folder and start a detached `relaybook sync`, which takes the line into the journal as a stop record. The hook itself doesn't touch the journal or the index.

Everything a hook does is limited so that it can't hold up the tool:

- A hard timer ends the process with empty output: 1 s for `Stop`, 0.8 s for `SessionEnd`, 2 s for `SessionStart`. The `timeout` that `connect` writes into the tool's own config is longer (5, 3, 3 and 2 s for Claude Code) as a second guard.
- It exits 0 on every path, including a thrown error, a missing index and input that isn't JSON. A short code goes to `logs/hook.jsonl`, with no message text.
- A spool line is at most 1,024 bytes. A spool file over 16 MiB isn't treated as Relaybook's and is set aside, and a line for a session that never shows up in the index is dropped after seven days. A line holds a session id, a time, a reason code and a source such as `hook:Stop`, never prompt text.
- Stdin is read up to 1 MiB, and fields are checked before they're used.
- The session-start read of unsynced transcript lines is capped at 4 MiB.

### Measured overhead

The gates compare a hook run to a bare `node -e ""` started the same way, as p95 over 50 runs after a warm-up (`bench/hooks.ts`). They're provisional budgets, set before the hook existed:

| Measure                       | Windows        | Linux          | macOS         |
| ----------------------------- | -------------- | -------------- | ------------- |
| Stop and SessionEnd, overhead | at most 60 ms  | at most 30 ms  | reported only |
| Stop and SessionEnd, absolute | at most 200 ms | at most 80 ms  | reported only |
| SessionStart, overhead        | at most 250 ms | at most 120 ms | reported only |
| SessionStart, absolute        | at most 400 ms | at most 200 ms | reported only |

`bench/hooks.ts` also times a session start in a store whose review log holds 500 open findings, the most one review may hold, against the same gates. It measures again once when a gate is missed, and keeps both sets of numbers in its output. The `hooks-timing` CI job runs it on all three systems for every change to the code, fails on a Linux or Windows miss, and uploads the result. In the current hosted numbers, session start cost 62 to 70 ms more than bare Node on Linux and 163 to 235 ms on Windows, inside the gates, though Windows is close enough to its 250 ms limit that a row often meets it only on the second measurement (one took 281 ms, then 202 ms). A `Stop` that only spools a line met its gate on both. A `Stop` that also starts the background sync is reported and not gated, because starting a second Node process is most of its cost. On the Windows laptop this was built on, session start costs about 214 ms more than bare Node at the median, and its p95 gate is met in some runs and not in others. [benchmarks.md](benchmarks.md#hooks) has the current rows. The numbers and what they mean are in [the session-start timing](decisions/0005-hooks-spool-and-packet.md#windows-session-start-timing).

## Limits

- Two tools so far: Claude Code and Codex. The adapter interface is what the next ones will use.
- The journal is never compacted.
- Search is keyword search: no stemming, no embeddings.
- A handoff lists what happened. It doesn't summarize, and it can't tell why a session ended unless a hook field says so.
- Rules sync covers two tools, `CLAUDE.md` and `AGENTS.md` in the project root. See [rules-sync.md](rules-sync.md#limits).
