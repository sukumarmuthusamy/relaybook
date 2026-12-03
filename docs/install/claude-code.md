# Using Relaybook with Claude Code

This sets up two things for one project: the MCP tools (`relay_search`, `relay_read`, `relay_file`, `relay_handoff`, `relay_review_status` and `relay_review_submit`) and the hooks that hand an earlier session's packet to a new one. It was checked with Claude Code 2.1.318 on Windows 11. Linux and macOS are covered by the test suite, not by a real Claude Code run.

You need Node 24.15 or later and the `relaybook` command:

```bash
npm install -g relaybook
```

There's no published package yet. Until there is, build it from a checkout and install that file, as [From a checkout](../../README.md#from-a-checkout) in the README shows. A build run in place works too: then `relaybook` below stands for `node /path/to/relaybook/packages/cli/dist/bin.js`, and [Run a build in place](../../README.md#run-a-build-in-place) shows the bash and PowerShell forms.

`connect` writes the absolute paths of the installed command and hook into the project: `dist/bin.js` and `dist/hooks/hook.js` in the package, or `packages/cli/dist/bin.js` and `packages/hooks/dist/bundle/hook.js` in a built checkout. Those are the files Claude Code runs, so don't run `connect` through `npx`, whose folder is temporary (`connect --write` refuses to), and run `connect` again after anything that moves them: switching Node with a version manager such as nvm, fnm, mise or Volta, upgrading with pnpm, or moving a checkout.

## Connect a project

Run this in the project you want to use it in, not in the Relaybook checkout:

```bash
relaybook connect claude-code
```

Without `--write` it only prints what it would change. For a project with no Claude Code settings it prints two files:

- `.mcp.json` gets a `relaybook` entry that runs `node <install>/dist/bin.js mcp`, where `<install>` is the installed package's folder.
- `.claude/settings.local.json` gets hooks for `SessionStart`, `Stop`, `StopFailure` and `SessionEnd`, each running `node <install>/dist/hooks/hook.js claude-code <event>` with a `timeout` of 5, 3, 3 and 2 seconds, and `enabledMcpjsonServers: ["relaybook"]` so the server is approved.

Those go in the project because that's the scope Claude Code's own `claude mcp add -s project` uses. Claude Code's documentation describes `.claude/settings.local.json` as the file for settings that are yours alone and aren't checked in, which is what you want here: your team doesn't get hooks that point at your install. Add `--write` to make the changes.

```bash
relaybook connect claude-code --write
```

It keeps every other key in both files and changes only Relaybook's entries. Before the first write it copies each existing file to `<data folder>/connect/backups/` and records what it did in `<data folder>/connect/`. If it fails halfway, it puts back the files it had already written. A second `connect` with nothing to change writes nothing and says so. It refuses a file that isn't valid JSON, and an entry called `relaybook` that it didn't write.

Claude Code's documentation says it asks you to approve project hooks the first time it sees them in an interactive session. A headless `claude -p` run used them without asking.

There's no `--user` form. `connect` writes to a project and nowhere else, because a hook in your global settings runs for every project, including ones you'd rather it didn't.

## Make sure there's something to hand off

The hook prints nothing until an index exists, so sync once:

```bash
relaybook sync
```

After that, each `Stop` hook adds a line to a small spool file and starts a background sync. The sync takes the spool lines into the journal as stop records, and reads the new transcript lines at the same time. You don't need to run `sync` by hand again, though it's safe to.

## Check it

```
$ relaybook doctor
...
ok   connect claude-code: 4 hooks and the MCP server registered in this project.
```

Then start a new Claude Code session in the project. If an earlier session there (from Claude Code or Codex) is the clear choice, the first thing the model sees is a short packet inside a fenced block that says it's past records. If several sessions are close in time, it sees a list of them instead, and can call `relay_handoff` with one of the ids. See [handoff.md](../handoff.md) for how the choice is made and how to tune it.

`relaybook handoff` shows what the hook would print, and `relaybook doctor` reports hook errors and a spool that isn't being emptied.

## Undo it

```bash
relaybook disconnect claude-code --write
```

It removes only the entries it added. If the files are as `connect` left them, it restores the backups, byte for byte, and deletes files `connect` created. If you've edited them since, it takes out Relaybook's entries and leaves your edits. Like `connect`, it prints what it would do unless you pass `--write`.

Do this in each connected project before `npm uninstall -g relaybook`. If you uninstall first, every hook fails with a Node error about a missing file until you install it again and run `disconnect`, or remove the entries yourself.

## Limits

- The hook runs in the same environment as Claude Code. If `RELAYBOOK_HOME` isn't set there, it uses `~/.relaybook`, the same as the command line.
- A hook that fails prints nothing and exits 0, with a short code in `logs/hook.jsonl` in the data folder. It never blocks the session. A hook that hangs on a file system call can't interrupt itself; Claude Code's own `timeout` is the last guard.
- A session killed without a `Stop` or `SessionEnd` hook has no stop record, so its packet says `unknown (no stop record)`.
- Claude Code's own transcript is the source. If you delete `~/.claude/projects/...`, Relaybook can still search what it already copied, but it can't build a packet for sessions it never saw.
