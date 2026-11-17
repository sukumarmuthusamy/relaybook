# Codex: verified format

- **Codex version:** the Windows desktop app 26.1111.2228.0, which bundles `codex-cli 0.169.0-alpha.11.1`. Windows 11.
- **Date:** 2026-11-17.
- **Sources:**
  - the official docs on hooks, configuration and MCP (developers.openai.com/codex, which redirects to learn.chatgpt.com/docs). None of the pages shows a last-updated date.
  - three short `codex exec` sessions in a scratch git repo with synthetic prompts (one of them resumed), and probe hooks that recorded what Codex passed them
- **Not checked:** the desktop app's own sessions, macOS and Linux, other versions.

## Where sessions live

- `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-<local time>-<session id>.jsonl`, with `CODEX_HOME` defaulting to `~/.codex`. The docs don't describe this folder; it's what this version writes.
- Older rollouts are stored as `.jsonl.zst` (zstd). On the machine checked, every rollout older than about three weeks was compressed and every newer one was plain. When and how a file is compressed isn't documented and wasn't observed.
- A rollout is appended while the session runs: its size grew between hook calls of one session.
- `codex exec resume <id>` appends to the same file. The ordinals continue, and no second `session_meta` record is written.
- Lines end in `\n`.

## Record shape

Every line is `{timestamp, ordinal, type, payload}`, sometimes with `metadata`. `ordinal` counts from 0 in the file.

| `type` / `payload.type`                                                                                            | What it holds                                                                                                                                                                                                                                                                                                                                                     |
| ------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `session_meta`                                                                                                     | `id` (the session id, also in the file name), `timestamp`, `cwd`, `originator` (`codex_exec`), `cli_version`, `source` (`exec`), `model_provider`, `git`, and `base_instructions` (the system prompt). It also carries account and creator ids.                                                                                                                   |
| `turn_context`                                                                                                     | per turn: `turn_id`, `cwd`, `model`, `effort`, `approval_policy`, sandbox and permission settings                                                                                                                                                                                                                                                                 |
| `response_item` / `message`                                                                                        | `role` (`developer`, `user`, `assistant`) and `content[]`. `internal_chat_message_metadata_passthrough.content_item_kinds` says what a message is: `user.text` is what the user typed; `environments.environment_context`, `model.base_instructions` and the other `*.instructions` kinds are injected by Codex; `hooks.additional_context` is text a hook added. |
| `response_item` / `custom_tool_call` and `_output`                                                                 | the model's tool calls. In this version the model writes JavaScript for a tool named `exec`, which calls `tools.exec_command(...)` and `tools.apply_patch(...)`. The output holds the command output.                                                                                                                                                             |
| `event_msg` / `item_completed`                                                                                     | one finished item, typed (see below)                                                                                                                                                                                                                                                                                                                              |
| `event_msg` / `token_count`                                                                                        | token totals and `rate_limits`                                                                                                                                                                                                                                                                                                                                    |
| `event_msg` / `task_started`, `task_complete`                                                                      | a turn's start and end; `task_complete` has `duration_ms` and `last_agent_message`                                                                                                                                                                                                                                                                                |
| `world_state`, `response_item` / `additional_tools`, `token_usage_record`, `event_msg` / `thread_settings_applied` | settings, the tool catalog, skills listings, usage per response                                                                                                                                                                                                                                                                                                   |

`event_msg` / `item_completed` items, by `item.type`:

- `UserMessage`: `content[]` with the prompt text.
- `AgentMessage`: `content[]` and `phase` (`commentary` for progress notes, `final_answer` for the reply).
- `CommandExecution`: `command` (the full argv, on Windows `powershell.exe -Command <cmd>`), `parsed_cmd[].cmd` (the command itself), `cwd` (a `file:///` URI), `status` (`completed` or `failed`), `exit_code`, `duration`, `aggregated_output`.
- `FileChange`: `changes`, an object keyed by absolute path, each with `type` (`update` or `add` seen; `delete` expected but not seen), `unified_diff` and `move_path`. `status` and `stdout`.

`rate_limits` on `token_count`: `primary` and `secondary` windows, each with `used_percent`, `window_minutes` and `resets_at` (seconds since the epoch), plus `rate_limit_reached_type` (always `null` in the sessions checked), `plan_type`, and credit details.

## Hooks

Verified with probe hooks passed for one run with `-c hooks.<Event>=[...]`, in `codex exec` on Windows.

- **Fired:** `SessionStart`, `UserPromptSubmit`, `PostToolUse`, `Stop`, `SessionEnd`. Stdin is one JSON object with `session_id`, `transcript_path` (the rollout), `cwd`, `hook_event_name` and `model`. Also seen: `source` on `SessionStart` (`startup`, or `resume` after `codex exec resume`); `turn_id`, `stop_hook_active` and `last_assistant_message` on `Stop`; `reason` (`other`) on `SessionEnd`; `tool_name` (`Bash` for a shell command), `tool_input`, `tool_response` and `tool_use_id` on `PostToolUse`.
- **SessionStart output:** plain stdout reached the model, which quoted it back. The rollout stores it as a `developer` message with `content_item_kinds: ["hooks.additional_context"]`. The docs put a default limit of about 2,500 tokens on it (`additionalContextLimit`).
- **Detached processes:** a detached child started from `Stop` outlived the hook. One started from `SessionEnd` did not.
- **Project hooks:** `<project>/.codex/hooks.json` and `<project>/.codex/config.toml` load only for a trusted project. For an untrusted one, `codex exec` prints "Untrusted project-local configuration is disabled" and skips them. `codex exec --trust` saves the trust in the user's `config.toml`; a `-c projects."<path>".trust_level="trusted"` override did not count as trust. Hooks that aren't managed also need their own review in Codex (`/hooks`, or the app's settings), recorded per hook hash.
- **Not verified:** hooks in the desktop app, hook timing as Codex sees it (the rollout doesn't record hook durations), what happens on a hook timeout, and how stderr is shown.

## Choices for the adapter

These follow from the format above. They aren't Codex facts.

- Prompts come from `user` messages whose kinds are only `user.text`, or from `UserMessage` items. Messages of any other kind, injected instructions and hook context included, are never stored.
- Replies come from `AgentMessage` items with `phase: "final_answer"`; commentary is a candidate for the tool summary, not a reply.
- Commands come from `CommandExecution` items: `parsed_cmd[0].cmd`, `exit_code` and `status`. `aggregated_output` is never stored.
- Edits come from `FileChange` items, one `file.edit` per key of `changes`.
- `base_instructions`, `world_state`, the tool catalog, account ids, credits and the `exec` JavaScript are never stored.
- A `.jsonl.zst` file is read whole, with a cap on its decompressed size. A compressed copy of a session already read from its plain file is skipped unless its first bytes match what was read, in which case only the rest is read.
