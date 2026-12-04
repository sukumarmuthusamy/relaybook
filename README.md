<p align="center"><img src="docs/assets/banner.svg" width="100%" alt="Relaybook: switch between Claude Code and Codex without starting the session over. Local, masked, no telemetry."></p>

<p align="center">
<img src="docs/assets/badge-license.svg" alt="Licence: Apache-2.0">
<img src="docs/assets/badge-node.svg" alt="Node 24.15 or later">
<img src="docs/assets/badge-tools.svg" alt="Tools: Claude Code and Codex">
<img src="docs/assets/badge-data.svg" alt="Data: stays on your machine">
<img src="docs/assets/badge-telemetry.svg" alt="Telemetry: none">
<img src="docs/assets/badge-npm.svg" alt="npm: 0.1.0">
</p>

<p align="center">
<a href="#quick-start">Quick start</a> ·
<a href="#see-it-in-action">Demo</a> ·
<a href="#workflows">Workflows</a> ·
<a href="#privacy-and-security">Privacy</a> ·
<a href="#limits">Limits</a> ·
<a href="#commands">Commands</a> ·
<a href="#documentation">Docs</a>
</p>

Relaybook keeps a local, masked record of your Claude Code and Codex sessions, so the next session, in either tool, can pick up where the last one stopped.

It reads the transcripts both tools already write, keeps what matters in a search index on your machine, and hands the next tool a short note: what was asked, which files changed, how the last test went, what's uncommitted. It also gets a second tool to review your branch and carries the findings back to the session that will fix them, and it keeps `CLAUDE.md` and `AGENTS.md` in step from one rules file.

**Status:** 0.1.0, the first release, is on npm: `npm install -g relaybook`. [Limits](#limits) lists what it doesn't cover yet.

## Why it exists

You hit the usage limit halfway through a change, open Codex in the same folder, and it knows nothing about what you were doing. You paste what you remember. It asks questions you already answered an hour ago. Then it runs the test that failed last time and finds out the same thing again.

Here is what the next tool has to go on, without Relaybook and with it. Both are real output from the demo project in the recording below, where the sessions themselves are synthetic:

**Without Relaybook**, the next tool can see that three files changed, but not why, what was asked, or how the last test went:

```
$ git status --short
 M src/server.js
?? src/rate-limit.js
?? test/rate-limit.test.js
```

**With Relaybook**, it starts with this:

```
$ relaybook handoff
Source: claude-code session 7c1f4e2a-93b5-4d8e-a6f1-2b9e0d5c8a47, branch add-rate-limit
Last activity: 2026-12-03 20:51 UTC (16 min ago), stopped; the only session in this project
Stop reason: last turn ended normally (Stop hook), then the session ended (reason: other)
First ask: Add rate limiting to POST /login: at most 5 attempts a minute from one IP address. The 6th should get a 429 with a Retry-After header. Add tests.
Latest ask: Before you fix that: keep the counter in the staging Redis so it is shared between instances. REDIS_URL=redis://cache:[masked:url-password]@staging-cache.internal:6379/0
Last test: npm test, failed (exit 1), 2026-12-03 20:41 UTC
Uncommitted files (3): src/server.js [M], src/rate-limit.js [??], test/rate-limit.test.js [??]
Files edited (3): test/rate-limit.test.js, src/server.js x2, src/rate-limit.js
```

The Redis password in the latest ask was masked before Relaybook wrote anything. The stop reason is there because a hook recorded it; Relaybook never guesses a limit or an error from silence, and a session that was killed says `unknown`.

## See it in action

<a href="docs/assets/demo-handoff.mp4"><img src="docs/assets/demo-handoff.gif" width="100%" alt="A terminal in a demo project, shop-api. git status shows three changed files. relaybook handoff prints what the stopped Claude Code session was asked, with a Redis password masked, its failed npm test, and its uncommitted and edited files. After a synthetic Codex session fixes the code and commits, relaybook file src/server.js lists edits from both tools, and relaybook search retry-after finds prompts from both."></a>

<sub>Synthetic Claude Code and Codex sessions; every line Relaybook prints is real output from the installed 0.1.0 package. 48 seconds. [MP4 version](docs/assets/demo-handoff.mp4). [How the media were made](#how-the-media-were-made).</sub>

In the recording, a Claude Code session started adding a rate limit to a small Node HTTP service and stopped with a failing test. A Codex session picks it up from the handoff, finishes the change and commits. Both sessions are transcripts written by a script; Relaybook reads them the same way it reads real ones. Later, `relaybook file` and `relaybook search` find the work of both sessions in one place.

## How it works

<p align="center"><img src="docs/assets/how-it-works.svg" width="100%" alt="Claude Code and Codex write transcripts. Relaybook reads the new lines, masks secrets, writes a journal, and indexes it in SQLite. From there it gives a handoff to the next session, search and file history, a review loop between the tools, and one rules file copied into CLAUDE.md and AGENTS.md."></p>

1. Claude Code and Codex write a transcript of every session to their own folders. Relaybook only reads them.
2. `relaybook sync`, and the hooks when a session stops, read the lines added since the last run, mask secrets, and append the result to a journal in `~/.relaybook`.
3. A SQLite full-text index is built from the journal. It can be rebuilt from the journal at any time.
4. The session-start hook, the MCP server and the command line read the index and hand back a packet, a search result or a review.

No model runs inside Relaybook, and it makes no network requests of its own. [docs/architecture.md](docs/architecture.md) has the packages and the data flow.

## Features

<table>
<tr>
<td width="50%" valign="top"><img src="docs/assets/icon-handoff.svg" width="40" height="40" alt=""><br><b>Handoff</b><br>A short packet for the next session: the first and latest ask, how it stopped, the last test, uncommitted and edited files. It refuses to guess when two sessions are close in time.</td>
<td width="50%" valign="top"><img src="docs/assets/icon-search.svg" width="40" height="40" alt=""><br><b>Search and file history</b><br>Keyword search over every past prompt and what followed it, in either tool, and the past edits of one file. Over the command line and MCP.</td>
</tr>
<tr>
<td valign="top"><img src="docs/assets/icon-review.svg" width="40" height="40" alt=""><br><b>Review loop</b><br>One tool reviews the other's branch. The findings go to a log, and the builder's next session starts with the open ones.</td>
<td valign="top"><img src="docs/assets/icon-rules.svg" width="40" height="40" alt=""><br><b>Rules sync</b><br>One rules file, copied into <code>CLAUDE.md</code> and <code>AGENTS.md</code> between markers. A read-only check fails on drift.</td>
</tr>
<tr>
<td valign="top"><img src="docs/assets/icon-mask.svg" width="40" height="40" alt=""><br><b>Masking</b><br>41 rules and an entropy check run on session text before it's stored or handed on. Tool output is never stored, only a one-line summary and the exit code.</td>
<td valign="top"><img src="docs/assets/icon-doctor.svg" width="40" height="40" alt=""><br><b>Doctor</b><br>Checks SQLite, the index, permissions, both connections and the rules, and prints a fix line for each problem.</td>
</tr>
</table>

## Quick start

You need Node 24.15.0 or later and npm. Git is optional, but the handoff's file and commit lines and the review loop use it. There are no native modules.

```bash
npm install -g relaybook
relaybook --version
```

Install it globally rather than running it with `npx`. `connect` writes the paths of the installed files into your project's tool settings, and the folder `npx` installs into is temporary, so `connect --write` refuses to run from it, or from `pnpm dlx`, `yarn dlx` or `bunx`.

### From a checkout

To build the same package from the source instead:

```bash
git clone https://github.com/sukumarmuthusamy/relaybook.git
cd relaybook
npm ci
node scripts/pack-release.ts
npm install -g dist/release/relaybook-0.1.0.tgz
relaybook --version
```

`scripts/pack-release.ts` builds the same package that's on npm, from the source, and prints the path of the `.tgz` file. With `--out <folder>` it writes somewhere other than `dist/release/`. The folder must be new, empty, or one the script wrote before, and in that one it replaces only its own `package/` folder and `relaybook-*.tgz` files.

### Connect Claude Code

This adds the MCP server and the session hooks to the project's `.mcp.json` and `.claude/settings.local.json`. Run it first without `--write`: it prints what it would change and writes nothing.

```bash
cd ~/code/my-project
relaybook connect claude-code
relaybook connect claude-code --write
relaybook sync
```

### Connect Codex

This writes `.codex/hooks.json` and prints a TOML table for the MCP server, which you add to `.codex/config.toml` yourself. Codex only runs a project's hooks after you trust the project and review the hooks once in its terminal UI.

```bash
relaybook connect codex --write
relaybook sync
```

Both commands keep a backup of every file they change, and `relaybook disconnect <tool> --write` puts things back.

The hooks and the MCP entry name the installed files by their absolute paths: `dist/bin.js` and `dist/hooks/hook.js` in the package. Run `connect` again after anything that moves them. Version managers such as nvm, fnm, mise and Volta give each Node version its own global packages, so switching Node moves them, and so does moving a checkout. pnpm keeps each version of a package in its own folder, so with pnpm, run `connect` again after an upgrade too. Before `npm uninstall -g relaybook`, run `relaybook disconnect <tool> --write` in each connected project; otherwise the tools' hooks fail until you take the entries out. `relaybook doctor` reports entries whose files are gone.

The full steps, and what was and wasn't tested, are in [install/claude-code.md](docs/install/claude-code.md) and [install/codex.md](docs/install/codex.md).

### Run a build in place

To work on Relaybook itself, `npm run build` builds the packages where they are. That doesn't put a `relaybook` command on your `PATH`: you run the built file, `packages/cli/dist/bin.js`, with Node, from inside the project you want to use it in. Save its full path while you're still in the checkout, then go to your project.

<details>
<summary>bash and PowerShell</summary>

In bash or zsh:

```bash
relaybook_bin="$PWD/packages/cli/dist/bin.js"
cd ~/code/my-project
node "$relaybook_bin" --version
relaybook() { node "$relaybook_bin" "$@"; }
```

In PowerShell:

```powershell
$relaybookBin = "$PWD\packages\cli\dist\bin.js"
cd C:\code\my-project
node "$relaybookBin" --version
function relaybook { node "$relaybookBin" @args }
```

`~/code/my-project` and `C:\code\my-project` stand for your own project. The variable and the function last as long as that shell. To keep the function, put it in your shell profile with the full path written in place of the variable, inside the quotes, so a path with a space in it still works. From a build, `relaybook ...` in this README and in the docs stands for `node <checkout>/packages/cli/dist/bin.js ...`.

</details>

## Workflows

### Pick up in the other tool

When a new session starts, the session-start hook prints a packet about the last session in the project, whichever tool ran it. The tool puts it in front of the model, fenced and labelled as past records rather than instructions. Here it's Codex's hook, run with the JSON Codex sends at startup:

<p><img src="docs/assets/still-codex-session-start.svg" width="100%" alt="Terminal output. Codex's session-start hook prints a fenced packet about the Claude Code session that stopped: its first and latest ask, with the Redis password masked as [masked:url-password], the failed npm test, three uncommitted files and three edited files."></p>

A packet also reaches a tool in two other ways: `relaybook handoff --copy` puts it on the clipboard for any tool, and the MCP tool `relay_handoff` returns it when a model asks. When two sessions in the project are within 15 minutes of each other, or more than one may still be running, `relaybook handoff` prints no packet and lists them instead; `relaybook handoff --list` shows that list any time, and `--session <id>` picks one. [docs/handoff.md](docs/handoff.md) covers what's in a packet and how the session is chosen.

### Find past work

`relaybook sync` reads only the transcript lines added since the last run. The Stop hook starts one in the background, so it's usually up to date. `relaybook search` finds past prompts and what followed them, in this project or in all of them with `--all`; `--tool`, `--since` and `--asof` narrow it. `relaybook file` lists the past edits of one file, from either tool:

```
$ relaybook file src/server.js
3 edits of src/server.js in 2 sessions, newest first:
  2026-12-03 21:06  codex  019a3f6e  edit  /tmp/dev/shop-api/src/server.js  ref 6923074ff5f4796c464af92a988c6177
  2026-12-03 20:40  claude-code  7c1f4e2a  edit  /tmp/dev/shop-api/src/server.js  ref af257ed065053eec0aa158ac0774cc5d
  2026-12-03 20:39  claude-code  7c1f4e2a  edit  /tmp/dev/shop-api/src/server.js  ref af257ed065053eec0aa158ac0774cc5d
```

Each `ref` opens the full prompt and what followed it with the MCP tool `relay_read`. A model can search the same way with `relay_search` and `relay_file`. Search is keyword search, with no stemming and no embeddings, so it needs no model and no download.

### Get a second opinion

You finish a change in one tool and want the other to look at it before it merges. The tool that wrote the change is the builder; the other is the reviewer.

1. On the branch to review, `relaybook review request` writes a brief and records the request.
2. The reviewer reads the brief, from the path Relaybook printed or through the MCP tool `relay_review_status`.
3. The reviewer files findings with the MCP tool `relay_review_submit`, or you save them as JSON and run `relaybook review import`.
4. The builder's next session starts with the findings that are still open.
5. You close each one with `relaybook review resolve` or `relaybook review dismiss`. Only the command line can close a finding; no MCP tool can.

<a href="docs/assets/demo-review.mp4"><img src="docs/assets/demo-review.gif" width="100%" alt="A terminal in the demo project. relaybook review request asks Claude Code to review the Codex branch and writes a brief. Two findings are imported from JSON and relaybook review show lists them as open. Codex's next session-start hook prints the packet with both open findings. After a fix is committed, one finding is resolved with the commit and the other dismissed with a reason, and review show lists 0 open, 1 resolved, 1 dismissed."></a>

<sub>Synthetic sessions and findings; real output from Relaybook 0.1.0. 65 seconds. [MP4 version](docs/assets/demo-review.mp4).</sub>

<details>
<summary>The builder's next session, with the open findings</summary>

<p><img src="docs/assets/still-review-next-session.svg" width="100%" alt="Terminal output. Codex's session-start hook prints a packet about the last Codex session, with its passing npm test, followed by two open review findings: a medium one on src/rate-limit.js line 3 and a low one on src/server.js line 8."></p>

</details>

The brief is a file in your repository under `.relaybook/local/`, and Relaybook writes it only after git confirms the path is ignored. The findings are lines in a log in the data folder. The reviewing tool reads the brief into its own conversation, so its model provider sees what the brief quotes. The reviewer's name is whatever the other tool called itself, so Relaybook labels it self-reported. [docs/review-loop.md](docs/review-loop.md) has the limits and the protections.

### Keep the rules in step

You fix a rule in `CLAUDE.md`, forget `AGENTS.md`, and a week later the two tools disagree about how to run the tests. Rules sync keeps one source file, `.relaybook/rules.md`, and copies it into each tool's file as a block between markers. Nothing outside the markers is touched. `relaybook rules init` creates the source file, and `relaybook rules sync` shows what it would change:

<p><img src="docs/assets/still-rules-preview.svg" width="100%" alt="Terminal output. relaybook rules sync shows that CLAUDE.md would get a managed block added after its own notes and that AGENTS.md would be created, each with the same three project rules between relaybook markers, and says nothing was written until --write is added."></p>

It writes only with `--write`, and refuses to overwrite a block someone edited by hand unless you pass `--force`. `relaybook rules check` reads and never writes, takes no lock and starts no git process, so it works in a pre-commit hook. It exits 4 on drift:

<p><img src="docs/assets/still-rules-drift.svg" width="100%" alt="Terminal output. relaybook rules check reports both files in sync. After AGENTS.md is edited by hand with sed, the check reports DRIFT for AGENTS.md, prints the commands that keep or discard the edit, and exits with code 4."></p>

`relaybook rules diff --pull <tool> --write` takes a hand edit back into the source file instead. Rules sync covers `CLAUDE.md` and `AGENTS.md` only, and the text goes into them as written, unmasked. See [docs/rules-sync.md](docs/rules-sync.md) for the format, the states and the pre-commit snippet.

### Check the setup

`relaybook doctor` checks Node, SQLite, the data folder's permissions, the journal and index, the hooks and both connections, and prints a fix line for each problem. Here it caught the hand edit from the step above:

<p><img src="docs/assets/still-doctor.svg" width="100%" alt="Terminal output. relaybook doctor reports ok for Node 24.22.3, SQLite 3.54.1 with FTS5, permissions, the lock, reviews, the journal, cursors, the index, the spool, hooks, connect backups and both connections, and a warning that AGENTS.md was edited by hand, with the fix."></p>

`relaybook status` shows what's stored, the last sync and recent errors. And this is where the password from the first session ended up: once in Claude Code's own transcript, which Relaybook only reads, and nowhere in Relaybook's data folder, which on Linux and macOS is readable by you only:

<p><img src="docs/assets/still-masking.svg" width="100%" alt="Terminal output. grep finds the pasted Redis password once in Claude Code's transcript and in no file under ~/.relaybook. The handoff shows it as [masked:url-password]. The data folder and journal are drwx------ and the index is -rw-------."></p>

## Supported tools and platforms

|                            | Linux         | macOS         | Windows                                 |
| -------------------------- | ------------- | ------------- | --------------------------------------- |
| Test suite, Node 24 and 26 | CI            | CI            | CI                                      |
| Test suite, Node 24.15.0   | CI            |               | CI                                      |
| Package install with npm   | CI, 14 checks | CI, 14 checks | CI, 14 checks                           |
| Hook and search benchmarks | CI, gated     | CI, reported  | CI, hooks gated                         |
| Real Claude Code sessions  | not tested    | not tested    | checked, `claude-code 2.1.318`          |
| Real Codex sessions        | not tested    | not tested    | checked, `codex-cli 0.169.0-alpha.11.1` |

The package-install checks run the packed `.tgz` the way a user would: `npm install -g` into a prefix with a space in its path, `connect`, the MCP server from `.mcp.json`, all seven hooks, sync and search, rules, doctor, a removed install, `npx`, `disconnect` and a reinstall. CI runs them on Linux x64, macOS arm64 and Windows x64. On Linux and macOS, Relaybook's own integration with the real Claude Code and Codex hasn't been tried: the transcripts it reads there come from fixtures in each tool's format.

Not supported in 0.1.0: Cursor, Gemini CLI, GitHub Copilot and other tools, the Codex desktop app, and installs with pnpm, yarn or bun, which weren't tested.

## Privacy and security

Relaybook keeps what it stores on your machine. It makes no network requests of its own and sends no telemetry. The journal, the index, the review log and the logs live in one folder, `~/.relaybook` or whatever `RELAYBOOK_HOME` names. Your tools' own folders, `~/.claude` and `~/.codex`, are only read. On Linux and macOS, Relaybook creates that folder owner-only, `0700`, and its files `0600`, and `relaybook doctor` reports anything in it that another account can read. Opening the index and running a sync also close the index, spool and `connect` files an earlier build left open. They leave alone links, files owned by another account, and files with a second hard link, whose mode is shared with a file elsewhere; doctor keeps reporting those for you to fix. On Windows, access comes from the folder's ACL.

**What reaches a model provider.** What Relaybook hands to a coding tool is a different matter. A packet from the session-start hook, a result from an MCP tool, a review brief, or a packet you paste from the clipboard becomes part of that tool's conversation, and Claude Code and Codex send their conversations to their model provider. From there the text is handled under that tool's and provider's terms, not by Relaybook. It's masked before it's handed over, with the gaps below. [docs/privacy.md](docs/privacy.md#what-leaves-your-machine) lists each route.

**What isn't masked.** Rules sync copies `.relaybook/rules.md` into `CLAUDE.md` and `AGENTS.md` as written, and both tools read those files into their conversations, so whatever the rules file holds reaches their providers unmasked. The backups that `connect` and `rules sync --write` keep in the data folder are copies of your project files, not masked records, so they hold whatever those files held.

**Masking.** Text from your sessions is masked before Relaybook writes it to the journal, the index, its logs, the review log or a brief, and before it's printed, copied or handed to a tool. Copies of your own files, above, are the exception. There are 41 rules for provider keys, tokens, private keys, headers and passwords in URLs and command lines, an entropy check for random-looking values next to a secret-looking name, and a way to add your own patterns. A secret becomes `[masked:github-token]`, or whichever rule matched. Tool output is never stored, only a one-line summary and the exit code. On the masking corpus, a generated set of secrets in realistic surroundings and look-alikes that must be left alone, the rules catch 399 of 399 and change 0 of 408 look-alikes. The corpus is ours, so it measures the rules against what we thought to write.

**What masking misses.** Masking works on shapes. A password typed into a sentence has no shape and isn't masked. An unquoted value that starts with `[`, such as `password=[x]pw99`, isn't masked either, because `[` ends an unquoted value so that code like `tokens=[a, b]` isn't taken for a secret. If you paste secrets into prompts, treat the data folder as holding secrets.

**Stored text reaching a model.** Some of what's stored came from places you don't control: a web page, a README, an issue. Relaybook fences it, labels it as data and replaces any copy of the fence inside it. That lowers the risk of a stored prompt passing as an instruction. A model can still choose to follow text it was told is data, so it doesn't remove it.

Nobody outside the project has reviewed the code or the [threat model](docs/threat-model.md). [docs/privacy.md](docs/privacy.md) says what's stored and what isn't. Report security problems as [SECURITY.md](SECURITY.md) describes.

## Testing and benchmarks

Every number here comes from a command in the repository and a CI run on GitHub's hosted runners. [docs/benchmarks.md](docs/benchmarks.md) has the commands, the machines and every row.

| What                               | Result                                                                                                | Where it's from                      |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------- | ------------------------------------ |
| Test suite                         | 1,802 passed and 31 skipped on Linux and macOS; 1,783 passed and 50 skipped on Windows                | CI run 47089019365, commit `37cfd67` |
| Coverage                           | 93.2% of statements, 85.3% of branches                                                                | same run                             |
| Package install checks             | 14 of 14 on Linux x64, macOS arm64 and Windows x64, Node 24.22.3, npm 11.19.1                         | same run                             |
| Masking corpus                     | 399 of 399 secrets caught, 0 of 408 look-alikes changed                                               | every CI run                         |
| Session-start hook, 1,000 sessions | p95 adds 50 to 63 ms to a bare Node start on Linux, 110 to 116 ms on Windows                          | CI run 47089019365                   |
| Stop and SessionEnd hooks          | p95 adds under 5 ms on Linux; on Windows they came in under the bare Node p95                         | same run                             |
| Search, 200,000 events             | 3.0 ms p50, 5.4 ms p95 on Linux                                                                       | same run                             |
| Rebuild, 200,000 events            | 10.1 s on Linux                                                                                       | same run                             |
| Search, 2,000,000 events           | 10.3 ms p50, 28.9 ms p95 on Linux                                                                     | CI run 46945558638, commit `f9d1fd0` |
| Rebuild, 2,000,000 events          | 156 s on Linux, 72 s on macOS, 246 s on Windows (over the 180 s budget, which is gated on Linux only) | same run                             |

The full-size run is from 2026-12-02 and predates the change that made the data folder owner-only on Linux and macOS, which touches sync and the opening of the index. It hasn't been run again since. The smaller benchmark on every pull request has, and met every budget. The store sizes differ, and the runners may have, so the two sets can't be compared row by row. Run them yourself with:

```bash
npm ci && npm run build
npm run bench -- --out bench/results/local/full.json
node --conditions=source bench/hooks.ts --sessions 1000 --out bench/results/local/hooks.json
npx vitest run packages/core/src/mask/corpus.test.ts
```

The full benchmark takes several minutes and about 2.5 GB of temp space.

## Limits

- Only Claude Code and Codex. Their file formats were checked against `claude-code 2.1.318` and `codex-cli 0.169.0-alpha.11.1` on Windows. A newer version may change a format, and `relaybook sync` counts what it can't read instead of failing.
- CI runs the test suite, the package install and the benchmarks on Linux, Windows and macOS. The integrations with real Claude Code and Codex sessions were checked on Windows only.
- Installing with pnpm, yarn or bun wasn't tested.
- The Codex desktop app wasn't tested, and Codex's hooks need a trusted project and a one-time review in its terminal UI.
- A handoff lists what happened. It doesn't summarize, it doesn't say what to do next, and it can't list dead ends or open questions, because nothing extracts them yet.
- A session that was killed has no stop record, and its packet says so.
- Search is keyword search without stemming: `parse` doesn't find `parser`.
- The masking gaps above. Rules text and config backups aren't masked.
- Nobody outside the project has reviewed the threat model.
- Rebuilding the index of a 2,000,000-event store took about four minutes on a 2-core Windows runner, over the three-minute budget that's enforced on Linux, and that run predates the permissions change.
- There's no benchmark yet that shows whether a handoff helps a model answer better.

## FAQ

<details>
<summary><b>Can I install it from npm?</b></summary>

Yes: `npm install -g relaybook`, globally rather than with `npx` ([Quick start](#quick-start) says why). 0.1.0 was published by hand, without npm provenance. Its [GitHub release](https://github.com/sukumarmuthusamy/relaybook/releases/tag/v0.1.0) carries the same tarball and its SHA-256, so you can compare the two.

</details>

<details>
<summary><b>Does Relaybook call a model or need an API key?</b></summary>

No. It reads files, masks text, writes a journal and a SQLite index, and prints or serves what it finds. Search is keyword search, so there's no embedding model and nothing to download. The demos on this page ran no model either.

</details>

<details>
<summary><b>Does anything leave my machine?</b></summary>

Relaybook makes no network requests. What it hands to Claude Code or Codex, a packet, a search result or a review brief, becomes part of that tool's conversation, and the tool sends it to its provider. It's masked first. Rules text isn't. [Privacy and security](#privacy-and-security) has the details.

</details>

<details>
<summary><b>What if a hook fails?</b></summary>

The hooks exit 0 and print nothing on any error, and their own timer ends them within 2 seconds, so a failing hook doesn't hold up your tool. The tool's own hook timeout, which `connect` sets, is a second limit. `relaybook status` shows recent errors and `relaybook doctor` checks the setup.

</details>

<details>
<summary><b>Which session does a handoff pick?</b></summary>

The most recent one in the project, unless another is within 15 minutes of it or more than one may still be running. Then it prints no packet and lists them, and you choose with `relaybook handoff --session <id>`. [docs/handoff.md](docs/handoff.md) has the rules.

</details>

<details>
<summary><b>Can I keep a session out of the record?</b></summary>

Start or end any prompt in it with `[off-record]` or `[no-memory]`. Relaybook then keeps nothing from that session, or from any session it started, and the next sync deletes what was already stored. [docs/privacy.md](docs/privacy.md#keeping-a-session-off-the-record) has the details.

</details>

<details>
<summary><b>How do I remove it?</b></summary>

In each connected project, run `relaybook disconnect claude-code --write` and `relaybook disconnect codex --write`. They put back the files `connect` changed. Then `npm uninstall -g relaybook`, and delete `~/.relaybook` if you don't want the record.

</details>

<details>
<summary><b>Were the demos recorded from real Claude Code and Codex sessions?</b></summary>

No. The transcripts were written by a script in each tool's format, and the hooks were run with the input each tool sends. Everything Relaybook printed is real output from the installed 0.1.0 package. [How the media were made](#how-the-media-were-made) has the details.

</details>

## Commands

| Command                                                            | What it does                                                                      |
| ------------------------------------------------------------------ | --------------------------------------------------------------------------------- |
| `relaybook sync`                                                   | Read new transcript lines into the journal and the index.                         |
| `relaybook rebuild`                                                | Build the index again from the journal.                                           |
| `relaybook search <words>`                                         | Search past sessions. `--all`, `--tool`, `--since`, `--asof`, `--limit`.          |
| `relaybook handoff`                                                | Where the last session in this project left off. `--list`, `--session`, `--copy`. |
| `relaybook file <path>`                                            | Past edits of a file, and the commands that named it.                             |
| `relaybook connect <tool>`, `relaybook disconnect <tool>`          | Add or remove the MCP server and hooks in this project.                           |
| `relaybook review <request\|list\|show\|import\|resolve\|dismiss>` | Ask another tool to review this branch and handle its findings.                   |
| `relaybook rules <init\|sync\|diff\|check>`                        | Keep one rules file in step with `CLAUDE.md` and `AGENTS.md`.                     |
| `relaybook status`                                                 | What's stored, the last sync and recent errors.                                   |
| `relaybook doctor`                                                 | Check the setup and print a fix line for each problem.                            |
| `relaybook mcp`                                                    | Start the MCP server on stdin and stdout.                                         |

Every command takes `--json` and `--help`. `relaybook mcp` serves six tools over stdio: `relay_search`, `relay_read`, `relay_file`, `relay_handoff`, `relay_review_status` and `relay_review_submit`. Only the command line can close a review finding. [docs/commands.md](docs/commands.md) has the options, the exit codes and more output.

## Documentation

| Page                                                                                | What's in it                                                     |
| ----------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| [Architecture](docs/architecture.md)                                                | The packages, the journal and index, the hooks and their budgets |
| [Handoff](docs/handoff.md)                                                          | What's in a packet and how the session is chosen                 |
| [Review loop](docs/review-loop.md)                                                  | Briefs, findings, the log, and the protections                   |
| [Rules sync](docs/rules-sync.md)                                                    | The block format, its states and a pre-commit snippet            |
| [Privacy](docs/privacy.md) and [threat model](docs/threat-model.md)                 | What's stored, what leaves, and what Relaybook defends against   |
| [Benchmarks](docs/benchmarks.md)                                                    | Commands, machines and every number                              |
| [Commands](docs/commands.md)                                                        | Every option and exit code                                       |
| Install: [Claude Code](docs/install/claude-code.md), [Codex](docs/install/codex.md) | Step by step, and what was tested                                |
| [Decision records](docs/decisions/README.md), [dependencies](docs/DEPENDENCIES.md)  | Why it's built this way, and its three runtime packages          |

### How the media were made

The banner, the diagram, the icons and the badges are drawn by hand as SVG. They're illustrations, not screenshots.

The recordings and the terminal images are real output. They were made from the 0.1.0 package, built with `scripts/pack-release.ts` from this repository and installed with `npm install -g` on Ubuntu under WSL, in a scratch home folder with a small demo project, `shop-api`. The Claude Code and Codex sessions in them are synthetic: a script wrote each transcript in the tool's own format, and the hooks were run with the JSON each tool sends them. No model ran, and no real session or account was involved. The terminal was recorded with asciinema and drawn frame by frame from the recording, so the text on screen is what the commands printed, with nothing edited. A script typed each command and then ran it; the lines that start with `#` are its captions, and a `↪` in the left margin marks where the terminal wrapped a long line. Writing a synthetic session and running its hooks happens off screen, between commands, where a caption says so. Each GIF links to an MP4 of the same recording.

## Contributing

Read [CONTRIBUTING.md](CONTRIBUTING.md) first. It covers the build, the checks, and the few rules that exist because Relaybook reads people's sessions. Report security problems as described in [SECURITY.md](SECURITY.md), and read the [code of conduct](CODE_OF_CONDUCT.md). Changes are listed in the [changelog](CHANGELOG.md).

## Licence

Apache-2.0. See [LICENSE](LICENSE).

Relaybook is an independent project. It isn't affiliated with, sponsored by or endorsed by Anthropic, OpenAI, Google, GitHub, Microsoft or Cursor. Claude Code and Codex are products of Anthropic and OpenAI.
