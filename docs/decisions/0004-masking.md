# 0004. Masking, version 1

- Status: accepted
- Date: 2026-11-17

## Context

Session transcripts hold secrets: keys pasted into prompts, tokens in `curl` commands, passwords in connection strings, `.env` lines a model read back. Relaybook copies transcript text into its own storage and hands it to other tools, so anything it doesn't mask is a second copy of a secret, outside the tool that had it.

Masking has to run before anything is written: the journal is append-only and the index is rebuilt from it, so a secret that reaches the journal stays there. It also can't call out to a service, because Relaybook keeps everything local. And it has to be fast on hostile input. A transcript can hold a megabyte of minified code, and a regular expression that backtracks badly on it would stall every sync.

## Decision

**Where.** One `Masker` masks every text field of every event before the journal append, and every string a log line carries. Paths are masked like any other text. Session ids aren't: a session whose id would change under masking is dropped rather than stored under a masked name.

**How.** Three passes run on the original text, and the spans they find are merged:

1. 41 built-in rules in `packages/core/src/mask/rules.json`, for known shapes: provider key formats, JWTs, private key blocks, credentials in headers, URLs and command lines, and secret-looking assignments and flags.
2. An entropy rule: a value of 20 or more characters next to a secret-looking key name, masked when it has at least 3.5 bits of entropy per character, or 4.2 and mixed case when it has no digit.
3. Patterns the user adds in `config.json`, and exact strings the user exempts.

Each span becomes `[masked:<rule-id>]`. The token depends only on the rule, so it leaks neither the value nor its length. Masking is idempotent: a span that lies wholly inside a token for one of this masker's own rule ids is skipped. Text that merely contains `[masked:` gets no other trust, so `[masked:x]` can't be used to shield a secret.

**Version.** Events record `maskVersion`, currently 1. Stronger rules raise it, so older journal entries can be found and masked again.

**Tests that gate it:**

- Every rule has strings it must match and strings it must not, written as templates so no literal secret is in the repository.
- A generated corpus of 399 secrets in context and 408 look-alikes. Every secret must be caught and no look-alike changed. Fifty more seeds must also catch every secret and change at most 1% of look-alikes.
- Each rule, the entropy rule included, scans 1 MB of adversarial text (repeated near-misses of its own test strings, and generic fillers) in under 100 ms.
- A disk test syncs planted secrets through the real sync into a real data folder, then scans every file under it, `index.db` included, for any 8-character piece of any planted secret.

**User patterns.** A pattern from config is refused, with a fix line, when it has an unbounded repeat (`*`, `+`, `{n,}`), a quantified group that repeats inside, a quantified group with alternatives, or a back-reference. The `Masker` refuses them too, for callers that don't go through config. The built-in rules aren't held to this check. They repeat atomic groups on purpose, and the 1 MB timing test covers them instead.

## Consequences

- A secret with no recognisable shape isn't masked: a password typed into a sentence, a short value, or a value next to a key name that doesn't look secret. The docs say so, and say to treat the data folder as holding secrets.
- **Known gap:** an unquoted assignment value that starts with `[`, such as `password=[x]pw99`, isn't masked. Unquoted values end at `[`, as they do at `(` and `{`, so array and call literals like `tokens=[a, b]` aren't taken for secrets. Quoted values, URLs, PEM bodies, headers and uppercase `NAME=value` assignments are masked whatever they start with.
- **The pattern check is a heuristic, not a proof.** It refuses the shapes that cause exponential backtracking. Patterns with polynomial cost still pass, such as adjacent overlapping bounded runs (`[a-z]{1,50}[a-z0-9]{1,50}x`). Their cost is bounded by the run lengths, but a user can still write a slow pattern.
- Over-masking costs search recall: a masked value can't be searched for. The look-alike corpus keeps this in check for common non-secrets (hashes, UUIDs, versions, base64 that isn't a key).
- Rules are data, so adding a provider is a JSON change plus its test strings. Each change has to keep the corpus, timing and disk tests green.
- The 1 MB timing test is sensitive to machine load. An input over budget is timed up to twice more and its fastest run counts, so a pause from parallel tests isn't taken for a slow pattern.

## Revisit when

- A secret shape is found that the rules miss. That gets a rule, corpus entries, and a `maskVersion` bump with a re-mask of older entries.
- The unquoted `[` gap shows up in real use, or a way to close it without masking array literals turns up.
- Users need patterns the risk check refuses. Then a regex engine with linear-time matching would be worth a dependency.
- The look-alike false-positive rate rises above 1% on any seed.
