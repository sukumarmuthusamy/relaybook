# Architecture

Relaybook reads coding tools' session transcripts, keeps a masked journal of what happened, and indexes it for search from the command line and over MCP. This page describes the code as it is, package by package.

```
transcripts ──► adapter ──► mask ──► journal ──► index ──► search ──► CLI
(~/.claude)     parse        │       (JSONL)     (SQLite)      │
                             │                                 └────► MCP server
                     off-record check
```

A sync reads only what's new in each transcript. The journal is the record, and the index is a cache that can be rebuilt from it at any time.

## Packages

There are four, under `packages/`. Each depends only on the ones above it in this list.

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
- **Sync** (`sync.ts`): discover, read, parse, check off-record, mask, append, index. One writer at a time, under the lock.

### `@relaybook/adapters`

One folder per tool, each exporting an `Adapter`: `discover()` lists the transcript files, and `parse()` turns lines into events. Parsing has no side effects and never throws on bad input; it counts bad lines and unknown records instead. It can also say "read again from here" when the last lines may still change, such as a tool call whose result hasn't been written yet.

Only `claude-code/` exists today. `VERIFIED.md` beside it records which Claude Code version the format was checked against, on what date, and what the parser assumes.

### `@relaybook/mcp`

The MCP server: three read-only tools over stdio (`relay_search`, `relay_read`, `relay_file`). It renders results as plain text and fences everything quoted from storage. See [commands.md](commands.md#mcp) and [privacy.md](privacy.md#what-the-mcp-server-returns).

### `@relaybook/cli`

The `relaybook` command. It parses arguments with `node:util`, builds a context (the data folder, config, masker, log, adapters), runs one command, and maps errors to exit codes. `doctor` lives here, because it checks the machine as much as the data. See [commands.md](commands.md).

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

`npm run bench` builds a generated store of 10,000 sessions and 2,000,000 events (`bench/`). It measures a full rebuild, search over a fixed set of 120 queries, and a sync of one new session. Pull requests run it on a smaller store and report the numbers. A manual CI run builds the full store on Linux, Windows and macOS, and gates on Linux:

| Measure                 | Budget                                  |
| ----------------------- | --------------------------------------- |
| Search p95              | under 60 ms                             |
| Sync of one new session | under 2 s                               |
| Rebuild                 | under 3 minutes, under 1 GB peak memory |

Measured numbers are in [ADR 0001](decisions/0001-sqlite.md#follow-up-2026-11-17).

## Limits

- One tool so far: Claude Code. The adapter interface is what the next ones will use.
- The journal is never compacted.
- Search is keyword search: no stemming, no embeddings.
- Handoffs between tools, hooks and rules sync aren't built yet.
