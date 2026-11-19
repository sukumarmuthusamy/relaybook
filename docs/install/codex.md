# Using Relaybook with Codex

This covers Codex reading and writing a Relaybook handoff: the MCP tool `relay_handoff`, the clipboard route, and the hooks. It was checked with `codex exec` and the terminal UI from `codex-cli 0.169.0-alpha.11.1` (the version bundled with the Windows app 26.1111.2228.0) on Windows 11. **The Codex desktop app was not tested.** Linux and macOS are covered by the test suite only.

You need Node 24.15 or later and a built checkout. See the first section of [install/claude-code.md](claude-code.md).

## What works, and what we checked

| Route                                                       | Status                                                                                                                                                                                                                                                                                                 |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Codex sessions in the index                                 | Checked. `relaybook sync` reads Codex's rollout files, plain and zstd, and `search` and `handoff` use them.                                                                                                                                                                                            |
| `relay_handoff` through MCP                                 | Checked with `codex exec` in a trusted project. The model called it and got the packet, fenced.                                                                                                                                                                                                        |
| `relay_review_status` and `relay_review_submit` through MCP | Checked with `codex exec` in a trusted project, with no approval or sandbox flag: the model read a brief and filed findings, and the same call again came back as already filed. A stricter approval setting may ask; `relaybook review import` needs no MCP. See [review-loop.md](../review-loop.md). |
| `relaybook handoff --copy`                                  | Checked on Windows. It works without hooks or trust, for any tool.                                                                                                                                                                                                                                     |
| Session-start hook, written to a file                       | Checked after a review. With the three hooks in `.codex/hooks.json` reviewed in the terminal UI, one `codex exec` ran all three, with no bypass flag, and the model quoted the packet. Before the review none of them ran (below).                                                                     |
| Session-start hook, as a `-c` override                      | Checked earlier: Codex passed the hook's output to the model as extra context. That was a one-run override, not the project file.                                                                                                                                                                      |
| The desktop app                                             | Not tested at all.                                                                                                                                                                                                                                                                                     |

## Trust, and the hook review

Codex loads a project's `.codex/hooks.json` and `.codex/config.toml` only when you've told it to trust the project. Trust is stored in your own `~/.codex/config.toml`, so Relaybook doesn't set it. Accept the trust prompt when Codex asks, or run `codex exec --trust` once in the folder.

Hooks need a second step. You review each hook in Codex's terminal UI (`/hooks`), and Codex saves a hash of what you approved in your own `~/.codex/config.toml`, one `[hooks.state...]` entry per hook, keyed by the hooks file's path. There's no command-line way to do the review. Until it's done, a trusted project's hooks don't run: in four `codex exec` sessions with a trusted project and unreviewed hooks, none ran. `codex exec` also has a `--dangerously-bypass-hook-trust` flag for automation that has vetted its hooks; we didn't use it.

What we saw after the review: `SessionStart`, `Stop` and `SessionEnd` each ran from the project file, exit 0, and Codex stored the `SessionStart` output in the session as `hooks.additional_context`. The interactive session's `SessionEnd` ran too. We didn't test what happens when you edit the hooks file afterwards, so re-run `/hooks` after any change, and after `connect` changes the file.

## Connect a project

```bash
node /path/to/relaybook/packages/cli/dist/bin.js connect codex --write
```

`connect codex` ends with the same reminder in its output: the hooks were checked with the Codex CLI and not with the desktop app, and you run `/hooks` in Codex again after `connect` or `disconnect` changes the hooks file.

That writes `.codex/hooks.json` with `SessionStart`, `Stop` and `SessionEnd` hooks, each running `node "<checkout>/packages/hooks/dist/bundle/hook.js" codex <event>` with a `timeout` of 5, 3 and 2 seconds. It has the same safety rules as the Claude Code install: it prints first, keeps other keys, backs up, undoes with `disconnect codex --write`, and doesn't write outside the project.

On Windows a hook path that contains `"`, `%`, `!`, `$` or a backtick is refused, because we don't know which shell Codex uses to run it. Control characters are refused everywhere.

Relaybook doesn't write TOML. To give Codex the MCP tool, `connect` prints a table for you to add to `.codex/config.toml` in the project:

```toml
[mcp_servers.relaybook]
command = 'node'
args = ['/path/to/relaybook/packages/cli/dist/bin.js', 'mcp']
```

In a trusted project, Codex starts that server and offers `relay_handoff` and the search tools. This one doesn't need a hook review.

## Without the hooks

Either of these hands Codex the packet from the last Claude Code session in the project, with no hook involved:

```bash
node /path/to/relaybook/packages/cli/dist/bin.js handoff --copy
```

and paste into Codex. Or ask Codex to call `relay_handoff`. On a Codex session started inside a minute or two of another, `relay_handoff` may return a list instead of a packet; call it again with a session id, or pass `--session` to the command.

## How a Codex session ends in the journal

Codex's `Stop` hook runs after each turn, and Relaybook records it as `done` and starts a background sync. Its `SessionEnd` hook records a stop with reason `unknown`, but Codex ends a hook's child processes when `SessionEnd` finishes, so no sync starts from there; the next `Stop` or command picks the line up. Codex has never sent anything but `other` as a `SessionEnd` reason, so a Codex session doesn't have a limit, error or user-exit reason today.

## Limits

- Codex's rollout files are read, not its SQLite stores. If a Codex update moves history out of rollouts, `sync` will find no new Codex sessions and the adapter will need updating. Nothing warns about that yet.
- Records the parser doesn't recognise are counted in the `sync` summary and skipped.
- Rollouts compressed to `.jsonl.zst` are read whole, up to 64 MiB decompressed, and a larger one isn't read.
