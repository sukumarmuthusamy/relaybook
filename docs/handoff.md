# Handoff

You run out of quota in Claude Code halfway through a change, open Codex in the same folder, and it knows nothing. A handoff is the short note Relaybook writes for that moment: which session it came from, how it ended, what was asked, which files were edited, the last test and what's still uncommitted. It comes from the journal, from the newest lines of the transcript that haven't been synced yet, and from `git`.

Three things can deliver it. The session-start hook puts it into a new session on its own. `relaybook handoff` prints it, or copies it with `--copy` so you can paste it anywhere. The MCP tool `relay_handoff` returns it when a model asks for it. All three build the same packet the same way and mask it.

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
```

That's real output from a short Claude Code session in a scratch repository, with the folder name shortened. The session ended normally. Claude Code's `SessionEnd` hook gave the reason as `other`, which says nothing about why it ended, so the stop line says `unknown`. The capture was taken before the wording described under [Stop reasons](#stop-reasons) existed; a session with a normal turn before its end now gets that wording instead.

## What's in a packet

| Line                   | Where it comes from                                                                                      |
| ---------------------- | -------------------------------------------------------------------------------------------------------- |
| Source                 | The tool, the full session id and the branch the session started on.                                     |
| Last activity          | The newest record, in UTC, how long ago, the session's state, and why it was chosen.                     |
| Stop reason            | A stop record from a hook, or `unknown (no stop record)`. See [Stop reasons](#stop-reasons).             |
| First ask, Latest ask  | The first and last prompt, masked and cut to 400 characters. The latest is left out when it's the first. |
| Last test              | The newest command that looks like a test run, its exit code and when it ran.                            |
| Uncommitted files      | `git status` when the packet is built, with each file's status.                                          |
| Files edited           | Files the session edited, with a count for each one edited more than once.                               |
| Commits in this window | Up to five commits made between a minute before the session's first record and a minute after its last.  |

A line with nothing to say is left out. `git` missing, or the folder gone, gives `git not available` on the two git lines instead of an error. When the unsynced part of the transcript was too big to read in full (the cap is 4 MiB), the packet ends with "Partly synced".

A packet doesn't say what the next step is, and it doesn't summarize the work. It lists what happened, so the next agent can check it against the files. Dead ends and open questions aren't in it. Open review findings are, in a short block of their own: see [Open review findings](#open-review-findings).

**Limits:** "Uncommitted files" is the state when the packet is built, not when the source session ended, so work done in between shows up. The commit window starts a minute before the session's first record, so a commit made just before the session began is listed as in the window.

## Choosing the session

The candidates are the sessions in the current project, from the tools that are switched on, except the one that's asking and any marked off the record. A project is the Git repository you're in, or the folder when there's no repository, the same as for search. Subagents aren't candidates. `--tool codex` narrows them to one tool.

They're ordered by last activity, newest first, then by tool and session id, so the same store always gives the same order. Last activity is the newer of the index and the newest record in the transcript that hasn't been synced yet.

Relaybook picks the newest one only when that's safe to do. It builds no packet, and lists the candidates instead, when:

- the second candidate's last activity is within 15 minutes of the first's, or
- more than one session may still be active.

A session may still be active when it has a record in the last five minutes and no stop record after it. A session that was killed has no stop record, so for five minutes it looks active, and after that it's `idle`. Relaybook never says a session ended unless a stop record says so.

```
$ relaybook handoff --list
Earlier sessions in this project, newest first:
codex 01a1ecf3-94bc-7603-bb3b-35e7e47b87ce, 2026-11-18 04:39 UTC (15 s ago), may still be active, "Call the relaybook MCP tool relay_handoff exactly once with no arguments. Do…"
codex 01a1ecf2-2f0d-73e0-9e71-f6895a3ffe3a, 2026-11-18 04:38 UTC (74 s ago), may still be active, "You are continuing someone else's work in this scratch repo. If your session…"
claude-code da2c2763-f1cf-4664-a29a-f72167874386, 2026-11-18 04:36 UTC (3 min ago), stopped, "This is a tiny scratch repo. Do these steps in order, briefly, no extra…"
Choose with: relaybook handoff --session <session id>
```

Pick one with `--session`, which takes a full id or the first eight or more characters of one. `relay_handoff` takes the same thing as `session`. An explicit choice skips the ambiguity check. A prefix that matches two sessions, or none, is an error that lists the matches.

The 15 minutes is a setting. In `config.json` in the data folder:

```json
{ "schema": 1, "handoff": { "ambiguityMinutes": 5 } }
```

`0` turns the recency check off. It doesn't turn off the check for sessions that may still be active. The upper limit is 1440.

The MCP tool leaves out sessions that may still be active when it chooses on its own, because the session that's calling it is one of them and would be handed its own packet. They're still listed, and `session` can name one.

## Stop reasons

A stop reason comes from a hook, from a field the tool documents, or it's `unknown`.

| Hook event, tool                  | What's recorded                                                                                             |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `Stop`, both tools                | `done`: a turn ended. This isn't a reason the session is over.                                              |
| `StopFailure`, Claude Code        | `limit` when the error is `rate_limit`, otherwise `error`, with the error code.                             |
| `SessionEnd`, Claude Code         | `user` for `prompt_input_exit` and `logout`. Anything else, including `other`, is `unknown`, with the code. |
| `SessionEnd`, Codex               | `unknown`. Codex's end hook has only ever sent `other`.                                                     |
| Neither, such as a killed process | No stop record. The packet says `unknown (no stop record)`.                                                 |

The packet shows the newest stop record. One case is worded more precisely. When the newest record is a `SessionEnd` with reason `other`, and the stop before it in that session, made after the newest prompt, is a `Stop` `done`, the line reads "last turn ended normally (Stop hook), then the session ended (reason: other)". That says what the two records show and nothing more: `other` still says nothing about why the session ended. Every other case keeps its own line, such as `unknown, other, from hook:SessionEnd` for a session end with no normal turn before it. Relaybook doesn't turn a hook firing into a guess about a limit, an error or a person leaving. `StopFailure` and most `SessionEnd` reasons come from Claude Code's documentation; only `other` and `Stop` have been seen firing. Codex's `rate_limits` field never held a limit in anything we saw, so it isn't read.

## What gets delivered, and how it's protected

The text of a packet is masked a second time when it's rendered. Past prompts can contain text from places you don't control, so everything a model receives (hook, MCP, clipboard) sits between two boundary lines with a random token, labelled as past records and not instructions, the same as search results. The token and the boundary markers are replaced wherever they appear inside the text. This makes it harder for a stored prompt to pass as an instruction. It doesn't make it impossible; see [privacy.md](privacy.md) and the [threat model](threat-model.md).

The budget is in estimated tokens (characters divided by four). The hook uses 400, `handoff` and `relay_handoff` default to 1,500 and take `--budget` from 300 to 20,000. When a packet is over budget, Relaybook drops detail in this order: more files, more commits, longer asks. It never cuts a line in the middle, and it says how many items it left out ("+3 more").

## Open review findings

When the project has open review findings (see [review-loop.md](review-loop.md) and [review](commands.md#review)), the text ends with a block of at most 100 estimated tokens inside the same fence:

```
Open review findings: 1 high, 2 medium
- [high] src/parse.ts:7 (branch feature/x) null deref in parse
```

The first line counts every open finding by severity. Up to three findings follow, high ones first and then the newest, one line each, with the file name cut to 60 characters and the text to 120, and the text cut further, then dropped, if the block would go over 100 tokens. A branch is named only when it isn't the one checked out. Resolved and dismissed findings are never shown. The same block comes with `relaybook handoff` and `relay_handoff`, and with a list of candidate sessions. With no earlier session in the project, it's the whole output of a session start. The 400-token budget of the hook includes the block, so a packet with a block gives up its own detail first, in the usual order.

The text of a finding comes from a reviewer, so it's treated like any past record: control characters and line breaks are replaced, it's masked, and it can't close the fence.

## The session-start hook

`relaybook connect claude-code` and `relaybook connect codex` register the hook, and the [install guides](install/claude-code.md) cover the rest. At the start of a new session the tool runs the hook, which builds a packet with a 400-token budget and prints it. The tool puts the printed text in front of the model. A resumed or compacted session isn't handed anything, because it has its own context.

If there is no index and no review log, or no earlier session and no open findings, or anything goes wrong, the hook prints nothing and exits 0. With no index but open findings, it prints the findings alone. It's never allowed to stop your session from starting.

On the machine we built this on (Windows 11, Node 24.14.0), Claude Code recorded its `SessionStart` hook at 487 to 582 ms, a measurement that includes starting the hook through a small wrapper that adds a second Node start. [The hook budgets](architecture.md#hooks) have the numbers that are gated.

**Limits:** the hook delivers a packet automatically in Claude Code. In Codex it needs a trusted project and hooks you've reviewed; see [install/codex.md](install/codex.md). Without those, use `relaybook handoff --copy` or the MCP tool.
