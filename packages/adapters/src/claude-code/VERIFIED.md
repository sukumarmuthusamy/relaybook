# Claude Code: verified format

- **Claude Code version:** 2.1.318, on Windows 11.
- **Date:** 2026-11-16.
- **Sources:**
  - the official docs at code.claude.com: the MCP, settings and `.claude` directory pages
  - two throwaway headless sessions (`claude -p`) in a scratch folder, with synthetic prompts
  - the fixtures in `packages/adapters/fixtures/claude-code/2.1.318/` come from those sessions. They keep only `user` and `assistant` records, with the scratch path replaced by `C:\work\demo`, thinking signatures removed, and API request and message ids replaced by placeholders.

## Where transcripts live (docs and disk)

- `~/.claude/projects/<project>/<session>.jsonl`. The docs describe it as messages, tool calls and tool results, in plain text and unencrypted. On Windows, `~/.claude` is `%USERPROFILE%\.claude`. `CLAUDE_CONFIG_DIR` moves the whole folder.
- `<project>` is the session's cwd with `:`, `\` and `/` replaced by `-`. That's lossy, so the adapter takes the real cwd from the records' `cwd` field and never decodes the folder name.
- Subagents: `<session>/subagents/agent-<agentId>.jsonl`, with a `.meta.json` sidecar (`agentType`, `description`, `toolUseId`) and a `.prefix.json` holding cache diagnostics, which the adapter ignores. Subagent records carry the parent's `sessionId`, plus `agentId` and `isSidechain: true`.
- **Retention:** Claude Code deletes transcripts older than `cleanupPeriodDays`, which defaults to 30 days, with a minimum of 1. After that, Relaybook's journal is the only copy.

## Records the adapter reads

Only `type: "user"` and `type: "assistant"`. Every other record type is skipped, and so is every unknown key.

Common keys:

- `uuid`, `parentUuid`, `timestamp` (ISO string)
- `sessionId`, `cwd`, `gitBranch`, `version`
- `isSidechain`, `entrypoint`, `userType`

`message.role` and `message.content` are always present. `content` is a string or an array of blocks:

| Block                                     | Fields used                          | Event                              |
| ----------------------------------------- | ------------------------------------ | ---------------------------------- |
| `text` (assistant)                        | `text`                               | `reply`                            |
| `text` / string (user, not a tool result) | `text`                               | `prompt`                           |
| `thinking`                                | none (never stored)                  | none                               |
| `tool_use`                                | `id`, `name`, `input`                | `tool.call` (one-line summary)     |
| `tool_result`                             | `tool_use_id`, `is_error`, `content` | completes the matching `tool.call` |

`toolUseResult`, on the user record that carries a tool result:

- **Write:** `type: "create"`, `filePath`, `content`, `structuredPatch`, `originalFile`. This becomes a `file.edit` with op `create`.
- **Edit:** `filePath`, `oldString`, `newString`, `structuredPatch`, `originalFile`. This becomes a `file.edit` with op `edit`.
- **Bash, success:** `stdout`, `stderr`, `interrupted`, `isImage`, `noOutputExpected`. There's **no exit code field**, so the event's `exit` is `null`.
- **Bash, failure:** `toolUseResult` is the string `"Error: Exit code <n>"`, and the `tool_result` has `is_error: true` with content `"Exit code <n>"`. The adapter parses `<n>` from that text.
- **Task (subagent):** `status`, `prompt`, `agentId`, `agentType`, `toolsUsed`.

`message.usage` on assistant records: `input_tokens`, `output_tokens`, plus the cache token counts. These become `usage` events, with `costUsd` always `null`.

## Records skipped on purpose

Seen in 2.1.318:

- `session-owner` (account and organization ids)
- `attachment`, including `environment`, `credential_org`, `skill_listing`, `prompt_snapshot` and others
- `api-request`, `api-request-blob` (copies of the system prompt and of messages), `api-request-shape`
- `queue-operation`, `last-prompt`, `tools-used`, `file-history-snapshot`, `file-history-delta`, `atis-latch`, `cost-state`

Several of these hold account identifiers, local configuration, or duplicates of message text. Reading them would store data the user never typed into a session, and would count messages twice.

## Not verified

- **Session end:** whether a final record marks how a session ended (limit, `/exit`, crash). No `stop` events are written for Claude Code until this is verified.
- **Compaction:** the shape of compaction and summary records.
- **Live appends:** that a transcript is appended while the session runs. It's very likely, but the adapter doesn't rely on it: it never reads past the last complete line.
- **Other platforms:** macOS and Linux transcripts, and versions other than 2.1.318.
