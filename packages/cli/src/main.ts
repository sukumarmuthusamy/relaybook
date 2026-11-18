// The relaybook command: argument parsing and dispatch.

import { isTool, MIN_BUDGET, TOOLS, VERSION } from '@relaybook/core';
import { parseArgs } from 'node:util';
import type { HandoffArgs, Output, SearchArgs } from './commands.ts';
import {
  HANDOFF_BUDGET,
  MAX_HANDOFF_BUDGET,
  runFile,
  runHandoff,
  runRebuild,
  runSearch,
  runStatus,
  runSync,
} from './commands.ts';
import { CONNECT_TOOLS, isConnectTool, runConnect, runDisconnect } from './connect/command.ts';
import type { Context } from './context.ts';
import { createContext } from './context.ts';
import { runDoctor } from './doctor.ts';
import { parseAsof, parseSince } from './format.ts';
import type { Io } from './io.ts';
import { CliError, EXIT, processIo } from './io.ts';

export { EXIT } from './io.ts';
export type { Io } from './io.ts';

export const USAGE = `Usage: relaybook <command> [options]

Commands:
  sync                 Read new transcript lines into the journal and the index.
  rebuild              Build the index again from the journal.
  search <words>       Search past sessions in this project.
      --all            Search every project.
      --tool <name>    Only this tool, such as claude-code.
      --since <when>   Only records active since then: 7d, 12h, or 2026-10-01.
      --asof <date>    Only records that existed on that date.
      --limit <n>      Results to show (default 10, at most 50).
  handoff              Where the last session in this project left off, to continue it
                       here. Everything printed or copied is masked.
      --session <id>   Hand off from this session (a full id or a prefix of 8 or more).
      --list           List the sessions in this project that could be handed off.
      --copy           Put the packet, fenced, on the clipboard.
      --tool <name>    Only sessions from this tool.
      --budget <n>     Size in estimated tokens (default 1500, from 300 to 20000).
  file <path>          Past edits of a file, and the commands that named it.
      --all            Look in every project.
  connect <tool>       Add Relaybook's MCP server and hooks to this project's files for
                       claude-code or codex. Shows the changes; writes only with --write.
      --write          Make the changes. A backup is kept; disconnect undoes them.
  disconnect <tool>    Take those entries out again. Shows the changes; --write applies.
  status              What's stored, the last sync, and recent errors.
  doctor               Check the setup. Prints a fix line for each problem.
  mcp                  Start the MCP server on stdin and stdout.

Every command takes --json for output a program can read, and --help.
Data folder: RELAYBOOK_HOME, or ~/.relaybook.`;

/** Starts the MCP server; set by the entry point so the CLI doesn't load it for other commands. */
export type McpStarter = (ctx: Context) => Promise<number>;

function usageError(message: string): CliError {
  return new CliError(
    'usage',
    message,
    'Run `relaybook --help` for the commands and options.',
    EXIT.usage,
  );
}

function parse(
  args: readonly string[],
  options: NonNullable<Parameters<typeof parseArgs>[0]>['options'],
  positionals = false,
): { values: Record<string, string | boolean | undefined>; positionals: string[] } {
  try {
    const r = parseArgs({
      args: [...args],
      options: { json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' }, ...options },
      allowPositionals: positionals,
      strict: true,
    });
    return {
      values: r.values,
      positionals: r.positionals,
    };
  } catch (err) {
    // parseArgs names the option it didn't understand; nothing else is quoted.
    throw usageError(err instanceof Error ? err.message : 'The options are not valid.');
  }
}

function print(io: Io, out: Output, json: boolean): number {
  if (json) io.out(`${JSON.stringify(out.json, null, 2)}\n`);
  else if (out.text.length > 0) io.out(`${out.text.join('\n')}\n`);
  return out.exit ?? EXIT.ok;
}

export async function main(
  argv: readonly string[],
  io: Io = processIo(),
  startMcp?: McpStarter,
): Promise<number> {
  const [command, ...rest] = argv;
  const json = rest.includes('--json');
  try {
    if (command === undefined || command === '--help' || command === '-h' || command === 'help') {
      io.out(`${USAGE}\n`);
      return command === undefined ? EXIT.usage : EXIT.ok;
    }
    if (command === '--version' || command === '-v') {
      io.out(`${VERSION}\n`);
      return EXIT.ok;
    }
    switch (command) {
      case 'sync':
      case 'rebuild':
      case 'status':
      case 'doctor': {
        const { values } = parse(rest, {});
        if (values['help'] === true) return help(io);
        const ctx = createContext(io);
        const run = { sync: runSync, rebuild: runRebuild, status: runStatus, doctor: runDoctor }[
          command
        ];
        return print(io, run(ctx), json);
      }
      case 'search': {
        const { values, positionals } = parse(
          rest,
          {
            all: { type: 'boolean' },
            tool: { type: 'string' },
            since: { type: 'string' },
            asof: { type: 'string' },
            limit: { type: 'string' },
          },
          true,
        );
        if (values['help'] === true) return help(io);
        const query = positionals.join(' ').trim();
        if (query === '') throw usageError('search needs words to look for.');
        const a: SearchArgs = { query, all: values['all'] === true };
        const tool = values['tool'];
        if (typeof tool === 'string') a.tool = tool;
        const since = values['since'];
        if (typeof since === 'string') a.since = parseSince(since, io.now());
        const asof = values['asof'];
        if (typeof asof === 'string') a.asof = parseAsof(asof);
        const limit = values['limit'];
        if (typeof limit === 'string') {
          if (!/^\d{1,3}$/.test(limit) || Number(limit) < 1 || Number(limit) > 50)
            throw usageError('--limit takes a number from 1 to 50.');
          a.limit = Number(limit);
        }
        return print(io, runSearch(createContext(io), a), json);
      }
      case 'handoff': {
        const { values } = parse(rest, {
          session: { type: 'string' },
          tool: { type: 'string' },
          list: { type: 'boolean' },
          copy: { type: 'boolean' },
          budget: { type: 'string' },
        });
        if (values['help'] === true) return help(io);
        const a: HandoffArgs = {
          list: values['list'] === true,
          copy: values['copy'] === true,
          budget: HANDOFF_BUDGET,
        };
        if (a.list && a.copy) throw usageError('--list and --copy can not be used together.');
        const session = values['session'];
        if (typeof session === 'string') {
          if (!/^[A-Za-z0-9._-]{1,200}$/.test(session))
            throw usageError('--session takes a session id, or the start of one.');
          a.session = session;
        }
        const tool = values['tool'];
        if (typeof tool === 'string') {
          if (!isTool(tool)) throw usageError(`--tool takes one of: ${TOOLS.join(', ')}.`);
          a.tool = tool;
        }
        const budget = values['budget'];
        if (typeof budget === 'string') {
          const n = Number(budget);
          if (!/^\d{1,5}$/.test(budget) || n < MIN_BUDGET || n > MAX_HANDOFF_BUDGET)
            throw usageError(
              `--budget takes a number from ${String(MIN_BUDGET)} to ${String(MAX_HANDOFF_BUDGET)}.`,
            );
          a.budget = n;
        }
        return print(io, await runHandoff(createContext(io), a), json);
      }
      case 'file': {
        const { values, positionals } = parse(rest, { all: { type: 'boolean' } }, true);
        if (values['help'] === true) return help(io);
        const file = positionals.join(' ').trim();
        if (file === '') throw usageError('file needs the path of a file.');
        return print(io, runFile(createContext(io), file, values['all'] === true), json);
      }
      case 'connect':
      case 'disconnect': {
        const { values, positionals } = parse(
          rest,
          { write: { type: 'boolean' }, user: { type: 'boolean' } },
          true,
        );
        if (values['help'] === true) return help(io);
        if (values['user'] === true)
          throw usageError(
            `${command} works on the project only: user-level hooks are not offered.`,
          );
        const [tool, ...extra] = positionals;
        if (tool === undefined || extra.length > 0 || !isConnectTool(tool))
          throw usageError(`${command} takes one tool: ${CONNECT_TOOLS.join(' or ')}.`);
        const run = command === 'connect' ? runConnect : runDisconnect;
        return print(io, run(createContext(io), tool, { write: values['write'] === true }), json);
      }
      case 'mcp': {
        const { values } = parse(rest, {});
        if (values['help'] === true) return help(io);
        if (startMcp === undefined)
          throw new CliError(
            'mcp',
            'The MCP server is not available in this build.',
            'Reinstall Relaybook.',
          );
        return await startMcp(createContext(io));
      }
      default:
        throw usageError(`There's no command "${command}".`);
    }
  } catch (err) {
    if (err instanceof CliError) {
      if (json)
        io.out(
          `${JSON.stringify({ error: { code: err.code, message: err.message, fix: err.fix } }, null, 2)}\n`,
        );
      else io.err(`relaybook: ${err.message}\n  Fix: ${err.fix}\n`);
      return err.exit;
    }
    // Unexpected: say so without the message, which can quote stored text.
    const name = err instanceof Error ? err.name : 'Error';
    if (json) io.out(`${JSON.stringify({ error: { code: 'internal', message: name } })}\n`);
    else
      io.err(
        `relaybook: something went wrong (${name}).\n  Fix: Run \`relaybook doctor\`, and report it if the problem stays.\n`,
      );
    return EXIT.error;
  }
}

function help(io: Io): number {
  io.out(`${USAGE}\n`);
  return EXIT.ok;
}
