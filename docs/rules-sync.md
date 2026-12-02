# Rules sync

You keep the same project rules in `CLAUDE.md` for Claude Code and `AGENTS.md` for Codex. You fix a rule in one, forget the other, and a week later the two tools disagree about how to run the tests. Rules sync keeps one source, `.relaybook/rules.md`, and copies it into each tool's file as a block between markers. Nothing outside the markers is touched.

It reads and writes files in your project and in Relaybook's data folder. It starts no git process, calls no network and adds no MCP tool.

## Set it up

Run `init` in the project. It writes the source file and leaves the tool files alone.

```
$ relaybook rules init
Created <repo>\.relaybook\rules.md.
Tools: claude-code, codex. No tool file was touched.
Write the rules in it, then run `relaybook rules sync` to see what would change.
```

The root is the first folder upward from where you run it that has a `.git` entry. If there is none, it's the current folder. The other commands walk up from where you run them and stop after the first folder with a `.git` entry, so a rules file in a parent of a nested repository isn't used by accident. Relaybook's own data folder (`~/.relaybook` or `RELAYBOOK_HOME`) is never taken for a project's `.relaybook`, so running a command in a folder with no git above it can't pick it up, and `init` refuses to put a source there.

Write the rules in `.relaybook/rules.md`, then run `sync` with no options. It shows what would change and writes nothing.

```
$ relaybook rules sync
Rules in <repo> (.relaybook/rules.md)
  claude-code  CLAUDE.md: no managed block yet; one would be added at the end

        Prefer small commits.
      +
      + <!-- relaybook:start (managed, edit .relaybook/rules.md instead) -->
      + <!-- relaybook:hash sha256:30ee330c1c94b5d98b981a63d55462b8495abf14e012091f848874e2f075be96 -->
      + # Project rules
      +
      + Run `npm test` before every commit.
      + Use TypeScript strict mode.
      + <!-- relaybook:end -->
  codex        AGENTS.md: missing; it would be created
      + <!-- relaybook:start (managed, edit .relaybook/rules.md instead) -->
      + <!-- relaybook:hash sha256:30ee330c1c94b5d98b981a63d55462b8495abf14e012091f848874e2f075be96 -->
      + # Project rules
      +
      + Run `npm test` before every commit.
      + Use TypeScript strict mode.
      + <!-- relaybook:end -->

Nothing was written. Add --write to make these changes.
```

`sync --write` makes those changes. In this run `CLAUDE.md` already had a line of its own, and it stayed exactly as it was, with the block added after it.

## The source file

`.relaybook/rules.md` is Markdown. It can start with a byte order mark and then a front matter block with one key, `targets`:

```
---
targets: [claude-code, codex]
---
# Project rules

Run `npm test` before every commit.
```

`targets` is a list, either inline (`[a, b]`) or one `- id` per line. The ids are `claude-code` (`CLAUDE.md`) and `codex` (`AGENTS.md`), both in the project root. An unknown key, an unknown id, a repeated id or an empty list is an error.

With a `targets` list, each tool in it is enabled, and `sync --write` creates its file if it's missing. Without one, a tool is enabled only when its file already exists as a regular file, and nothing is created. `init` always writes the list.

To send a section to one tool only, wrap it in these lines. They have to be outside a code fence and can't be nested:

```
<!-- relaybook:only codex -->
Text only AGENTS.md gets.
<!-- relaybook:end-only -->
```

Relaybook refuses a source that is over 256 KiB, isn't valid UTF-8, holds a NUL, an escape character or another control character other than tab and line breaks, or holds a bidirectional control character (that includes the left-to-right and right-to-left marks). It also refuses a line with `relaybook:start`, `relaybook:end` or `relaybook:hash` in it, in any letter case, a line that starts like a Relaybook comment but isn't a tool section line, even in a code block, and a rendered body that leaves a code fence open. Each error names the line and column.

The source is scanned for secrets with the same rules that mask stored data. A hit is a warning with the rule and the line number; the match itself is never printed, and the file isn't changed. Rules sync copies the text as written, so a secret in the source ends up in the tool files too, and Claude Code and Codex read those files into their conversations and send them to their model providers. Take it out.

```
Warning: line 4 of .relaybook/rules.md looks like it holds a secret (rule anthropic-key). Relaybook did not change the file; it is copied into the tool files as written.
```

## The managed block

This is what `CLAUDE.md` looks like after the first sync:

```
# Notes for Claude

Prefer small commits.

<!-- relaybook:start (managed, edit .relaybook/rules.md instead) -->
<!-- relaybook:hash sha256:30ee330c1c94b5d98b981a63d55462b8495abf14e012091f848874e2f075be96 -->
# Project rules

Run `npm test` before every commit.
Use TypeScript strict mode.
<!-- relaybook:end -->
```

The hash is the SHA-256 of the text between the hash line and the end marker, with LF line endings. There is no other state: no manifest and no database. The file carries its own baseline, so a fresh clone, a `git pull` or a branch switch is classified correctly with nothing else to restore.

When a block exists, only the bytes from the start marker line to the end marker line are replaced. When it doesn't, the original bytes stay as an exact prefix, and the block goes after them with one blank line. A new file is the block alone. A file that uses CRLF gets a CRLF block, and a CRLF checkout of a synced file still counts as in sync.

## What each state means

| State         | What it means                                                           | `sync --write`           |
| ------------- | ----------------------------------------------------------------------- | ------------------------ |
| `in-sync`     | The block is the render of the source and its hash line is right.       | Nothing.                 |
| `create`      | The tool is listed in `targets` and its file doesn't exist.             | Creates it.              |
| `append`      | The file has no block.                                                  | Adds one at the end.     |
| `stale`       | The block is untouched, but the source has changed since it was synced. | Replaces the block.      |
| `hand-edited` | Someone changed the text between the markers.                           | Refused; `--force` only. |
| `malformed`   | The markers can't be trusted.                                           | Always refused.          |

Relaybook looks for the markers as whole lines, ignoring a trailing carriage return and a leading byte order mark. Outside the block it follows Markdown code fences, so a fenced example of the markers in your own notes isn't mistaken for a block. Inside the block, the first end marker line ends it, whatever fences are in between. The block is refused as `malformed` when:

- there are two starts, a start without an end, or an end before any start;
- the hash line isn't the line right after the start, or isn't well formed;
- the block holds a git conflict line;
- the block holds a second start marker, a second hash line or any other line that looks like a Relaybook marker (a tool section line in a fenced example is fine), or leaves a code fence open. A block Relaybook wrote never does, so this means the end marker was deleted or retyped and the next end marker belongs to something else. Without this check, a forced sync would replace your own text between the two;
- a line outside a fence begins `<!-- relaybook:` (any case or spacing) but isn't an exact marker;
- an exact marker line exists anywhere in the file, but no live block was found. That is what an unclosed code fence above the block looks like, and it's refused so that a second block is never added;
- a code fence after the block is never closed and holds a marker line. A fenced example of the markers is fine when the fence closes.

A tool file over 1 MiB, one that isn't valid UTF-8 or one with a NUL is refused as well. So is a file whose name differs from the expected one only by case (`claude.md`): the fix line says to rename it.

A tool that isn't enabled but holds a block gets a warning in `diff`, `check` and `doctor`, and is never touched.

## Hand edits

If someone edits inside the markers, the next `sync --write` refuses to overwrite it. `check` and `diff` show the edit:

```
$ relaybook rules check
DRIFT CLAUDE.md: edited by hand inside the markers
      Fix: Keep the edit with `relaybook rules diff --pull claude-code`, or discard it with `relaybook rules sync --write --force --target claude-code` (a backup is kept).
ok    AGENTS.md: in sync
Fix: run `relaybook rules sync` to see each file, then follow the fix line above.

$ relaybook rules diff
Rules in <repo> (.relaybook/rules.md)
  "-" is text only in the tool file, "+" is text from the source.
  claude-code  CLAUDE.md: edited by hand inside the markers

        Run `npm test` before every commit.
      + Use TypeScript strict mode.
      - Use TypeScript strict mode and no any.
  codex        AGENTS.md: in sync
```

To keep the edit, pull it back into the source. Without `--write` it shows the change:

```
$ relaybook rules diff --pull claude-code --write
Take the text of CLAUDE.md back into .relaybook/rules.md

        Run `npm test` before every commit.
      + Use TypeScript strict mode and no any.
      - Use TypeScript strict mode.

Updated .relaybook/rules.md. Run `relaybook rules sync --write` to bring the tool files in line.
```

That leaves the other tool's file stale, and `sync --write` brings it in line:

```
$ relaybook rules check
DRIFT CLAUDE.md: managed block is out of date; it would be updated
DRIFT AGENTS.md: managed block is out of date; it would be updated
Fix: run `relaybook rules sync --write`.
```

A pull-back is refused when the source uses `only` sections (Relaybook can't tell which section the edit belongs to), when the block is missing or malformed, and when the source has changed since that tool's last sync. `--force` overrides the last one, and the output names the backup of `rules.md`. It also fails if the pulled text wouldn't pass the source checks above. To discard the hand edit instead, `sync --write --force --target <id>` replaces the block and keeps a backup of the file. Only the five newest of those backups per project are kept.

`--force` resolves `hand-edited` only. It never overrides `malformed`.

## What a write does

`sync --write` and `diff --pull --write` take a lock in the data folder (`rules-sync/.lock`, never the lock that `sync` for sessions uses), then plan again under it, so a file that changed since you looked is planned from what it is now. A busy lock gives exit code 3 after waiting two seconds.

For each file to change, it copies the file to a backup in the data folder, verifies the copy by hash, and records what it is about to do in a small intent file. It then writes each file through a check that reads the file again and compares its hash just before the rename. That narrows the window for a change by someone else; it isn't an atomic compare-and-swap. If a write fails, the files already written are put back in reverse order, and the intent file and the backups are removed. If a put-back fails too, Relaybook leaves a `failed` record with the backups, and `doctor` reports a failure until you've dealt with it.

On success the backups are deleted, so a normal sync leaves nothing behind. A second `--write` with nothing to do writes no file and makes no backup. A target that can't be written (a malformed one, say) doesn't stop the others:

```
$ relaybook rules sync --write
Rules in <repo> (.relaybook/rules.md)
  claude-code  CLAUDE.md: can't be read safely: A managed block starts here but never ends. (line 2)
    Fix: Fix CLAUDE.md by hand, or remove the Relaybook markers from it.
  codex        AGENTS.md: created
      + <!-- relaybook:start (managed, edit .relaybook/rules.md instead) -->
      + <!-- relaybook:hash sha256:5019d58707ada5af098cde4bdf06a4fc856b01d3e6fa57073afcc77dc47ddad9 -->
      + Be brief.
      + Only for Codex.
      + <!-- relaybook:end -->

Updated 1 file(s).
```

That run exits with code 4, because one tool is still not in step.

Relaybook refuses to write through a link or junction at `.relaybook`, a tool file or a folder in the path, to a dangling link, or to a path whose real location is outside the project root. A tool file that is a folder is refused too.

## Checking in a hook or in CI

`rules check` only reads. It takes no lock, starts no git process and creates nothing in the data folder, so it's cheap enough for a hook. It exits 0 when every enabled tool is `in-sync`, 4 when any is not (including a file that `targets` lists but that doesn't exist), 1 when the source is missing or invalid or a path isn't safe, and 2 for bad arguments.

```
$ relaybook rules check
ok    CLAUDE.md: in sync
ok    AGENTS.md: in sync
```

`--json` prints the same result for a program:

```json
{
  "action": "check",
  "ok": true,
  "root": "/path/to/project",
  "source": ".relaybook/rules.md",
  "targets": [
    { "id": "claude-code", "file": "CLAUDE.md", "state": "in-sync", "reason": null },
    { "id": "codex", "file": "AGENTS.md", "state": "in-sync", "reason": null }
  ],
  "warnings": []
}
```

(The real output is indented one field per line, and `root` is the project's real path.)

In CI, run `relaybook rules check` as a step. A CI checkout has no unstaged files, so that is all it needs. If a tool file is git-ignored it won't be there, and `check` says so: commit the file, or take the tool out of `targets`.

### As a git pre-commit hook

`check` reads the working tree, but a commit takes the index. A hook that only ran `check` would pass when you had synced the files and forgotten to stage them. This hook also fails when a rules file has unstaged changes or is new and untracked. It calls your own `git`, so it works the way git does inside `git commit -a` and `git commit <path>`.

Save this as `.git/hooks/pre-commit` and make it executable:

```sh
#!/bin/sh
relaybook rules check || exit 1
paths=".relaybook/rules.md CLAUDE.md AGENTS.md"
git diff --quiet -- $paths || { echo "Stage the rules files: git add $paths"; exit 1; }
new=$(git ls-files --others --exclude-standard -- $paths)
[ -z "$new" ] || { echo "Add the new rules files: git add $new"; exit 1; }
```

With a hook manager such as Husky or lefthook, put the last four lines in its pre-commit file and leave out the `#!/bin/sh` line. If you enabled only one tool, drop the other file from `paths`.

The hook needs `relaybook` and `git` on `PATH`. If `relaybook` isn't found, the shell reports that and the commit is refused, which is the safe direction for a check.

## Doctor

`relaybook doctor` has two rules checks. `rules` looks at the project you're in: it passes when there's no source here or every enabled tool is in sync, warns (`relaybook rules sync --write`) on drift or a stale block in a tool that isn't enabled, and fails on a malformed block or an invalid source. Like every `doctor` line, what these two print is masked and has control characters removed, in the plain and the `--json` output, because they quote your files. `rules writes` fails when the data folder holds a `failed` record or an intent file left by an interrupted write, and lists each with the command to copy its backup back.

## Limits

- Two tools: Claude Code (`CLAUDE.md`) and Codex (`AGENTS.md`), both in the project root. Other tools' files (`GEMINI.md`, Copilot's, Cursor's, Windsurf's) aren't supported yet.
- Nested rules files, such as a `CLAUDE.md` in a subfolder, aren't looked at.
- It never merges two files that drifted apart. You pull one back by hand, one tool at a time.
- A pull-back can't be used when the source has `only` sections.
- The checked write narrows the race with another program writing the same file. An editor that saves in the instant between the check and the rename can still lose.
- The secret scan finds what the masking rules find, and no more. See [privacy.md](privacy.md).
- Rules sync doesn't install or edit a git hook for you. The snippet above is yours to add.
