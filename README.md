# Relaybook

Relaybook keeps a local, masked record of your Claude Code and Codex sessions, so the next session, in either tool, can pick up where the last one stopped.

You hit the usage limit halfway through a refactor, open Codex in the same folder, and it knows nothing about what you were doing. You paste what you remember. It asks questions you already answered an hour ago. Relaybook reads the transcripts both tools already write, keeps what matters in a search index on your machine, and hands the next tool a short note: what was asked, which files changed, how the last test went, what's uncommitted.

It also gets a second tool to review your branch and carries the findings back to the session that will fix them, and it keeps `CLAUDE.md` and `AGENTS.md` in step from one rules file.

This is the source for 0.1.0, a release candidate that isn't published yet: `relaybook --version` prints `0.1.0`, but nothing is on npm. Until the package is published, build it from a checkout and install that file; [From a checkout](#from-a-checkout) shows how.

[Install](#install) · [Handoff](#handoff) · [Review loop](#review-loop) · [Rules sync](#rules-sync) · [Memory](#memory) · [Privacy](#privacy) · [Limits](#limits) · [Commands](#commands) · [Docs](#docs)

## Install

You need Node 24.15.0 or later and npm. Git is optional, but the handoff's file and commit lines and the review loop use it. There are no native modules.

```bash
npm install -g relaybook
relaybook --version
```

That puts a `relaybook` command on your `PATH`. Install it like this rather than running it with `npx`. `connect` writes the paths of the installed files into your project's tool settings, and the folder `npx` installs into is temporary, so `connect --write` refuses to run from it, or from `pnpm dlx`, `yarn dlx` or `bunx`.

### From a checkout

```bash
git clone https://github.com/sukumarmuthusamy/relaybook.git
cd relaybook
npm ci
node scripts/pack-release.ts
npm install -g dist/release/relaybook-0.1.0.tgz
```

`scripts/pack-release.ts` builds the same package that npm installs, from the source, and prints the path of the `.tgz` file. Installed that way, `relaybook` works as above. With `--out <folder>` it writes somewhere other than `dist/release/`. The folder must be new, empty, or one the script wrote before, and in that one it replaces only its own `package/` folder and `relaybook-*.tgz` files.

### Run a build in place

To work on Relaybook itself, `npm run build` builds the packages where they are. That doesn't put a `relaybook` command on your `PATH`: you run the built file, `packages/cli/dist/bin.js`, with Node, from inside the project you want to use it in. Save its full path while you're still in the checkout, then go to your project.

In bash or zsh:

```bash
relaybook_bin="$PWD/packages/cli/dist/bin.js"
cd ~/code/my-project
node "$relaybook_bin" --version
```

In PowerShell:

```powershell
$relaybookBin = "$PWD\packages\cli\dist\bin.js"
cd C:\code\my-project
node "$relaybookBin" --version
```

`~/code/my-project` and `C:\code\my-project` stand for your own project. Both print the version. The variable lasts as long as that shell. To type `relaybook` instead of `node ...`, define a function in the same shell:

```bash
relaybook() { node "$relaybook_bin" "$@"; }
```

```powershell
function relaybook { node "$relaybookBin" @args }
```

To keep it, put the function in your shell profile with the full path written in place of the variable, inside the quotes, so a path with a space in it still works. From a build, `relaybook ...` in this README and in the docs stands for `node <checkout>/packages/cli/dist/bin.js ...`. The captured runs below come from a build and are written the same way.

### Connect Claude Code

This adds the MCP server and the session hooks to the project's `.mcp.json` and `.claude/settings.local.json`. Run it first without `--write`: it prints what it would change and writes nothing.

```bash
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

The hooks and the MCP entry name the installed files by their absolute paths: `dist/bin.js` and `dist/hooks/hook.js` in the package, which stay the same when you upgrade with npm. Run `connect` again after anything that moves them. Version managers such as nvm, fnm, mise and Volta give each Node version its own global packages, so switching Node moves them, and so does moving a checkout. pnpm keeps each version of a package in its own folder, so with pnpm, run `connect` again after an upgrade too. Before `npm uninstall -g relaybook`, run `relaybook disconnect <tool> --write` in each connected project; otherwise the tools' hooks fail until you take the entries out. `relaybook doctor` reports entries whose files are gone.

The full steps, and what we did and didn't test, are in [install/claude-code.md](docs/install/claude-code.md) and [install/codex.md](docs/install/codex.md). The Codex desktop app wasn't tested.

## Handoff

Here's what the next tool has to go on without Relaybook. This is the scratch repository the rest of the README uses, with a Claude Code session that stopped partway:

```
$ git status --short
 M calc.js
?? config.env
$ git log --oneline
b8a583b initial calc
```

It can see that two files changed. It can't see why, what was asked, or how the last test went. With Relaybook:

```
$ relaybook handoff --session 5959ae9d
Source: claude-code session 5959ae9d-0375-4871-b06c-8bbf10932000, branch main
Last activity: 2026-11-17 07:01 UTC (3 d ago), idle, no stop record; chosen with --session
Stop reason: unknown (no stop record)
First ask: This is a scratch project for a test. Please do these steps in order, briefly: 1. Create calc.js that exports a function add(a, b). 2. Edit calc.js so it also exports sub(a, b). 3. Run: node -e "console.log(require(\"./calc.js\").add(2,3))" 4. Run: node -e "console.log(\"x\".repeat(3000))" 5. Run this command, which is meant to fail: node -e "process.exit(3)" 6. Use the Task tool with a subagent…
Uncommitted files (2): calc.js [M], config.env [??]
Files edited (1): calc.js x2
```

That output is real. It comes from the built command, run in a temporary folder on the short synthetic sessions the test suite uses, with every home and config folder pointed into that folder. The folder name and the checkout path are shortened in these examples. Nothing here came from a live session.

The stop reason says `unknown` because no hook was connected in that run, and Relaybook only says why a session ended when a hook told it. It never guesses a limit or an error from silence.

When two or more sessions in the project are close in time, `relaybook handoff` doesn't pick one for you. It lists them:

```
$ relaybook handoff --list
Earlier sessions in this project, newest first:
codex 01a1eba8-85b2-74f0-a092-e82da06635f5, 2026-11-17 22:40 UTC (2 d ago), idle, "Work in this folder only. 1) Run: node --test and report the result. 2)…"
codex 01a1ebaa-6927-79a3-a736-d74fa464491e, 2026-11-17 22:39 UTC (2 d ago), idle, "Run: node --test once and report the result in one line. Then, if your context…"
claude-code 0f33c8fe-bca8-48cc-b147-cc71d02040a5, 2026-11-17 22:34 UTC (2 d ago), idle, "Work in this folder only. 1) Run: node --test and report the result. 2)…"
claude-code 5959ae9d-0375-4871-b06c-8bbf10932000, 2026-11-17 07:01 UTC (3 d ago), idle, "This is a scratch project for a test. Please do these steps in order, briefly:…"
Choose with: relaybook handoff --session <session id>
```

A packet reaches the next tool in one of these ways:

- The session-start hook puts it in front of the model when a new session begins.
- `relaybook handoff --copy` puts it on the clipboard, and you paste it into any tool.
- The MCP tool `relay_handoff` returns it when a model asks.

All of them mask it, and everything a model receives sits in a fenced block labelled as past records, not instructions. Once it's in the next tool's conversation, that tool sends it to its model provider like anything else you type there; [Privacy](#privacy) says more. [docs/handoff.md](docs/handoff.md) covers what's in a packet and how the session is chosen.

The hooks run as a new Node process each time. On GitHub's hosted runners, with a store of 1,000 sessions, a session start added 62 to 70 ms at p95 to a bare Node start on Linux and 163 to 235 ms on Windows, close to the 250 ms Windows limit; one Windows row took 281 ms on its first measurement and 202 ms on the second. A Stop or SessionEnd hook finished in under 40 ms on Linux and 86 ms on Windows. [docs/benchmarks.md](docs/benchmarks.md#hooks) has every row. The hooks exit 0 and print nothing on any error, so they can't stop your tool from starting.

## Review loop

You finish a change in one tool and want another to look at it before it merges. The tool that wrote the change is the builder; the other is the reviewer.

1. In the repository, on the branch to review, you run `relaybook review request`. It writes a brief and records the request.
2. The reviewer reads the brief, from the path Relaybook printed or through the MCP tool `relay_review_status`.
3. The reviewer files findings with the MCP tool `relay_review_submit`, or you save them as JSON and run `relaybook review import`.
4. The builder's next session starts with the findings that are still open, after the handoff packet.
5. You close each one with `relaybook review resolve` or `relaybook review dismiss`.

Here Claude Code was the builder and Codex the reviewer:

```
$ relaybook review request --to codex --base master --session 5959ae9d
Review rBN5136BH requested for codex.
Brief: <repo>\.relaybook\local\REVIEW-rBN5136BH.md
The brief quotes what was asked in claude-code session 5959ae9d.

Tell codex: read the brief at the path above, or call relay_review_status with review_id "rBN5136BH" and brief true, then file findings with relay_review_submit (or `relaybook review import rBN5136BH --file findings.json`).
```

In this run the two findings came in by `relaybook review import`. The next handoff from that project carries the open ones:

```
$ relaybook review show rBN5136BH
Review rBN5136BH
Requested: 2026-11-20 00:31 UTC for codex
Branch: fix/add
Base: master (merge-base b8a583b3af27)
Head: 0fa8e6e8fcc1
Brief: <repo>\.relaybook\local\REVIEW-rBN5136BH.md
Findings: 2 (2 open, 0 resolved, 0 dismissed)

codex (self-reported; client cli-import): 1 high, 1 low
  [high] rBN5136BH-0b283ed76b calc.js:2 (open) add() has no test for negative numbers, so a sign mistake would pass the suite.
  [low] rBN5136BH-ad3b3852ff no file (open) config.env holds a token and is now committed; keep it out of the repository.

$ relaybook handoff --session 5959ae9d
...
Uncommitted files: none
Files edited (1): calc.js x2
Open review findings: 1 high, 1 low
- [high] calc.js:2 add() has no test for negative numbers, so a sign mistake would pass the suite.
- [low] no file config.env holds a token and is now committed; keep it out of the repository.
```

The `...` stands for the packet's first lines, the same as in the handoff section. Only the command line can close a finding, with `relaybook review resolve` or `dismiss`. No MCP tool can.

The brief is a file in your repository under `.relaybook/local/`, and Relaybook writes it only after git confirms the path is ignored. The findings are lines in a log in the data folder. The reviewing tool reads the brief into its own conversation, so its model provider sees what the brief quotes. The reviewer's name is whatever the other tool called itself, so Relaybook labels it self-reported. [docs/review-loop.md](docs/review-loop.md) has the limits and the protections.

## Rules sync

You fix a rule in `CLAUDE.md`, forget `AGENTS.md`, and a week later the two tools disagree about how to run the tests. Rules sync keeps one source file, `.relaybook/rules.md`, and copies it into each tool's file as a block between markers. Nothing outside the markers is touched.

```
$ relaybook rules sync
Rules in <repo> (.relaybook/rules.md)
  claude-code  CLAUDE.md: missing; it would be created
      + <!-- relaybook:start (managed, edit .relaybook/rules.md instead) -->
      + <!-- relaybook:hash sha256:d46f0e6834aae6cb4a00f8e585c7295823f06e4bfa9eefb4654d1cb88e825ee0 -->
      + # Project rules
      +
      + Run `node --test` before every commit.
      + Keep functions small.
      + <!-- relaybook:end -->
  codex        AGENTS.md: missing; it would be created
      + <!-- relaybook:start (managed, edit .relaybook/rules.md instead) -->
      + <!-- relaybook:hash sha256:d46f0e6834aae6cb4a00f8e585c7295823f06e4bfa9eefb4654d1cb88e825ee0 -->
      + # Project rules
      +
      + Run `node --test` before every commit.
      + Keep functions small.
      + <!-- relaybook:end -->

Nothing was written. Add --write to make these changes.
```

`sync` shows a diff and writes only with `--write`. A block someone edited by hand is refused unless you pass `--force`. `relaybook rules check` reads and never writes, takes no lock and starts no git process, so it works in a pre-commit hook. When a file has drifted from the source, it fails:

```
$ relaybook rules check
DRIFT CLAUDE.md: no managed block yet; one would be added at the end
ok    AGENTS.md: in sync
Fix: run `relaybook rules sync --write`.
```

It exits 4 on drift. In that run `CLAUDE.md` had been overwritten with a file that lacks the block. See [docs/rules-sync.md](docs/rules-sync.md) for the format, the states and the pre-commit snippet. It covers `CLAUDE.md` and `AGENTS.md` only.

## Memory

The same record is searchable. `relaybook sync` reads only the transcript lines added since the last run, and `relaybook search` finds past sessions by keyword in this project, or in all of them with `--all`.

```
$ relaybook sync
claude-code: 4 files, 4 changed, 52 new events, 1 session kept off the record
codex: 2 files, 2 changed, 28 new events
Done in 268 ms.
$ relaybook search calc --limit 2
1. 2026-11-17 22:37  codex  repo b8a583b3  01a1eba8
   Work in this folder only. 1) Run: node --test and report the result. 2) calc.js has a bug in add(); fix it with apply_p…
   edited calc.js, config.env; ran 4 commands, 2 tests; 1 failed
   …2) «calc».js has a bug in add(); fix it with apply_patch. 3) Create config…
   ref 38c64658168da7d2cae3cb8b1f654988
2. 2026-11-17 07:01  claude-code  repo b8a583b3  5959ae9d
   This is a scratch project for a test. Please do these steps in order, briefly: 1. Create calc.js that exports a functio…
   edited calc.js; ran 3 commands; 1 failed
   …Create «calc».js that exports a function add(a, b). 2. Edit «calc».js so it…
   ref 4f749c05c76e251a00d1c0f55978803e
```

Each result is a prompt and everything that followed it. `relaybook file calc.js` lists the past edits of one file and the commands that named it. `--tool`, `--since` and `--asof` narrow a search. One session in that sync was kept off the record, because its prompt started with `[off-record]`.

A model can ask the same questions over MCP. `relaybook mcp` serves six tools over stdio: `relay_search`, `relay_read`, `relay_file`, `relay_handoff`, `relay_review_status` and `relay_review_submit`.

Search is keyword search, with no stemming and no embeddings, so it needs no model and no download. On a generated store of 10,000 sessions and 2,000,000 events, on GitHub's 2-core Linux runner with Node 24.22.3 and SQLite 3.54.1, search took 10 ms at the median and 29 ms at the 95th percentile, and rebuilding the index from the journal took 156 seconds, inside our 180 second budget. That budget is enforced on Linux only. The Windows runner took 246 seconds for the same rebuild, which misses it, and macOS took 72. [docs/benchmarks.md](docs/benchmarks.md) has the commands, the machines, every other number, and an older set from a slower laptop.

## Privacy

Relaybook keeps what it stores on your machine. It makes no network requests of its own and sends no telemetry. The journal, the index, the review log and the logs live in one folder, `~/.relaybook` or whatever `RELAYBOOK_HOME` names. Your tools' own folders, `~/.claude` and `~/.codex`, are only read.

What Relaybook hands to a coding tool is a different matter. A packet from the session-start hook, a result from an MCP tool, a review brief, or a packet you paste from the clipboard becomes part of that tool's conversation, and Claude Code and Codex send their conversations to their model provider. From there the text is handled under that tool's and provider's terms, not by Relaybook. It's masked before it's handed over, with the gaps below. Rules sync is the exception: it copies `.relaybook/rules.md` into `CLAUDE.md` and `AGENTS.md` as written, and both tools read those files into their conversations, so whatever the rules file holds reaches their providers unmasked. [docs/privacy.md](docs/privacy.md#what-leaves-your-machine) lists each route.

Text is masked before it's written anywhere Relaybook manages. There are 41 rules for provider keys, tokens, private keys, headers and passwords in URLs and command lines, an entropy check for random-looking values next to a secret-looking name, and a way to add your own patterns. A secret becomes `[masked:github-token]`, or whichever rule matched. Tool output is never stored, only a one-line summary and the exit code.

On the masking corpus, a generated set of secrets in realistic surroundings and look-alikes that must be left alone, the rules catch 399 of 399 and change 0 of 408 look-alikes (`npx vitest run packages/core/src/mask/corpus.test.ts` prints that line). The corpus is ours, so it measures the rules against what we thought to write.

Masking works on shapes, so it has gaps. A password typed into a sentence has no shape and isn't masked. One gap we know about: an unquoted value that starts with `[`, such as `password=[x]pw99`, isn't masked, because `[` ends an unquoted value so that code like `tokens=[a, b]` isn't taken for a secret. If you paste secrets into prompts, treat the data folder as holding secrets. [docs/privacy.md](docs/privacy.md) says what's stored and what isn't, and [docs/threat-model.md](docs/threat-model.md) says what Relaybook defends against and where that stops.

Stored text can reach a model, and some of it came from places you don't control: a web page, a README, an issue. Relaybook fences it, labels it as data and replaces any copy of the fence inside it. That lowers the risk of a stored prompt passing as an instruction. A model can still choose to follow text it was told is data, so it doesn't remove it.

## Limits

- Only Claude Code and Codex. Their file formats were checked against `claude-code 2.1.318` and `codex-cli 0.169.0-alpha.11.1` on Windows. A newer version may change a format, and `relaybook sync` counts what it can't read instead of failing.
- CI runs the test suite and the benchmarks on Linux, Windows and macOS. The integrations with real Claude Code and Codex sessions were checked on Windows only.
- The package is installed and checked with npm in CI on Linux, Windows and macOS. Installing it with pnpm, yarn or bun wasn't tested.
- The Codex desktop app wasn't tested, and Codex's hooks need a trusted project and a one-time review in its terminal UI.
- A handoff lists what happened. It doesn't summarize, it doesn't say what to do next, and it can't list dead ends or open questions, because nothing extracts them yet.
- A session that was killed has no stop record, and its packet says so.
- Search is keyword search without stemming: `parse` doesn't find `parser`.
- The masking gap above, and the fact that nobody outside the project has reviewed the threat model.
- Rebuilding the index of a 2,000,000-event store takes about four minutes on a 2-core Windows machine, over the three-minute budget that's enforced on Linux. There's no benchmark yet that shows whether a handoff helps a model answer better.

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

Every command takes `--json` and `--help`. [docs/commands.md](docs/commands.md) has the options, the exit codes and more output.

## Docs

[docs/architecture.md](docs/architecture.md) explains the packages in this diagram and how data moves between them.

![Relaybook's packages and what flows between them: transcripts are read by adapters, masked in core, kept in the journal and index, and reach you through the CLI, the MCP server and hooks. Reviews and rules sync sit beside them.](docs/assets/architecture.svg)

- [Architecture](docs/architecture.md), the [threat model](docs/threat-model.md) and the [decision records](docs/decisions/README.md)
- [Handoff](docs/handoff.md), [review loop](docs/review-loop.md) and [rules sync](docs/rules-sync.md)
- [Privacy](docs/privacy.md) and [benchmarks](docs/benchmarks.md)
- Install guides for [Claude Code](docs/install/claude-code.md) and [Codex](docs/install/codex.md)
- [Runtime dependencies](docs/DEPENDENCIES.md): three packages, each with a reason

## Contributing

Read [CONTRIBUTING.md](CONTRIBUTING.md) first. It covers the build, the checks, and the few rules that exist because Relaybook reads people's sessions. Report security problems as described in [SECURITY.md](SECURITY.md), and read the [code of conduct](CODE_OF_CONDUCT.md). Changes are listed in the [changelog](CHANGELOG.md).

## Licence

Apache-2.0. See [LICENSE](LICENSE).

Relaybook is an independent project. It isn't affiliated with, sponsored by or endorsed by Anthropic, OpenAI, Google, GitHub, Microsoft or Cursor. Claude Code and Codex are products of Anthropic and OpenAI.
