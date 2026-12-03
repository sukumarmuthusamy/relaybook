# Privacy

Relaybook reads your coding tools' session transcripts, so it handles whatever you and the model typed: code, paths, commands and sometimes secrets. This page says what it keeps, where it keeps it, how secrets are masked, and what that doesn't protect against.

## What leaves your machine

Relaybook itself sends nothing anywhere. It makes no network requests and sends no telemetry. The MCP server answers only the tool that started it, over stdin and stdout, and the git commands it runs read the local repository and never contact a remote.

The coding tools are different. Text that Relaybook hands to Claude Code or Codex becomes part of that tool's conversation, and the tool sends its conversation to its model provider to get an answer. That happens through these routes:

- the session-start hook, which gives the tool a handoff packet and any open review findings
- the MCP tools, which return search results, past prompts and replies, file history, packets and review briefs when a model calls them
- a review brief the reviewing tool reads from your repository
- a packet you copy with `relaybook handoff --copy` and paste into a tool

Relaybook masks all of it before it's handed over, with the gaps in [What masking misses](#what-masking-misses). After that, where the text goes and how long it's kept is up to the tool and its provider, under their terms and your settings with them. Relaybook can't see or change that. If a session holds something you don't want carried into another tool's conversation, keep it [off the record](#keeping-a-session-off-the-record).

One more route isn't masked. [Rules sync](#rules-sync) copies `.relaybook/rules.md` into `CLAUDE.md` and `AGENTS.md` as you wrote it, and Claude Code and Codex read those files into their conversations. Whatever the rules file holds, a secret included, reaches their model providers unchanged.

The rest of this page covers what Relaybook stores on your machine and how each route works.

## What's stored

Everything lives in one data folder, `RELAYBOOK_HOME` or `~/.relaybook`:

| Path                             | What it holds                                                                         |
| -------------------------------- | ------------------------------------------------------------------------------------- |
| `journal/<tool>/<session>.jsonl` | The record: one masked event per line.                                                |
| `index.db`                       | A SQLite index of the journal, for search. It can be deleted and rebuilt at any time. |
| `cursors.json`                   | How far each transcript has been read. Transcript paths are stored as hashes.         |
| `tombstones.jsonl`               | Hashes of sessions kept off the record, so a later sync doesn't bring them back.      |
| `logs/relaybook.log`             | Event codes and counts, masked. No transcript text.                                   |
| `logs/hook.jsonl`                | One line per hook failure: the time, the tool, the event and a short code.            |
| `spool/<tool>.jsonl`             | Stop lines from hooks, waiting for the next sync. Emptied by it.                      |
| `reviews/<project hash>.jsonl`   | The review log: requests, findings, and what happened to each. Masked. Append-only.   |
| `reviews/.lock`                  | The lock a write to a review log takes.                                               |
| `connect/`                       | What `connect` changed in a project, and a backup of each file it changed.            |
| `rules-sync/`                    | A lock, and while a rules write runs, its backups and a record of what it will do.    |
| `config.json`                    | Your settings, if you made any.                                                       |

The journal keeps these events from each session: its start (working folder, model, branch), your prompts, the model's replies, tool calls, file edits, shell commands and token counts.

**Tool output is never stored,** from Claude Code or from Codex. A tool call is kept as a one-line summary, at most 200 characters, such as `edit src/parser.ts` or `npm test (failed)`. A command keeps its text, at most 2,000 characters, and its exit code when the tool records one. The output a command printed, the contents of a file that was read, and what a web fetch returned are all left out. From Codex, the system prompt, the project instructions Codex injects, the environment description, context a hook added and its encrypted reasoning are left out too, so a handoff isn't read back into the next one.

On Linux and macOS the folder and its files are created readable by you only (mode 700 and 600). Opening the index closes the index files, and a sync closes the `spool/` and `connect/` folders, when an earlier build left them readable by others. Neither follows a link or changes a file owned by another account, or a file with more than one hard link, because that mode is also the mode of a file somewhere else. `relaybook doctor` reports any of these that stay open. On Windows the folder and its files inherit the access list of the folder they're in, and doctor says when another account can read the data folder.

Two things in the data folder are copies of your own files rather than session records, and they aren't masked: the backups `connect` keeps of the tool files it changes, in `connect/backups/`, and the backups a rules write keeps in `rules-sync/` (see [Rules sync](#rules-sync)).

## Masking

Every text field taken from a session, paths included, is masked before it's written to the journal, the index, the logs, the review log or a brief. The backups described above are copies of your files and aren't masked. A session whose id itself looks like a secret is dropped rather than stored. A secret is replaced by `[masked:<rule>]`, for example `[masked:github-token]`. The replacement depends only on the rule, so it gives away neither the value nor its length.

There are three passes:

1. **Known shapes.** 41 rules for provider keys and tokens (AWS, Google Cloud, Azure, GitHub, GitLab, Anthropic, OpenAI, Hugging Face, Stripe, Slack, Twilio, SendGrid, npm, PyPI), JWTs, private key blocks, `Authorization` and bearer headers, passwords in URLs and command lines (`curl -u`, `docker login -p`, `mysql -p`), secret-looking flags and assignments (`--token x`, `API_KEY=x`, `password: "x"`) and PowerShell secure strings.
2. **Entropy.** A value of 20 or more characters next to a secret-looking key name is masked when it looks random: at least 3.5 bits of entropy per character, or 4.2 with mixed case when it has no digits.
3. **Your rules.** `config.json` can add patterns under `mask.rules` and exempt exact strings under `mask.allow`. Relaybook refuses a pattern that could take exponential time: unbounded repeats, a repeated group that repeats inside, a repeated group with alternatives, and back-references.

The rules are tested on a generated corpus of secrets in realistic surroundings, and of look-alikes that must be left alone: version strings, hashes, UUIDs, base64 that isn't a key, and so on. On the current rules it catches 399 of 399 secrets and changes 0 of 408 look-alikes. CI prints these numbers on every run. Fifty more seeds must also catch everything and change at most 1% of look-alikes. Each rule also has to scan 1 MB of hostile input in under 100 ms.

A test syncs planted secrets into a real data folder, then scans every file under it, the SQLite index included, for any 8-character piece of any of them.

### What masking misses

Masking works on shapes. A secret with no recognisable shape, typed into a sentence ("the password is hunter2 for staging"), isn't masked. Neither is a short or low-entropy value next to a key name that doesn't look secret.

One known gap: an unquoted value that starts with `[`, as in `password=[x]pw99`, isn't masked. Unquoted values end at `[` so that code like `tokens=[a, b]` isn't taken for a secret. Quoted values, URLs, headers and the uppercase `NAME=value` form are not affected.

If you paste secrets into prompts, treat the data folder as holding secrets. Keep it in your user profile, and don't sync it to shared storage.

## Handoff packets, hooks and the clipboard

A handoff packet is built from the index, from the newest lines of one transcript that haven't been synced yet, and from `git`. It's masked when it's built and again when it's rendered, and everything a model receives sits in the same fence the MCP server uses.

- **Hooks.** The hooks Relaybook registers receive a JSON description of the event from the tool, which can include the last thing the model said. They don't keep any of it. A `Stop`, `StopFailure` or `SessionEnd` hook writes one line to `spool/<tool>.jsonl`: the session id, the time, a reason code and a source such as `hook:Stop`. The reason detail is kept only if it's one of a fixed list of codes the tools document. A hook that fails logs a time, the tool, the event and a short code to `logs/hook.jsonl`, and no message. A test sends a planted secret through the hook's input and scans the spool and the log for it.
- **Session start.** The hook prints the packet to the tool, which gives it to the model. Relaybook logs only its size, the number of open review findings and the id of the session it came from. The text is in the tool's own transcript, not Relaybook's. Open review findings in the packet are read from the review log, are cut and masked again, and are limited to three lines.
- **The live read.** To include the last few minutes of a session before they're synced, a packet reads the part of one transcript after the sync's position, up to 4 MiB, in memory. It checks it against the off-record rules and masks it. Nothing is written. A session marked off the record never appears in a packet, whether or not it's been synced.
- **Git.** The file and commit lines come from `git status` and `git log` run in the session's folder, with the optional locks, the file system monitor, pagers and external diff programs turned off, a one-second timeout and a size cap. File names and commit subjects are masked like any other text. A repository whose own config names a program Git would run is refused, and the line says `git not available`.
- **The clipboard.** `relaybook handoff --copy` puts the masked, fenced packet on the clipboard, which other programs can read. Nothing else puts anything there.

A packet carries your prompts, which can include secrets with no recognisable shape, the same as the journal does. If you hand a packet to a different tool, you're sending that tool, and through it that tool's model provider, the text of your own earlier prompts.

## Rules sync

`relaybook rules` copies the text of `.relaybook/rules.md` into `CLAUDE.md` and `AGENTS.md`. That text is yours; it isn't taken from a session. It's scanned for secrets with the masking rules, and a hit is a warning with the rule and the line number. The match isn't printed, and the file isn't changed, so a secret in the source is copied to the tool files. Claude Code reads `CLAUDE.md` and Codex reads `AGENTS.md` into their conversations, so from there the secret goes to their model providers, unmasked. Take it out of the source. What `rules` prints, diffs included, is masked before it is shown.

A write backs up the files it will change into `rules-sync/` in the data folder and deletes the backups when it succeeds. A backup stays when a put-back fails, and when `--force` discarded a hand edit (the five newest are kept). Those backups hold the text of your project's rules files as they were, unmasked, because they're copies of files you wrote. `relaybook doctor` reports one that was left behind. Rules sync keeps no session text and logs no rule text.

## Review loop

`relaybook review request` writes a brief into your repository, in `.relaybook/local/`, and only after git says the path is ignored. The brief holds the branch, the commits, the names of uncommitted files and the diff summary, never their contents, and it quotes what the builder was asked when one session can be picked. The findings a reviewing tool files go to the review log in the data folder. Both are masked before they're written, and masked again with the rules in force when they're printed. Reviewer names are whatever the other tool called itself, so they're labelled self-reported. [review-loop.md](review-loop.md#what-it-protects-against) has the details.

## Keeping a session off the record

Start or end a prompt with `[off-record]` or `[no-memory]`, in any case, and Relaybook keeps nothing from that session or from any session it started, such as a subagent. On the next sync their journal files are deleted, their rows leave the index, and `tombstones.jsonl` gets a hash of each one so they're never read again.

This works on what's in the transcript when Relaybook reads it. Text from before the marker, synced in an earlier run, is deleted along with the rest of the session. The tool's own transcript is untouched: Relaybook can't change what Claude Code keeps in `~/.claude`.

## What the MCP server returns

`relaybook mcp` gives a model past prompts, replies and commands. Those are text from earlier sessions, and some of it may have come from places you don't control: a web page, a README, an issue. That makes it a route for prompt injection.

So every response puts the stored text between two boundary lines that carry a random token, new for each response, and says that what's between them is data, not instructions. Stored text can't close the block early: any copy of the token or of the boundary markers inside it, in any letter case, is replaced. This lowers the risk. It doesn't remove it, because a model can still choose to follow text it was told is data. The history tools only read, so the worst a hostile record can do through Relaybook itself is mislead the model that read it. The one tool that writes, `relay_review_submit`, adds findings to a review log: it checks them, strips control characters, masks them, and cannot change or remove anything already there.

## Deleting your data

Delete the data folder. Nothing else holds a copy. To drop just the index, delete `index.db`; `relaybook sync` or `relaybook rebuild` makes a new one from the journal.
