# Security policy

Relaybook reads your coding sessions and keeps a masked copy on your machine, so a flaw in it can expose what you typed. We want to hear about those.

## Reporting a vulnerability

Use GitHub's private vulnerability reporting: open the repository's **Security** tab and choose **Report a vulnerability**. That opens an advisory that only you and the maintainers can see. Please don't open a public issue or pull request for a security problem.

A good report says what you did, what happened, and what you expected. A sample file that triggers it helps, as long as it's synthetic. Please don't send real transcripts or real secrets.

## What to expect

- **A reply within 7 days.** It says we've read the report and whether we can reproduce it.
- **A fix or a plan.** We'll tell you which release carries the fix, or why we don't think it's a vulnerability.
- **Disclosure within 90 days.** Once a fix is released, or 90 days after your report, whichever comes first, the advisory is made public. If a fix needs longer, we'll ask you for more time and say why. You decide whether you're credited.

## What's covered

The code in this repository: the command line, the MCP server, the hooks, and the files they read and write. Of most interest to us:

- a secret that reaches Relaybook's storage, a log, a packet, or the clipboard unmasked
- text from a stored session that gets past the fence around what a model receives
- a command that writes outside the project or the data folder, or follows a link it should have refused
- a hook that blocks or crashes the tool that started it
- a hostile repository or transcript that makes Relaybook run a program or read a file it shouldn't

[docs/threat-model.md](docs/threat-model.md) says what Relaybook defends against, what it doesn't, and where to start reading. It hasn't had an outside security review.

## Supported versions

There's no published release yet. Until there is, fixes go to the main branch. After the first release, security fixes go to the latest release.

## Not a vulnerability

A secret that has no recognisable shape, typed into a sentence, isn't masked. [docs/privacy.md](docs/privacy.md#what-masking-misses) lists the known gaps. Those are limits we've documented, so please report a new gap rather than one on that list. Also out of scope: someone who already has your account, and the contents of the coding tools' own folders, which Relaybook only reads.
