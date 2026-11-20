# Threat model

This page lists what Relaybook is defending, from whom, and where the defence stops. It covers the code in this repository for the 0.1.0 scope: the journal and search, handoff, hooks, the MCP server, the review loop and rules sync. [privacy.md](privacy.md) says what's stored; this says what could go wrong with it.

## What's worth protecting

- **Secrets in transcripts.** Keys, tokens and passwords you or a model typed, or a command printed, in a session. Relaybook copies transcript text into its own folder, so anything it doesn't mask exists twice.
- **The next model's instructions.** A handoff puts text from an earlier session into a new one. If that text can pass as an instruction, whoever wrote it controls the new session.
- **Your tools' files.** Your `~/.claude` and `~/.codex` folders, and your project's `.claude/`, `.mcp.json` and `.codex/` files. Relaybook shouldn't change what it wasn't asked to change.
- **Your session.** A hook that hangs or fails mustn't stop a tool from starting or ending.

## Who's in the picture

| Actor                                    | What they can do                                                                                              |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| You                                      | Run every command. You're trusted.                                                                            |
| A web page, README or issue a model read | Put text into a transcript that later comes back in a packet or a search result. Not trusted.                 |
| A repository you cloned                  | Ship a `.git/config`, hook files and file names that Relaybook's `git` calls and `connect` will meet.         |
| Another user on the same machine         | Read files your account's access list lets them read.                                                         |
| The coding tools                         | Write the files Relaybook reads. A new version may change a format. Trusted to be the tool, not to be stable. |

Out of scope: someone with your account (they can read your transcripts directly), malware on the machine, and a network attacker, because Relaybook makes no network requests. Also out of scope is what Claude Code, Codex and their model providers do with text Relaybook hands them: once a packet, a brief or an MCP result is in a tool's conversation, it goes wherever that tool sends it. See [privacy.md](privacy.md#what-leaves-your-machine).

## Threats and what's in place

### 1. A secret reaches Relaybook's storage

Masking runs on every text field before anything is written, and on a packet again when it's rendered. See [ADR 0004](decisions/0004-masking.md). A test syncs planted secrets and scans every file in the data folder. The spool and hook log are scanned the same way.

**Not covered:** a secret with no recognisable shape, and the unquoted `password=[x]...` gap. Treat the data folder as holding secrets.

### 2. A stored prompt tells the next model what to do

This is the main risk of a handoff. A prompt from an earlier session may have come from a web page. The packet shows it as "First ask" and "Latest ask".

What's in place:

- Everything a model receives from storage (hook output, MCP results, the clipboard) sits between two boundary lines with a random token, and is labelled as past records, not instructions. The token and the markers are replaced, in any case, wherever they appear inside the text, so a record can't close the block.
- The packet states what happened and doesn't say what to do next. It has no field for a suggested action.
- Asks are cut to 400 characters, and the whole packet to a token budget.
- The MCP tools read, except `relay_review_submit`, which can only add a finding to a review log. No tool resolves, dismisses or deletes a finding, and none writes the index or takes the data folder lock.
- A packet needs a selected session. When several are close in time, the hook lists them and hands over nothing.

**Not covered:** a model can still choose to follow text it was told is data. The fence lowers the odds and doesn't remove them. A hostile prompt of 400 characters, in the first ask of a session you chose to hand over, can still reach the model.

### 3. A repository attacks Relaybook through `git`

Relaybook runs `git status` and `git log` in the folder a session ran in, and that folder can be a clone you don't trust.

What's in place: no optional locks, the file system monitor and pagers turned off, no external diff or text conversion programs, a one-second timeout and a size cap on the output. Git is started with `execFile`, so no shell is involved, from a neutral working folder and not from the repository. A repository whose config names a program Git would run is refused, and the packet says `git not available`. The paths of a worktree or `.git` file are read the way Git reads them or not at all.

**Not covered:** a Git bug that runs code from a repository's own files without a config setting Relaybook knows to check. Git itself is the dependency.

### 4. `connect` changes a file it shouldn't

`connect` writes to one project's tool files. It prints first, writes only with `--write`, keeps your other keys, refuses invalid JSON and an entry called `relaybook` it didn't write, backs up each file before the first change and puts the files back if a write fails halfway. It never writes to your global tool settings, never writes TOML, and refuses a hook path with characters a shell would treat specially on Windows.

`connect` refuses a target file that is a link or a folder, and a parent folder that is a link or resolves outside the project.

**Not covered:** a race between the check and the write, by someone who can already write to your project folder.

### 5. A hook blocks or leaks

A hook exits 0 on every path, has a hard timer shorter than the `timeout` written into the tool's config, caps the input it reads, and stores only ids, times and codes. A stop hook never opens the journal or the index; the background sync it starts does. A session-start hook opens the index to read it. A failure logs a code, not a message.

**Not covered:** a hook that hangs inside a file system call can't interrupt itself. The tool's own `timeout` is the last guard.

### 6. Another account reads the data folder

On Linux and macOS the folder is 700 and its files 600. On Windows the folder inherits its parent's access list, and `relaybook doctor` says when another account can read it.

### 7. Reading a hostile or very large transcript

Parsers count bad lines and unknown records instead of throwing. A compressed Codex rollout is read only up to 64 MiB decompressed, and the live read of unsynced lines stops at 4 MiB. Masking rules are timed on 1 MB of hostile text.

**Not covered:** a transcript that's valid but huge in some way no test has tried. A sync that fails on one file counts the error and goes on.

### 8. `rules` changes a file it shouldn't

`rules sync --write` edits `CLAUDE.md` and `AGENTS.md` in a project. It changes only the bytes from its start marker to its end marker, or appends a block, and a property test checks that the bytes outside stay equal. It finds the block as whole lines and follows Markdown code fences, and when anything about the markers is ambiguous (two starts, no end, a marker in an unclosed fence, a conflict line) it refuses and writes nothing. A block someone edited by hand isn't overwritten without `--force`. It refuses a link, a junction, a dangling link, a folder or a path that resolves outside the project, takes a lock in the data folder, backs up every file, and puts the files back in reverse order if a write fails. `check` reads only and starts no git process, so a hostile `.git/config` can't make it run anything.

**Not covered:** the write is checked by re-reading the file just before the rename, not by an atomic compare-and-swap; a program that writes the file in that instant can lose. The source's secrets are warned about, not removed.

### 9. A finding or a brief attacks the builder or the repository

The review loop moves text between two tools, and the reviewing tool's side of it is not trusted. A finding is model output. Its reviewer name and client name are whatever the tool called itself.

What's in place:

- Findings are validated at the boundary: unknown fields are refused, a finding is capped at 2,000 characters, a call at 50 findings, a review at 500. They're masked and stripped of control, escape, zero-width and bidirectional characters when they're stored, and masked and cleaned again, with the rules in force then, wherever they're printed (CLI, `--json`, MCP, the session-start hook).
- The only MCP tool that writes, `relay_review_submit`, can add a finding. Nothing over MCP resolves, dismisses or deletes one; `resolve` and `dismiss` exist only in the CLI. The log is append-only, and a write that would take it past 8 MiB is refused whole.
- The builder sees at most three findings at session start, inside the same fence as the packet, labelled as data.
- The brief goes into the repository only after git confirms the path is ignored. Relaybook refuses when `.relaybook` or `local` is a link or junction, when the brief's path is a link (even a dangling one) or is already tracked, and when the file it created isn't inside the folder it meant. A repository whose config could run a program, include another file or move the working tree isn't asked about at all.
- Reviewer names are shown as "self-reported". Nothing treats a name as proof of who filed a finding.

**Not covered:** a model can still choose to follow a finding's text. A hostile finding can mislead the builder; it can't change what Relaybook stores. Anyone who can write to the data folder can edit the log, and so can anyone who can already run `relaybook`.

## What a reviewer should read first

1. `packages/core/src/fence.ts` and its tests, for threat 2.
2. `packages/core/src/handoff/git.ts` and `packages/core/src/gitexe.ts`, for threat 3.
3. `packages/cli/src/connect/`, for threat 4.
4. `packages/hooks/src/`, for threat 5.
5. `packages/cli/src/rules/block.ts`, `classify.ts` and `engine.ts`, for threat 8.
6. `packages/core/src/reviews/` (`validate.ts`, `sanitize.ts`, `append.ts`, `brief.ts`) and `packages/mcp/src/review.ts`, for threat 9.

## Limits

This is a model of the code, written by the people who wrote it. It hasn't had an outside security review.
