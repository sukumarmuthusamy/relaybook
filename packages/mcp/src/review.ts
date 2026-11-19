// The review tools: relay_review_status reads, relay_review_submit files findings.
//
// These are the only tools that write, and they write one thing: a record in the project's
// review log, under that log's own lock. Neither tool resolves, dismisses or deletes a
// finding; that is the builder's call, through the CLI. What a reviewer sends is untrusted:
// it's validated, cleaned and masked before it's stored, and what comes back out is fenced.

import type { CallToolResult, McpServer } from '@modelcontextprotocol/server';
import type { FindingState, Masker, ReviewState } from '@relaybook/core';
import {
  clip,
  countBySeverity,
  countsText,
  fence,
  findingLine,
  isRid,
  normalizeId,
  parseSubmission,
  readReviewLog,
  resolvePrefix,
  REVIEW_LIMITS,
  ReviewError,
  reviewLogFile,
  sanitizeLine,
  sanitizeText,
  SEVERITIES,
  submitFindings,
  TOOLS,
} from '@relaybook/core';
import * as z from 'zod';

import type { McpOptions } from './server.ts';

/** Findings listed in one status answer. */
export const STATUS_LIST_LIMIT = 50;
const LIST_TEXT = 300;

const STATUS_INPUT = z.object({
  review_id: z
    .string()
    .min(1)
    .max(64)
    .optional()
    .describe(
      'A review id such as r4K7Q2XM, or the start of one. Leave it out to see open findings.',
    ),
  brief: z
    .boolean()
    .optional()
    .describe('With review_id: include the brief the builder wrote for this review.'),
});

const FINDING_INPUT = z.strictObject({
  severity: z.enum(SEVERITIES).describe('high, medium or low.'),
  file: z.string().min(1).max(REVIEW_LIMITS.file).optional().describe('Path of the file, if any.'),
  line: z
    .number()
    .int()
    .min(1)
    .max(REVIEW_LIMITS.lineMax)
    .optional()
    .describe('Line in that file; needs file.'),
  text: z
    .string()
    .min(1)
    .max(REVIEW_LIMITS.text)
    .describe('What is wrong and why it matters, in plain text.'),
});

const SUBMIT_INPUT = z.strictObject({
  review_id: z.string().min(1).max(64).describe('The review id from the brief.'),
  reviewer: z.enum(TOOLS).describe('The tool you are, such as codex or claude-code.'),
  head: z
    .string()
    .max(64)
    .optional()
    .describe('The commit you reviewed, if it is not the one in the brief.'),
  findings: z
    .array(FINDING_INPUT)
    .min(1)
    .max(REVIEW_LIMITS.findingsPerCall)
    .describe(`1 to ${String(REVIEW_LIMITS.findingsPerCall)} findings.`),
});

/**
 * A reply: the header, and the body inside the fence. Both are cleaned of control and
 * bidirectional characters and masked with the rules in force now, so a rule added after a
 * finding was stored covers it, and a record edited by hand can't carry a secret out.
 */
function text(masker: Masker, header: string, body: string): CallToolResult {
  const clean = (t: string): string => masker.mask(sanitizeText(t));
  const h = clean(header);
  return {
    content: [{ type: 'text', text: body === '' ? h : `${h}\n\n${fence(clean(body))}` }],
  };
}

function failure(message: string): CallToolResult {
  return { isError: true, content: [{ type: 'text', text: message }] };
}

const refusalText = (err: ReviewError): string =>
  `${err.message}${err.fix === '' ? '' : ` ${err.fix}`}`;

const iso = (at: number): string => new Date(at).toISOString();

function branchOf(r: ReviewState): string {
  return r.request.branch === null
    ? 'none (detached HEAD)'
    : clip(sanitizeLine(r.request.branch), 200);
}

function openIn(r: ReviewState): FindingState[] {
  return r.findings.filter((f) => f.status === 'open');
}

/** Open findings first, then the rest, each group in the order they were filed. */
const openFirst = (fs: FindingState[]): FindingState[] => [
  ...fs.filter((f) => f.status === 'open'),
  ...fs.filter((f) => f.status !== 'open'),
];

function overview(reviews: ReviewState[]): { header: string; body: string } {
  const withOpen = reviews.filter((r) => openIn(r).length > 0);
  const all = withOpen.flatMap(openIn);
  if (all.length === 0) return { header: 'No open review findings in this project.', body: '' };
  const lines: string[] = ['Reviews with open findings:'];
  for (const r of withOpen) {
    const to = r.request.toTool === null ? '' : `, requested for ${r.request.toTool}`;
    lines.push(
      `- ${r.rid}  branch ${branchOf(r)}${to}  ${String(openIn(r).length)} open of ${String(r.findings.length)}`,
    );
  }
  lines.push('', 'Open findings, newest review first:');
  const shown = all.slice(0, STATUS_LIST_LIMIT);
  for (const f of shown) lines.push(findingLine(f, { textMax: LIST_TEXT, id: true }));
  if (all.length > shown.length)
    lines.push(`... ${String(all.length - shown.length)} more; pass review_id to see one review.`);
  return {
    header: `${String(all.length)} open finding${all.length === 1 ? '' : 's'} (${countsText(countBySeverity(all))}) in ${String(withOpen.length)} review${withOpen.length === 1 ? '' : 's'}.`,
    body: lines.join('\n'),
  };
}

function detail(r: ReviewState, brief: boolean): { header: string; body: string } {
  const open = openIn(r).length;
  const q = r.request;
  const lines = [
    `Review id: ${r.rid}`,
    `Requested: ${iso(q.at)}${q.toTool === null ? '' : ` for ${q.toTool}`}`,
    `Branch: ${branchOf(r)}`,
    `Base: ${clip(sanitizeLine(q.base.ref), 200)} (merge-base ${q.base.sha.slice(0, 12)})`,
    `Head: ${q.head.slice(0, 12)}${q.dirty ? ' (uncommitted changes existed)' : ''}`,
    '',
  ];
  if (r.findings.length === 0) lines.push('No findings have been filed yet.');
  else {
    lines.push('Findings, open first:');
    const shown = openFirst(r.findings).slice(0, STATUS_LIST_LIMIT);
    for (const f of shown)
      lines.push(findingLine(f, { textMax: LIST_TEXT, id: true, state: true }));
    if (r.findings.length > shown.length)
      lines.push(`... ${String(r.findings.length - shown.length)} more.`);
  }
  if (brief) lines.push('', '--- Brief ---', sanitizeText(q.brief));
  return {
    header: `Review ${r.rid}: ${String(r.findings.length)} finding${r.findings.length === 1 ? '' : 's'}, ${String(open)} open.`,
    body: lines.join('\n'),
  };
}

export function registerReviewTools(server: McpServer, o: McpOptions): void {
  const now = o.now ?? Date.now;
  /** Everything that leaves is cleaned and masked again: the log may hold more than it did when it was written. */
  const clean = (t: string): string => o.masker.mask(sanitizeText(t));
  const fail = (message: string): CallToolResult => failure(clean(message));

  /** The review log of the current project, or the answer to give when there isn't one. */
  const logOf = (): { file: string; project: string } | CallToolResult => {
    const project = (o.reviewProject ?? o.project)();
    if (project === null)
      return fail(
        'Relaybook does not know a project for this folder, or git did not answer in time. Start the tool inside the repository that is being reviewed.',
      );
    return { file: reviewLogFile(o.home, project), project };
  };

  server.registerTool(
    'relay_review_status',
    {
      title: 'Status of code reviews',
      description:
        'Open review findings for this project, or one review in full. Pass review_id (and ' +
        'brief: true) to read the brief the builder wrote for you before you review.',
      inputSchema: STATUS_INPUT,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (args) => {
      const where = logOf();
      if ('content' in where) return where;
      try {
        const log = readReviewLog(where.file, where.project);
        if (args.review_id === undefined) {
          const { header, body } = overview(log.reviews);
          return text(o.masker, header, body);
        }
        const id = normalizeId(args.review_id);
        const r = resolvePrefix(
          id,
          log.reviews.map((x) => x.rid),
        );
        if (r.kind === 'many')
          return fail(
            `"${clip(sanitizeLine(args.review_id), 40)}" starts more than one review. Give more of the id.`,
          );
        const review = r.kind === 'one' ? log.byRid.get(r.id) : undefined;
        if (review === undefined)
          return fail(
            `There is no review ${clip(sanitizeLine(args.review_id), 40)} in this project. Call relay_review_status without review_id to list them.`,
          );
        const { header, body } = detail(review, args.brief === true);
        return text(o.masker, header, body);
      } catch (err) {
        if (err instanceof ReviewError) return fail(refusalText(err));
        o.log.error('mcp.tool', err, { tool: 'relay_review_status' });
        return fail('Relaybook could not answer that. Run `relaybook doctor`.');
      }
    },
  );

  server.registerTool(
    'relay_review_submit',
    {
      title: 'File review findings',
      description:
        'File findings for a review. They are stored and shown to the builder in their next ' +
        'session. Sending the same finding again adds nothing. This cannot resolve or change a ' +
        'finding.',
      inputSchema: SUBMIT_INPUT,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      const where = logOf();
      if ('content' in where) return where;
      // The same checks as `relaybook review import`, whatever the schema let through.
      const parsed = parseSubmission({
        ...args,
        findings: args.findings.map((f) => ({
          severity: f.severity,
          ...(f.file === undefined ? {} : { file: f.file }),
          ...(f.line === undefined ? {} : { line: f.line }),
          text: f.text,
        })),
      });
      if (!parsed.ok) return fail(`${parsed.error} Nothing was filed.`);
      if (!isRid(parsed.value.review_id))
        return fail('review_id is not a review id. Copy it from the brief.');
      // The client's own name from the initialize handshake. The per-request envelope that
      // replaces this accessor carries no client fields in this SDK version.
      // eslint-disable-next-line @typescript-eslint/no-deprecated
      const client = server.server.getClientVersion()?.name ?? 'unknown';
      try {
        const r = await submitFindings(
          {
            home: o.home,
            masker: o.masker,
            project: where.project,
            now,
            ...(o.reviewLock === undefined ? {} : { lock: o.reviewLock }),
          },
          parsed.value,
          client,
        );
        const fresh = r.findings.filter((f) => f.status === 'new').length;
        o.log.info('mcp.review.submit', { new: fresh, existing: r.findings.length - fresh });
        const lines = [
          fresh === 0
            ? 'Nothing new: every finding was already on record.'
            : `Filed ${String(fresh)} new finding${fresh === 1 ? '' : 's'} on review ${r.rid}.`,
          ...r.findings.map((f, i) => `${String(i + 1)}. ${f.fid} (${f.status})`),
          ...r.warnings.map((w) => `Warning: ${w}`),
        ];
        return { content: [{ type: 'text', text: clean(lines.join('\n')) }] };
      } catch (err) {
        if (err instanceof ReviewError) return fail(refusalText(err));
        o.log.error('mcp.tool', err, { tool: 'relay_review_submit' });
        return fail('Relaybook could not file that. Run `relaybook doctor`.');
      }
    },
  );
}
