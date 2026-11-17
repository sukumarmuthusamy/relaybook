# Claude Code: verified format

- **Claude Code version:** 2.1.318, on Windows 11.
- **Date:** 2026-11-16; hooks, NotebookEdit and session end added 2026-11-17.
- **Sources:**
  - the official docs at code.claude.com: the MCP, settings, `.claude` directory and hooks pages
  - two throwaway headless sessions (`claude -p`) in a scratch folder, with synthetic prompts; on 2026-11-17, more headless sessions there with probe hooks in the project's `.claude/settings.json`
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
- **NotebookEdit:** the input has `notebook_path`, `cell_id`, `new_source` and `edit_mode`. `toolUseResult` has `notebook_path`, `cell_id`, `cell_type`, `language`, `edit_mode`, `old_source`, `new_source`, `original_file`, `updated_file` and `error`. Neither has `filePath` or `file_path`.
- **A call the permission check refused:** the `tool_result` has `is_error: true`, and `toolUseResult` is a string starting `"Error: "` that explains the refusal. The command never ran.

`message.usage` on assistant records: `input_tokens`, `output_tokens`, plus the cache token counts. These become `usage` events, with `costUsd` always `null`.

## Records skipped on purpose

Seen in 2.1.318:

- `session-owner` (account and organization ids)
- `attachment`, including `environment`, `credential_org`, `skill_listing`, `prompt_snapshot` and others
- `api-request`, `api-request-blob` (copies of the system prompt and of messages), `api-request-shape`
- `queue-operation`, `last-prompt`, `tools-used`, `file-history-snapshot`, `file-history-delta`, `atis-latch`, `cost-state`

Several of these hold account identifiers, local configuration, or duplicates of message text. Reading them would store data the user never typed into a session, and would count messages twice.

Text a hook adds is stored as an `attachment` record of type `hook_success` (with `hookEvent`, `content`, `stdout`, `stderr`, `exitCode` and `durationMs`), so skipping attachments also keeps text Relaybook itself injected out of the journal.

## Hooks (2.1.318, Windows, headless `claude -p`)

- **Configured** in the project's `.claude/settings.json`, in exec form (`"command": "node"` with `"args"`), so no shell runs. Headless sessions treat the folder as trusted and run project hooks; the docs say interactive sessions hold them back until the workspace trust dialog is accepted.
- **Fired:** `SessionStart` (`source: "startup"`), `PostToolUse`, `Stop`, `SessionEnd` (`reason: "other"` for a headless session that finished). Stdin has `session_id`, `transcript_path`, `cwd`, `hook_event_name`; `Stop` adds `stop_hook_active`, `last_assistant_message`, `background_tasks` and `session_crons`.
- **SessionStart output:** plain stdout reaches the model as `SessionStart:startup hook success: <text>` in a system reminder. The docs cap it at 10,000 characters.
- **Duration:** the `hook_success` record's `durationMs` is the hook's time as Claude Code sees it.
- **Detached processes:** a detached child started from `Stop` or `SessionEnd` outlived the hook.
- **Killed session:** when the `claude -p` process was killed mid-turn, neither `Stop` nor `SessionEnd` ran, and the transcript has no end marker. Such a session's stop reason stays unknown.
- **From the docs only, not observed:** `StopFailure` fires when a turn ends on an API error, with `error` one of `rate_limit`, `authentication_failed`, `oauth_org_not_allowed`, `account_on_hold`, `billing_error`, `invalid_request`, `model_not_found`, `server_error`, `max_output_tokens`, `cloud_credential_error`, `unknown`, and optional `error_details`. `SessionEnd` reasons are `clear`, `resume`, `logout`, `prompt_input_exit` and `other`.

## Not verified

- **Compaction:** the shape of compaction and summary records.
- **Interactive sessions:** hooks and session end in an interactive or desktop session; the reasons other than `other`; `StopFailure` in practice.
- **Other platforms:** macOS and Linux transcripts, and versions other than 2.1.318.

A transcript is appended while the session runs: its size grew between hook calls of one session.

## Choices the parser makes

These follow from the format above. They aren't Claude Code facts.

- **Session ids:** a main transcript's session is its file name. A subagent's is `<parent>.agent-<agentId>`, because subagent records carry the parent's `sessionId`.
- **Session start:** written once, from the first `user` or `assistant` record of a file read from its start. The model comes from the first assistant record in the same read, and is null if there isn't one.
- **Tool calls:** a `tool_use` becomes its events when its `tool_result` is in the same read, so the outcome is known. If the result isn't written yet, the sync reads the file again from that line next time. It stops waiting when a later prompt shows the session moved on, or when the file has been quiet for 10 minutes.
- **Failures:** a `tool_result` with `is_error: true` adds ` (failed)` to the call's summary. A failed Bash call's `command` gets the exit code from `Exit code <n>`. A successful one keeps `exit: null`, because there's no field for it. A failed Bash call whose result has no exit code, such as one the permission check refused, never reported running: it gives the failed tool call and no `command`.
- **Edits:** Write, Edit, MultiEdit and NotebookEdit give a `file.edit` only when the call succeeded. The path is `filePath` or `file_path`, and `notebook_path` for NotebookEdit. A relative path is resolved against the record's `cwd`.
- **Usage:** every record of one message repeats its `usage`, so it's counted once per `message.id`. `inputTokens` is `input_tokens` plus both cache token counts, which is the context the model read. `outputTokens` is `output_tokens`.
- **Not stored:** thinking blocks, tool results and tool output, the subagent hand-back text (a tool result), and images.
- **Limits:** a prompt or reply is cut at 200,000 characters, a command at 2,000, and a summary at 200.
