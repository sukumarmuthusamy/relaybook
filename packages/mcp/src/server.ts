// The Relaybook MCP server: relay_search, relay_read and relay_file over stdio.
//
// The server only reads. It opens the index read-only for each call, so a sync or a
// rebuild can run at the same time. Nothing is written to stdout except protocol
// messages; problems go to the log, by code.

import type { CallToolResult } from '@modelcontextprotocol/server';
import { McpServer } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import type { Readable, Writable } from 'node:stream';
import type { Home, Logger, Masker } from '@relaybook/core';
import {
  fileHistory,
  parseTime,
  readPassage,
  search,
  Store,
  StoreError,
  TOOLS,
  VERSION,
} from '@relaybook/core';
import * as z from 'zod';
import { fence } from './fence.ts';
import { renderFile, renderPassage, renderSearch } from './render.ts';

export interface McpOptions {
  home: Home;
  masker: Masker;
  log: Logger;
  /** The current project as the index stores it (masked), or null without one. */
  project: () => string | null;
  now?: () => number;
}

/** Search results per call; less than the CLI allows, to keep responses short. */
export const MCP_LIMIT = 20;

const scope = z
  .enum(['project', 'all'])
  .optional()
  .describe('"project" (the default) searches the current project; "all" searches every project.');

const SEARCH_INPUT = z.object({
  query: z
    .string()
    .min(1)
    .max(500)
    .describe('Words to look for, such as an error message or a file name.'),
  scope,
  tool: z.enum(TOOLS).optional().describe('Only records from this tool, such as claude-code.'),
  since: z
    .string()
    .max(40)
    .optional()
    .describe(
      'Only records active since then: a span such as 7d or 12h, or a date such as 2026-10-01.',
    ),
  asof: z
    .string()
    .max(40)
    .optional()
    .describe('Only records that existed on this date, such as 2026-10-01.'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(MCP_LIMIT)
    .optional()
    .describe(`Results to return, 1 to ${String(MCP_LIMIT)} (default 10).`),
});

const READ_INPUT = z.object({
  ref: z
    .string()
    .regex(/^[0-9a-f]{32}$/)
    .describe('The ref of a record, from relay_search or relay_file.'),
});

const FILE_INPUT = z.object({
  path: z.string().min(1).max(1_000).describe('A full path, or the end of one such as src/app.ts.'),
  scope,
});

function text(header: string, body: string): CallToolResult {
  return {
    content: [{ type: 'text', text: body === '' ? header : `${header}\n\n${fence(body)}` }],
  };
}

function failure(message: string): CallToolResult {
  return { isError: true, content: [{ type: 'text', text: message }] };
}

function withStore(
  o: McpOptions,
  tool: string,
  fn: (store: Store) => CallToolResult,
): CallToolResult {
  let store: Store;
  try {
    store = Store.open(o.home.index, { readOnly: true });
  } catch (err) {
    o.log.warn('mcp.index', { tool, code: err instanceof StoreError ? err.code : 'open' });
    return failure(
      err instanceof StoreError
        ? `${err.message} ${err.fix}`
        : 'The Relaybook index could not be opened. Run `relaybook doctor`.',
    );
  }
  try {
    return fn(store);
  } catch (err) {
    o.log.error('mcp.tool', err, { tool });
    return failure('Relaybook could not answer that. Run `relaybook doctor`.');
  } finally {
    store.close();
  }
}

export function createServer(o: McpOptions): McpServer {
  const server = new McpServer({ name: 'relaybook', version: VERSION });
  const now = o.now ?? Date.now;

  server.registerTool(
    'relay_search',
    {
      title: 'Search past sessions',
      description:
        'Search what earlier coding sessions did: prompts, replies, files edited and commands run. ' +
        'Call it before redoing work, when a past fix, error or decision may be on record. ' +
        'Returns ranked records with a ref for relay_read.',
      inputSchema: SEARCH_INPUT,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (args) =>
      withStore(o, 'relay_search', (store) => {
        const since = args.since === undefined ? undefined : parseTime(args.since, now());
        const asof = args.asof === undefined ? undefined : parseTime(args.asof, now(), true);
        if (since === null)
          return failure(
            `since: "${args.since ?? ''}" isn't a span such as 7d or a date such as 2026-10-01.`,
          );
        if (asof === null)
          return failure(`asof: "${args.asof ?? ''}" isn't a date such as 2026-10-01.`);
        const r = search(store, args.query, {
          project: o.project(),
          allProjects: args.scope === 'all',
          ...(args.tool === undefined ? {} : { tool: args.tool }),
          ...(since === undefined ? {} : { since }),
          ...(asof === undefined ? {} : { asof }),
          limit: args.limit ?? 10,
          marks: ['«', '»'],
        });
        o.log.info('mcp.search', { hits: r.hits.length, direct: r.direct });
        const { header, body } = renderSearch(r);
        return text(header, body);
      }),
  );

  server.registerTool(
    'relay_read',
    {
      title: 'Read a past record',
      description:
        'Read one record from relay_search or relay_file in full: the prompt, the reply, and every ' +
        'tool call, edit and command in it. Secrets were masked when it was stored.',
      inputSchema: READ_INPUT,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (args) =>
      withStore(o, 'relay_read', (store) => {
        const p = readPassage(store, args.ref);
        if (p === null)
          return failure(`There's no record with ref ${args.ref}. Refs come from relay_search.`);
        const { header, body } = renderPassage(p);
        return text(header, body);
      }),
  );

  server.registerTool(
    'relay_file',
    {
      title: 'History of a file',
      description:
        'List the past edits of one file, the sessions that made them, and the commands those ' +
        'sessions ran that name it. Call it before changing a file that may have history.',
      inputSchema: FILE_INPUT,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (args) =>
      withStore(o, 'relay_file', (store) => {
        const masked = o.masker.mask(args.path);
        const f = fileHistory(store, masked, {
          project: o.project(),
          allProjects: args.scope === 'all',
        });
        const { header, body } = renderFile(f);
        return text(header, body);
      }),
  );

  return server;
}

/** Serves over stdin and stdout until stdin closes. Resolves with the exit code. */
export async function serveStdio(
  o: McpOptions,
  input: Readable = process.stdin,
  output: Writable = process.stdout,
): Promise<number> {
  const server = createServer(o);
  const transport = new StdioServerTransport(input, output);
  const closed = new Promise<number>((resolve) => {
    transport.onclose = () => {
      resolve(0);
    };
    input.on('end', () => {
      void server.close().then(() => {
        resolve(0);
      });
    });
  });
  o.log.info('mcp.start', {});
  await server.connect(transport);
  return closed;
}
