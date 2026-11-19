// Parsing the options of a command, shared by main.ts and the commands with sub-commands.

import { parseArgs } from 'node:util';
import { CliError, EXIT } from './io.ts';

export function usageError(message: string): CliError {
  return new CliError(
    'usage',
    message,
    'Run `relaybook --help` for the commands and options.',
    EXIT.usage,
  );
}

export type Options = NonNullable<Parameters<typeof parseArgs>[0]>['options'];

export function parse(
  args: readonly string[],
  options: Options,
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
