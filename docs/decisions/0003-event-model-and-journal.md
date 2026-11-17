# 0003. Event model and journal

- Status: accepted
- Date: 2026-11-17

## Context

Each coding tool writes sessions in its own format, and the formats change between releases. Claude Code writes one JSONL transcript per session, with record types and fields that aren't documented as stable (see `packages/adapters/src/claude-code/VERIFIED.md`). Other tools use SQLite stores, compressed files or JSON documents.

Relaybook needs one shape it can search, mask and hand over between tools. It also needs a record that survives a broken index, a format change in a tool, and a crash halfway through a sync. And a transcript may be read many times as it grows, so reading the same bytes twice must not store anything twice.

## Decision

**Events.** Adapters turn a tool's records into a small set of events, version 1:

| Kind              | Fields beyond the base                                                   |
| ----------------- | ------------------------------------------------------------------------ |
| `session.start`   | `cwd`, `model`, `branch`, `parent` (the session that started a subagent) |
| `prompt`, `reply` | `text`                                                                   |
| `tool.call`       | `name`, `summary` (one line, at most 200 characters)                     |
| `file.edit`       | `path`, `op` (`create`, `edit` or `delete`), `reverted`                  |
| `command`         | `cmd`, `exit` (null when the tool doesn't record it), `isTest`           |
| `usage`           | `inputTokens`, `outputTokens`, `costUsd` (always null for now)           |
| `stop`            | `reason`, `detail`, `resetsAt`                                           |

Every event has `v`, `id`, `session`, `tool`, `project`, `at` (ms, UTC) and `maskVersion`. A tool's output is never an event. See [privacy.md](../privacy.md).

**Ids.** An event's id is the first 32 hex characters of SHA-256 over the tool, the session, the byte offset of the source line and the event's position among those the line produced. Reading the same line again gives the same id, so a re-read is a no-op. Token usage is the exception: Claude Code repeats a message's usage on several lines, so a `usage` event's id comes from the tool's message id instead, and the repeats collapse into one.

**Project.** `project` is the hash of the first commit of the Git repository the session ran in, so two clones of one repository are one project. Without Git or without a commit, it's the folder's canonical path. Search scopes to it by default.

**Journal.** The journal is the record: `journal/<tool>/<session>.jsonl`, one masked event per line, append-only. A session id that isn't safe as a file name on every OS is replaced by a hash. Each append is one write of whole lines. A crash can still leave a torn last line, so readers skip and count lines that don't parse, and the next append starts on a fresh line.

**Index.** `index.db` is a cache of the journal. It records how many bytes of each journal file it has indexed, and catching up means indexing the tails. A flag in the index says whether the last writer finished; if it didn't, the next sync catches up first. Event ids are unique in the index, and a sync skips events the index already has. `relaybook rebuild` deletes the index and indexes the whole journal again.

**Passages.** Search ranks passages, not events. A passage is a prompt and everything after it until the next prompt: the reply, the tool calls, the edits and the commands. Start, usage and stop events belong to no passage.

## Consequences

- An adapter is a parser with no side effects: lines in, events out, plus how far it's safe to read. That keeps adapters small and testable on fixtures, and a format change touches one adapter.
- A broken or outdated index is never data loss. It costs a rebuild, which on the generated benchmark store takes minutes, not seconds.
- The journal grows without bound. There's no compaction yet; `relaybook status` shows its size.
- Ids depend on byte offsets, so a tool that rewrites earlier bytes of a transcript in place would produce new ids for old content. Claude Code only appends. A shorter file is treated as replaced: its session is indexed again from the start.
- A torn journal line is skipped, not repaired. Cursors are saved only when a sync finishes, so after a crash the next sync reads those source lines again and writes their events anew.
- Adding an event kind or field is a version bump that readers must handle. Readers already skip lines that don't pass the event checks.

## Revisit when

- A tool's format rewrites history in place, so offset ids stop being stable for it.
- Journals get large enough that rebuild time or disk use is a complaint. Then compaction, or a snapshot of the index, becomes worth its complexity.
- A feature needs an event the model can't express, such as images or structured tool results.
