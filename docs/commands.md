# Commands

Relaybook has one command, `relaybook`, with six subcommands. Every subcommand takes `--json` for output a script can read, and `--help`.

There's no published package yet. To run it from a checkout:

```bash
npm ci
npm run build
node packages/cli/dist/bin.js --help
```

The examples below use `relaybook` for `node packages/cli/dist/bin.js`. Their output comes from the test fixtures in `packages/adapters/fixtures/claude-code/`, three short synthetic sessions plus one marked off the record.

## Where data lives

Relaybook keeps everything in one data folder: `RELAYBOOK_HOME` if it's set, or `~/.relaybook`. `RELAYBOOK_HOME` must be an absolute path, so running a command from another folder can't create a second store by accident.

Claude Code transcripts are read from `CLAUDE_CONFIG_DIR` if it's set, or `~/.claude`, and Codex sessions from `CODEX_HOME` if it's set, or `~/.codex`. Relaybook only reads them. It never writes to a tool's folder.

To stop reading one tool, turn it off in `config.json` in the data folder:

```json
{ "schema": 1, "tools": { "codex": { "enabled": false } } }
```

## sync

Reads new transcript lines into the journal, masks them, and indexes them. It reads only the bytes added since the last sync, so a second run with nothing new is quick.

```
$ relaybook sync
claude-code: 4 files, 4 changed, 52 new events, 1 session kept off the record
codex: 0 files, 0 changed, 0 new events
Done in 101 ms.
$ relaybook sync
claude-code: 4 files, 0 changed, 0 new events
codex: 0 files, 0 changed, 0 new events
Done in 23 ms.
```

Lines Relaybook couldn't parse, and record types it doesn't know, are counted in the summary rather than stopping the sync. A file it couldn't read is counted as an error and the other files still sync.

## search

```
relaybook search <words> [--all] [--tool <name>] [--since <when>] [--asof <date>] [--limit <n>]
```

Searches past sessions in the current project. The project is the Git repository you're in, or the folder when there's no repository. `--all` searches every project.

- `--tool` keeps one tool's records, such as `claude-code`.
- `--since` keeps records active since then: a span (`30m`, `12h`, `7d`, `2w`), a date (`2026-10-01`, the start of that day in UTC) or an ISO date and time.
- `--asof` keeps records that already existed on that date, to see what was on record before a change.
- `--limit` sets how many results to print, 10 by default and at most 50.

```
$ relaybook search calc --all
1. 2026-11-17 07:01  claude-code  C:\work\demo  5959ae9d
   This is a scratch project for a test. Please do these steps in order, briefly: 1. Create calc.js that exports a functio…
   edited calc.js; ran 3 commands; 1 failed
   …Create «calc».js that exports a function add(a, b). 2. Edit «calc».js so it…
   ref 4f749c05c76e251a00d1c0f55978803e
2. 2026-11-17 22:33  claude-code  C:\work\demo  0f33c8fe
   Work in this folder only. 1) Run: node --test and report the result. 2) calc.js has a bug in add(); fix it. 3) Create c…
   edited calc.js, config.env, demo.ipynb; ran 2 commands, 2 tests; 2 failed
   …2) «calc».js has a bug in add(); fix it. 3) Create config.env containing exactly…
   ref eb3a329e411c14ff1fba246757885ab6
3. 2026-11-17 07:01  claude-code  C:\work\demo  5959ae9d (subagent)
   List the files in the directory C:\work\demo (top level, include hidden entries like .git). Do not modify anything. Rep…
   ran 1 command
   …Reply with just the list of names. $ ls -A "C:/work/demo" .git «calc».js
   ref 8ec61166f2a6803c28a95c4359d9b6b7
```

Each result is one passage: a prompt and everything that followed it until the next prompt. The second line is the prompt, the third says what the passage did, and the fourth shows where the words matched.

When no record has all of the query's words, or at least its rarer ones, search says so before it prints the closest records, so a near miss isn't mistaken for an answer:

```
$ relaybook search zeppelin calc --all
No direct match: nothing in any project has "zeppelin".
Closest records:
1. 2026-11-17 07:01  claude-code  C:\work\demo  5959ae9d
...
```

With `--json`, each hit also has its `score` and the ranking `lanes` it came from, and the result has `direct` and `missing`.

**Limits:** search matches whole words, without stemming, so `parse` doesn't find `parser`. Words in file paths are words too: `calc.js` is `calc` and `js`.

## status

What's stored, the last sync and the errors logged in the last day.

```
$ relaybook status
Journal: 3 sessions, 0.0 MB
Index: 3 sessions (claude-code 3), 3 passages, 52 events, 3 files
Last sync: 2026-11-17 23:34
Newest record: 2026-11-17 22:34
Errors in the last day: none
```

The first line of the real output, left out here, is the data folder's path.

## doctor

Checks the setup and prints one fix line for each problem: the Node version, SQLite and FTS5, the data folder's permissions, the writer lock, the journal, the sync cursors and the index schema.

```
$ relaybook doctor
FAIL node: Node 24.14.0 is older than 24.15.0.
     Fix: Install Node 24.15.0 or later.
ok   sqlite: SQLite 3.51.2 with FTS5 (node:sqlite DatabaseSync)
ok   lock: No writer is running.
ok   journal: 3 session file(s), all readable.
ok   cursors: 4 source file(s) tracked.
ok   index: Schema 3, 3 session(s), level with the journal.
```

That run was on a machine with an old Node, which is why the first check fails. The permissions line, left out here, warned that other accounts could open the data folder, because the example used a temp folder. On Linux and macOS the check looks for group or other permission bits. On Windows it reads the folder's access list and flags any account other than you, SYSTEM and Administrators.

## rebuild

Deletes the index and builds it again from the journal. The journal is the record; the index is a cache of it, so a rebuild loses nothing. Run it when `doctor` reports an index problem.

```
$ relaybook rebuild
Rebuilt the index from the journal: 52 events in 48 ms.
```

## mcp

Starts the MCP server on stdin and stdout, for coding tools that speak the Model Context Protocol. It serves three read-only tools:

- `relay_search`: the same search as `relaybook search`, with `scope` (`project` or `all`), `tool`, `since`, `asof` and `limit` (at most 20).
- `relay_read`: one passage in full, by the `ref` from a search: the prompt, the reply and every tool call, edit and command in it.
- `relay_file`: one file's past edits, the sessions that made them, and the commands those sessions ran that name the file.

Each call opens the index read-only, so a sync can run at the same time. Nothing but protocol messages goes to stdout.

To add it to Claude Code for one project, run this in the project folder:

```bash
claude mcp add -s project relaybook -- node /path/to/relaybook/packages/cli/dist/bin.js mcp
```

That writes `.mcp.json` in the folder, and Claude Code asks you to approve the server the next time it starts there. The server runs in the folder Claude Code was started in, so the default `project` scope searches that project. We checked this with Claude Code 2.1.318 on Windows.

**Limits:** results are quoted from past sessions, and a model reads them. Relaybook puts them between boundary lines with a random token and labels them as data, which makes it harder for stored text to pass as instructions. It doesn't make it impossible. See [privacy.md](privacy.md).

## Exit codes

| Code | Meaning                                                                                                   |
| ---- | --------------------------------------------------------------------------------------------------------- |
| 0    | Done.                                                                                                     |
| 1    | It failed: a missing index, a bad config file, an unreadable data folder. The message says how to fix it. |
| 2    | The command line was wrong: an unknown command or option, or a bad value.                                 |
| 3    | Another Relaybook command is writing to the data folder. Wait for it to finish and run the command again. |
| 4    | `doctor` found a problem it marks FAIL. Warnings alone exit 0.                                            |

Errors go to stderr as two lines, what happened and how to fix it:

```
$ relaybook search
relaybook: search needs words to look for.
  Fix: Run `relaybook --help` for the commands and options.
```

With `--json` the error goes to stdout instead, with the same exit code:

```json
{
  "error": {
    "code": "usage",
    "message": "--since doesn't understand \"soon\".",
    "fix": "Use a date such as 2026-10-01, or a span such as 7d or 12h."
  }
}
```

An error Relaybook didn't expect prints only its type, never its message, because the message could quote stored text.

Colour is used only on a terminal, and never when `NO_COLOR` is set.
