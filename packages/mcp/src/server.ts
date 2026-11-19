// The Relaybook MCP server over stdio: relay_search, relay_read, relay_file and relay_handoff,
// which only read, and relay_review_status and relay_review_submit (see review.ts).
//
// The four history tools open the index read-only for each call, so a sync or a rebuild
// can run at the same time. The one thing the server writes is a record in a project's review
// log, through relay_review_submit; it never writes the index and never takes the data
// folder's writer lock. Nothing is written to stdout except protocol messages; problems go
// to the log, by code.

import type { CallToolResult } from '@modelcontextprotocol/server';
import { McpServer } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import type { Readable, Writable } from 'node:stream';
import type { Adapter, Home, Logger, Masker, ProjectResolver } from '@relaybook/core';
import {
  fence,
  fileHistory,
  HandoffError,
  MIN_BUDGET,
  parseTime,
  produceHandoff,
  readPassage,
  search,
  Store,
  StoreError,
  TOOLS,
  VERSION,
} from '@relaybook/core';
import * as z from 'zod';

import { renderFile, renderPassage, renderSearch } from './render.ts';
import { registerReviewTools } from './review.ts';

export interface McpOptions {
  home: Home;
  masker: Masker;
  log: Logger;
  /** The current project as the index stores it (masked), or null without one. */
  project: () => string | null;
  /**
   * The project for the review tools, when that needs more care than `project`: null when it
   * can't be told (see `reviewProject` in the CLI). Left out, `project` is used.
   */
  reviewProject?: () => string | null;
  /** What relay_handoff needs beyond the index: the live read, the folder and the projects. */
  handoff?: {
    adapters: () => Adapter[];
    cwd: string;
    projects: ProjectResolver;
    /** From config.json; the default when left out. */
    ambiguityWindowMs?: number;
  };
  now?: () => number;
  /** Replaced in tests: how long the review lock is waited for. */
  reviewLock?: { waitMs?: number; pollMs?: number };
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

/** The most estimated tokens a handoff returns over MCP. */
export const MCP_HANDOFF_BUDGET = 8_000;

const HANDOFF_INPUT = z.object({
  session: z
    .string()
    .regex(/^[A-Za-z0-9._-]{1,200}$/)
    .optional()
    .describe(
      'Hand off from this session: a full id, or the start of one (8 or more characters). ' +
        'Leave it out to take the newest session that is not active.',
    ),
  tool: z.enum(TOOLS).optional().describe('Only sessions from this tool, such as codex.'),
  budget: z
    .number()
    .int()
    .min(MIN_BUDGET)
    .max(MCP_HANDOFF_BUDGET)
    .optional()
    .describe(
      `Size in estimated tokens, ${String(MIN_BUDGET)} to ${String(MCP_HANDOFF_BUDGET)} (default 1500).`,
    ),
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

  server.registerTool(
    'relay_handoff',
    {
      title: 'Hand off from an earlier session',
      description:
        'Where an earlier session in this project left off, from this tool or another: its asks, ' +
        'files edited, last test and uncommitted files. Sessions active in the last few minutes ' +
        'are skipped, since one is probably this one. If several could be meant it lists them: ' +
        'call it again with a session id.',
      inputSchema: HANDOFF_INPUT,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args) => {
      const h = o.handoff;
      if (h === undefined)
        return failure('Handoff is not set up in this server. Run `relaybook doctor`.');
      try {
        const made = await produceHandoff({
          home: o.home,
          adapters: h.adapters(),
          masker: o.masker,
          cwd: h.cwd,
          projects: h.projects,
          now,
          target: 'mcp',
          budgetTokens: args.budget ?? 1_500,
          pick: 'mcp',
          skipActive: true,
          ...(h.ambiguityWindowMs === undefined ? {} : { ambiguityWindowMs: h.ambiguityWindowMs }),
          ...(args.session === undefined ? {} : { session: args.session }),
          ...(args.tool === undefined ? {} : { tool: args.tool }),
        });
        o.log.info('mcp.handoff', { status: made.status });
        const header =
          made.status === 'chosen'
            ? 'Handoff from an earlier session in this project.'
            : made.status === 'ambiguous'
              ? 'More than one earlier session could be meant, so no packet was built.'
              : 'There is no earlier session to hand off from.';
        return {
          content: [
            {
              type: 'text',
              text: `${header}

${made.text}`,
            },
          ],
        };
      } catch (err) {
        if (err instanceof HandoffError) {
          const same = err.matches.map((m) => `${m.tool} ${m.session}`).join(', ');
          return failure(
            `${err.message}${same === '' ? '' : ` They are: ${same}.`} Call relay_handoff without a session to list the candidates.`,
          );
        }
        if (err instanceof StoreError) {
          o.log.warn('mcp.index', { tool: 'relay_handoff', code: err.code });
          return failure(`${err.message} ${err.fix}`);
        }
        o.log.error('mcp.tool', err, { tool: 'relay_handoff' });
        return failure('Relaybook could not answer that. Run `relaybook doctor`.');
      }
    },
  );

  registerReviewTools(server, o);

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
