# Decision records

Short records of technical decisions that are expensive to reverse. Each one says what was decided, why, what it costs, and what would make us revisit it.

| ADR                                     | Title                              | Status      |
| --------------------------------------- | ---------------------------------- | ----------- |
| [0001](0001-sqlite.md)                  | SQLite driver for the search index | Accepted    |
| [0002](0002-node-version.md)            | Node.js 24 as the minimum version  | Accepted    |
| [0003](0003-event-model-and-journal.md) | Event model and journal            | Accepted    |
| [0004](0004-masking.md)                 | Masking, version 1                 | Accepted    |
| [0005](0005-hooks-spool-and-packet.md)  | Hooks, the spool and the packet    | Provisional |

## Template

```markdown
# NNNN. Title

- Status: proposed | provisional | accepted | superseded by NNNN
- Date: YYYY-MM-DD

## Context

What forces the decision. Facts with sources and dates.

## Decision

What we do.

## Consequences

What gets easier, what gets harder, what we now have to maintain.

## Revisit when

The specific events that should reopen this.
```

Numbers in a record come from a script in this repository, with the machine, OS and Node version they were measured on. Records aren't rewritten after the fact. A later decision gets a new record that supersedes the old one.
