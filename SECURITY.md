# Security policy

Relaybook reads your coding sessions and keeps a masked copy on your machine, so a flaw in it can expose what you typed. We want to hear about those.

## Reporting a vulnerability

Check the repository's **Security** tab first. If it shows **Report a vulnerability**, use it. That opens a draft advisory that only you and the repository's maintainers can see, and it's the one fully private route.

If you don't see that option, private reporting isn't turned on yet. Don't put the details in a public issue or pull request. Open an issue that says only that you have a security report and asks for a private way to send it. Leave out what the flaw is, which part of Relaybook it's in, and how to trigger it. The maintainer will reply there with a private route.

That issue is public. It carries no details, but anyone can see that your GitHub account opened it, so it isn't anonymous. There's no anonymous route at the moment.

A good report says what you did, what happened, and what you expected. A sample file that triggers it helps, as long as it's synthetic. Please don't send real transcripts or real secrets.

## What to expect

Relaybook has one maintainer, so these are aims and not a service level.

- **A reply within 7 days.** It says the report has been read and whether it can be reproduced.
- **A fix or a plan.** You'll be told which release carries the fix, or why it isn't thought to be a vulnerability.
- **Disclosure within 90 days.** Once a fix is released, or 90 days after your report, whichever comes first, the details are made public. If a fix needs longer, you'll be asked for more time and told why. You decide whether you're credited.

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
