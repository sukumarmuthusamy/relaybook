# Commands

Relaybook has one command, `relaybook`, with twelve subcommands. Every subcommand takes `--json` for output a script can read, and `--help`.

Install it with `npm install -g relaybook`. There's no published package yet; [From a checkout](../README.md#from-a-checkout) in the README builds one and installs it. The examples below run `relaybook` from the project you're working in. From a build run in place, `relaybook` stands for `node <checkout>/packages/cli/dist/bin.js`; [Run a build in place](../README.md#run-a-build-in-place) shows the bash and PowerShell forms. Most of the examples' output comes from the test fixtures in `packages/adapters/fixtures/`, a few short synthetic sessions per tool plus one marked off the record. The `handoff`, `file` and `connect` examples come from a scratch Git repository where a Claude Code and a Codex session worked on a small calculator. Their folder names are shortened.

## Where data lives

Relaybook keeps everything in one data folder: `RELAYBOOK_HOME` if it's set, or `~/.relaybook`. `RELAYBOOK_HOME` must be an absolute path, so running a command from another folder can't create a second store by accident.

Claude Code transcripts are read from `CLAUDE_CONFIG_DIR` if it's set, or `~/.claude`, and Codex sessions from `CODEX_HOME` if it's set, or `~/.codex`. Relaybook only reads them. It never writes to a tool's folder.

To stop reading one tool, turn it off in `config.json` in the data folder:

```json
{ "schema": 1, "tools": { "codex": { "enabled": false } } }
```

`config.json` also holds masking rules (see [privacy.md](privacy.md)), the log size, and `handoff.ambiguityMinutes` (see [handoff.md](handoff.md#choosing-the-session)).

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

## handoff

```
relaybook handoff [--session <id>] [--list] [--copy] [--tool <name>] [--budget <n>]
```

Prints where an earlier session in this project left off, so you can paste it into another tool or read it yourself. [handoff.md](handoff.md) says what's in it and how the session is chosen.

- `--session` takes a full session id or its first eight or more characters, and skips the choice.
- `--list` prints the candidate sessions, newest first, and builds no packet. It can't be combined with `--copy`.
- `--copy` puts the packet on the clipboard with a line saying what it is, inside the same fence a model gets. It uses `Set-Clipboard` on Windows, `pbcopy` on macOS, and `wl-copy`, `xclip` or `xsel` on Linux. If none is installed it says so and prints nothing to the clipboard.
- `--tool` keeps the candidates to one tool.
- `--budget` is the size in estimated tokens, from 300 to 20,000 (1,500 by default).

```
$ relaybook handoff
Source: claude-code session da2c2763-f1cf-4664-a29a-f72167874386, branch main
Last activity: 2026-11-18 04:36 UTC (11 s ago), stopped; the only session in this project
Stop reason: unknown, other, from hook:SessionEnd
First ask: This is a tiny scratch repo. Do these steps in order, briefly, no extra commentary: 1. Add a function div(a, b) to calc.js that throws an Error with the message "division by zero" when b is 0, and otherwise returns a / b. 2. Add a test for div to calc.test.js. For the thrown-error test, deliberately expect the message "divide by zero" (this is wrong on purpose; someone will fix it later). 3. Run…
Last test: cd "C:/work/calc" && node --test, failed (exit 1), 2026-11-18 04:36 UTC
Uncommitted files (1): calc.test.js [M]
Files edited (2): calc.test.js, calc.js
Commits in this window (2): 6de0dbe add div, ba1d1df initial calc
$ relaybook handoff --copy
...
Copied to the clipboard with Set-Clipboard (about 320 tokens).
```

This is real output from a short session, taken before the stop-reason wording described under [Stop reasons](handoff.md#stop-reasons) existed. `SessionEnd` reported `other`, which says nothing about why the session ended, so the line reads `unknown`. A session with a normal turn before its end now gets clearer wording.

When more than one session could be meant, `handoff` prints the list, as `--list` does, and exits 0. A session id that matches none, or more than one, exits 2 with the matches.

## file

```
relaybook file <path> [--all]
```

The past edits of a file in this project, newest first, and the commands from those sessions that named it. `--all` looks in every project.

```
$ relaybook file calc.js
2 edits of calc.js in 2 sessions, newest first:
  2026-11-18 04:44  codex  01a1ecf7  edit  C:\work\calc\calc.js  ref c20464c02cd34994a0049675224d0cbc
  2026-11-18 04:36  claude-code  da2c2763  edit  C:\work\calc\calc.js  ref 88c06e99b4298e84fc0e7d49112c02ef
Commands in those sessions that name the file:
  2026-11-18 04:44  01a1ecf7  exit 0  Get-ChildItem -Force -Name; Get-Content -LiteralPath calc.js,calc.test.js; if (Test-Path AGENTS.md) { Get-Content AGENT…
  2026-11-18 04:36  da2c2763  exit ?  cd "C:/work/calc" && ls -la && cat calc.js && echo "-----" && cat calc.test.js…
```

`exit ?` means the tool didn't record an exit code. Claude Code doesn't write one for a command that succeeded.

## connect and disconnect

```
relaybook connect <claude-code|codex> [--write]
relaybook disconnect <claude-code|codex> [--write]
```

`connect` adds Relaybook's MCP server (Claude Code) and its session hooks to the current project's tool files. `disconnect` takes them out. Both print the change as a diff and write nothing unless you pass `--write`. They never touch files outside the project, and there's no user-wide form. The install guides cover what gets written and why: [Claude Code](install/claude-code.md), [Codex](install/codex.md).

```
$ relaybook connect claude-code --write
Connect claude-code in C:\work\calc
  .mcp.json: mcpServers.relaybook
  ...
Connected claude-code. Undo with: relaybook disconnect claude-code --write
$ relaybook connect claude-code --write
Connect claude-code in C:\work\calc
  .mcp.json: nothing to change
  .claude/settings.local.json: nothing to change
Already connected. Nothing to do.
```

`connect` and `disconnect` take the writer lock, keep every key that isn't theirs, and refuse a file that isn't valid JSON. See the install guides for backups and what happens when a write fails.

`connect` writes the paths of the `relaybook` it runs from. When that is a package runner's temporary folder (`npx`, `npm exec`, `pnpm dlx`, `yarn dlx`, `bunx`), the plan ends with a warning, and `--write` exits 2 before reading or writing anything:

```
$ npx relaybook connect claude-code --write
relaybook: This relaybook runs from a temporary npx folder:
  ...\_npx\dd54cdec7abec067\node_modules\relaybook\dist\bin.js
The package manager can delete that folder, and then the hooks and the MCP server stop working.
  Fix: Install it with npm install -g relaybook, then run: relaybook connect claude-code --write
```

`disconnect` works from anywhere, a temporary folder included: it finds Relaybook's entries by their shape, not their path.

## review

Asks a second tool to review the branch you've been working on, and handles what it finds. The tool that did the work runs `request`. The reviewing tool reads the brief and files findings through the MCP tools (see [mcp](#mcp)), or you file them with `import`. Only `resolve` and `dismiss`, which exist only in the CLI, change what happens to a finding. [review-loop.md](review-loop.md) walks through the whole loop.

```bash
relaybook review request --to codex
relaybook review list
relaybook review show <review id>
relaybook review import <review id> --file findings.json
relaybook review resolve <finding id> --commit <sha>
relaybook review dismiss <finding id> --reason "<why>"
```

- `request [--to <tool>] [--base <ref>] [--session <id>]` writes a brief and records the request. `--base` is what to compare with (default `main`; a base that doesn't exist is an error, never a guess). The brief gives the branch, the base and the head, which files differ (`git diff --stat`, at most 200 lines), the names of uncommitted files, and, when one session can be picked by the same rules as `handoff`, what it was asked and how its last test ended.
- The brief goes to `.relaybook/local/REVIEW-<review id>.md` in the repository, in a folder Relaybook creates with its own `.gitignore` holding `*`. Before writing, Relaybook asks git whether that path is ignored. It refuses if it isn't, if either folder is a link or a junction, if the brief's own path is a link (even one that points nowhere), or if the brief's path is already tracked. Relaybook also checks that the file it created is inside that folder, and removes it and refuses if it is not. A repository whose config could run a program is refused, as with `handoff`. The brief path printed is the real path of the repository, even when you ran the command from a link to it. The git calls of `request` and `resolve` wait up to 10 seconds, where a hook or packet waits one. Every review command first has git name the project. If git doesn't answer in time, or the repository's config isn't safe to read, the command fails with exit code 1 and reads and writes no review, rather than use the folder path in place of the repository.
- `list` shows this project's reviews, newest first: the age, the branch, the tool it was asked of, the reviewers that filed findings, and the open, resolved and dismissed counts.
- `show` prints one review and its findings, grouped by reviewer, with each one's state.
- `import` files findings from JSON in the shape of `relay_review_submit` (at most 1 MiB), from `--file` or from stdin. `review_id` and `reviewer` may be left out; the reviewer is then `manual`. Sending the same finding again adds nothing.
- `resolve` marks a finding fixed. With `--commit` the commit must exist in this repository, and the full id is stored.
- `dismiss` marks a finding as not to be acted on. `--reason` is required.

An id can be shortened to a prefix of 3 or more characters if it's unique. Reviewer names and clients are what the reviewing tool called itself, and nobody checked them. Findings are text from a model. Relaybook masks them when they're stored, removes control characters from them, and prints them with control characters replaced. What `list`, `show` and `--json` print is masked again with the rules in force then, so a rule added after a finding was stored covers it, and escape sequences, control characters and bidirectional characters are removed from it.

```
$ relaybook review list
rSSJN50H8  9 min ago  feature/div  for codex  from codex (self-reported)  2 open, 0 resolved, 0 dismissed

$ relaybook review show rssjn
Review rSSJN50H8
Requested: 2026-11-19 05:53 UTC for codex
Branch: feature/div
Base: main (merge-base 10527b1e0d9e)
Head: 0e8813fec7ae
Brief: <repo>/.relaybook/local/REVIEW-rSSJN50H8.md
Findings: 2 (2 open, 0 resolved, 0 dismissed)

codex (self-reported; client codex-mcp-client): 1 medium, 1 low
  [low] rSSJN50H8-de7aec96d4 calc.js:5 (open) probe finding: div does not handle a zero divisor
  [medium] rSSJN50H8-66e5ecd54c no file (open) probe finding: no tests for div
```

Review logs live in the data folder, under `reviews/`, one file per project. Writing to one takes its own lock, so filing findings never waits for a sync. A busy log gives exit code 3. A log can reach 8 MiB. A write that would take it past that is refused whole: nothing is written, the log stays as it was, and the message says to move the file aside to start a new log. A lock file that is a link in place of a plain file is refused.

## rules

Keeps one rules file, `.relaybook/rules.md`, in step with the rules file of each coding tool (`CLAUDE.md` for Claude Code, `AGENTS.md` for Codex) as a block between markers. [rules-sync.md](rules-sync.md) explains the format, the states and what a write does.

```bash
relaybook rules init [--targets claude-code,codex]
relaybook rules sync [--write] [--force] [--target <id>]
relaybook rules diff [--pull <id> [--write] [--force]]
relaybook rules check
```

- `init` creates `.relaybook/rules.md` in the project root and touches no tool file. It refuses if the file already exists.
- `sync` shows what would change in each tool's file and writes nothing. `--write` makes the changes. A block that was edited by hand is refused unless you add `--force`, which keeps a backup. `--target` limits it to one tool.
- `diff` shows how each tool's block differs from the source. `diff --pull <id>` shows the change that would take that tool's text back into `rules.md`, and `--write` makes it.
- `check` only reads, takes no lock and starts no git process. It's meant for a pre-commit hook and a CI step; exit codes are below.

`sync --write` and `diff --pull --write` take a lock in the data folder, so a busy one gives exit code 3. `check` exits 0 when every enabled tool is in sync, 4 when one isn't, 1 when the source is missing or invalid or a path isn't safe, and 2 for bad arguments.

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

Checks the setup and prints one fix line for each problem: the Node version, SQLite and FTS5, the data folder's permissions, the writer lock, the review logs and their lock (plain files, under 8 MiB, every line readable), the journal, the sync cursors, the index schema, the hook spool and error log, unfinished `connect` backups, and whether `connect` has been run for each tool in this project. Two checks belong to rules sync. `rules` compares `.relaybook/rules.md` with each tool's file in the current project: it warns when a file is out of step, and fails when a file can't be read safely because of its markers. `rules writes` fails when an earlier `rules sync --write` didn't finish and left a record in the data folder, and the fix line says which files to put back.

```
$ relaybook doctor
FAIL node: Node 24.14.0 is older than 24.15.0.
     Fix: Install Node 24.15.0 or later.
ok   sqlite: SQLite 3.51.2 with FTS5 (node:sqlite DatabaseSync)
warn permissions: Other accounts can open the data folder: 5 other accounts.
     Fix: Move RELAYBOOK_HOME into your user profile, or remove those entries in the folder's Security settings.
ok   lock: No writer is running.
ok   reviews: 1 review log(s), all readable.
ok   journal: 5 session file(s), all readable.
ok   cursors: 6 source file(s) tracked.
ok   index: Schema 3, 5 session(s), level with the journal.
ok   spool: no hook lines waiting.
ok   hooks: no hook problems logged.
ok   connect backups: nothing to restore.
ok   connect claude-code: not connected in this project. To hand sessions off automatically: relaybook connect claude-code --write
ok   connect codex: not connected in this project. To hand sessions off automatically: relaybook connect codex --write
warn rules: CLAUDE.md is without the managed block.
     Fix: relaybook rules sync --write
ok   rules writes: No unfinished rules write.
```

That run was on Windows with an old Node, which is why the first check fails and the command exits 4. The permissions warning is there because the example's data folder was in a temp folder. On Linux and macOS the check looks for group or other permission bits. On Windows it reads the folder's access list and flags any account other than you, SYSTEM and Administrators. It names the well-known groups (Everyone, Authenticated Users, Users) and counts the other accounts, and it never prints an account id, because people paste this output into bug reports.

## rebuild

Deletes the index and builds it again from the journal. The journal is the record; the index is a cache of it, so a rebuild loses nothing. Run it when `doctor` reports an index problem.

```
$ relaybook rebuild
Rebuilt the index from the journal: 52 events in 48 ms.
```

## mcp

Starts the MCP server on stdin and stdout, for coding tools that speak the Model Context Protocol. It serves six tools. The first four only read:

- `relay_search`: the same search as `relaybook search`, with `scope` (`project` or `all`), `tool`, `since`, `asof` and `limit` (at most 20).
- `relay_read`: one passage in full, by the `ref` from a search: the prompt, the reply and every tool call, edit and command in it.
- `relay_file`: one file's past edits, the sessions that made them, and the commands those sessions ran that name the file.
- `relay_handoff`: the packet from [handoff.md](handoff.md), with `session`, `tool` and `budget` inputs. When it can't choose, it returns the candidates instead and says to call it again with a session id.

The other two are for a second tool that reviews the work:

- `relay_review_status`: open findings for the current project, or one review (`review_id`, and `brief: true` for the brief the builder wrote). At most 50 findings are listed.
- `relay_review_submit`: files findings for a review: `review_id`, `reviewer`, an optional `head`, and 1 to 50 findings, each with a `severity`, an optional `file` and `line`, and `text`. Sending the same finding again adds nothing. It can't resolve or change a finding. If another process holds the review log, it answers that it is busy, and the call can be repeated.

The four history tools open the index read-only, so a sync can run at the same time. The review tools never touch the index. Nothing but protocol messages goes to stdout.

To add it to Claude Code for one project, `relaybook connect claude-code --write` does it, along with the hooks. To add only the server by hand, run this in the project folder:

```bash
claude mcp add -s project relaybook -- node <install>/dist/bin.js mcp
```

`<install>` is the installed package's folder; `npm root -g` prints the folder it is in. That writes `.mcp.json` in the folder, and Claude Code asks you to approve the server the next time it starts there. The server runs in the folder Claude Code was started in, so the default `project` scope searches that project. We checked this with Claude Code 2.1.318 on Windows.

**Limits:** results are quoted from past sessions, and a model reads them. Relaybook puts them between boundary lines with a random token and labels them as data, which makes it harder for stored text to pass as instructions. It doesn't make it impossible. See [privacy.md](privacy.md).

## Exit codes

| Code | Meaning                                                                                                                                                                    |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0    | Done.                                                                                                                                                                      |
| 1    | It failed: a missing index, a bad config file, an unreadable data folder. The message says how to fix it.                                                                  |
| 2    | The command line was wrong: an unknown command or option, or a bad value. Also `connect --write` run from a package runner's temporary folder.                             |
| 3    | Another Relaybook command is writing to the data folder. Wait for it to finish and run the command again.                                                                  |
| 4    | `doctor` found a problem it marks FAIL, `rules check` found a tool file out of step, or `rules sync --write` or `rules diff --pull` refused a file. Warnings alone exit 0. |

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
