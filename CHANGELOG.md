# Changelog

## 0.1.0 (2026-12-04)

The first version, published to npm as one package, `relaybook`: `npm install -g relaybook`. It was published by hand, without npm provenance; its GitHub release lists the tarball's SHA-256.

**Install**

- `npm install -g relaybook` installs one package with the command line and the hook bundled. `connect` points the tools at its `dist/bin.js` and `dist/hooks/hook.js`, which keep their paths when you upgrade.
- `relaybook connect --write` refuses to run from a package runner's temporary folder (`npx`, `pnpm dlx`, `yarn dlx`, `bunx`), which would leave the tools pointing at files that can disappear.

**Memory**

- `relaybook sync` reads Claude Code and Codex transcripts into a masked, append-only journal and a local search index. It reads only what's new since the last run.
- `relaybook search` finds past sessions by keyword, in this project or in all of them, with `--tool`, `--since` and `--asof` filters.
- `relaybook file <path>` lists the past edits of a file and the commands that named it.
- `relaybook rebuild` rebuilds the index from the journal. `relaybook status` and `relaybook doctor` say what's stored and what's wrong.
- Secrets in session text are masked before it's stored or handed to a tool: 41 rules for provider keys, tokens and passwords, an entropy check and your own patterns. Backups of your own project and rules files, and rules text copied into `CLAUDE.md` and `AGENTS.md`, aren't masked. A prompt that starts or ends with `[off-record]` keeps its session out of the journal.
- Tool output is never stored, only a one-line summary and the exit code.
- On Linux and macOS the data folder is created owner-only. Opening the index and running a sync close the index, spool and `connect` files an earlier build left open. Links, files owned by another account and files with a second hard link are left alone, and `relaybook doctor` reports them.

**Handoff**

- `relaybook handoff` prints where an earlier session left off: the first and latest ask, files edited, commits, the last test run and uncommitted files. `--copy` puts it on the clipboard. `--list` shows which sessions it could mean.
- A session-start hook hands the same packet to a new Claude Code or Codex session (Codex needs you to review the hooks once), and Stop and SessionEnd hooks record why a session ended. The hooks never block the tool and print nothing on any error.
- `relaybook connect` and `relaybook disconnect` add and remove the MCP server and the hooks in one project's tool files. They show a diff first and keep a backup.

**MCP server**

- `relaybook mcp` serves six tools over stdio: `relay_search`, `relay_read`, `relay_file`, `relay_handoff`, `relay_review_status` and `relay_review_submit`. Everything it returns from storage is fenced and labelled as past records, not instructions.

**Review loop**

- `relaybook review request` writes a brief for a second tool to review your branch. The reviewer files findings through `relay_review_submit` or `relaybook review import`, and your next session starts with the open ones.
- `relaybook review list`, `show`, `resolve` and `dismiss` handle what comes back. Only the command line can close a finding.

**Rules sync**

- `relaybook rules` keeps `.relaybook/rules.md` and the managed block in `CLAUDE.md` and `AGENTS.md` in step. `sync`, `diff` and `check` show before they write, nothing outside the markers is touched, and `check` works as a pre-commit hook.

**Known gaps**

- CI runs the tests and benchmarks on Linux, Windows and macOS, but the integrations with real Claude Code and Codex sessions were checked on Windows only.
- Rebuilding the index of a 2,000,000-event store took 246 s on a 2-core Windows runner, over the 180 s budget that's enforced on Linux (156 s there). See [docs/benchmarks.md](docs/benchmarks.md).
- Only Claude Code and Codex. The Codex desktop app wasn't tested.
- The package is checked with npm only. Installing it with pnpm, yarn or bun wasn't tested.
- An unquoted value that starts with `[`, such as `password=[x]pw99`, isn't masked. See [docs/privacy.md](docs/privacy.md#what-masking-misses).
- Search is keyword search without stemming. Dead ends and open questions aren't extracted yet, so a handoff doesn't list them.
