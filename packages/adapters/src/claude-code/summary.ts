// One-line summaries of Claude Code tool calls, and the test-command table.
//
// A summary says what the call did, from its input only. Tool output is never kept.

/** Longest summary kept. */
export const MAX_SUMMARY = 200;
/** Longest command kept. */
export const MAX_COMMAND = 2_000;

type Input = Readonly<Record<string, unknown>>;

export function oneLine(text: string, max = MAX_SUMMARY): string {
  const t = text.replace(/\s+/g, ' ').trim();
  return t.length <= max ? t : `${t.slice(0, max - 1)}…`;
}

const s = (v: unknown): string => (typeof v === 'string' ? v : '');

/** The first string field of the input, for tools without a known summary. */
function firstString(input: Input): string {
  for (const v of Object.values(input)) if (typeof v === 'string' && v !== '') return v;
  return '';
}

export function summarize(name: string, input: Input): string {
  switch (name) {
    case 'Bash':
      return oneLine(`$ ${s(input['command'])}`);
    case 'Write':
      return oneLine(`write ${s(input['file_path'])}`);
    case 'Edit':
    case 'MultiEdit':
      return oneLine(`edit ${s(input['file_path'])}`);
    case 'NotebookEdit':
      return oneLine(`edit ${s(input['notebook_path'])}`);
    case 'Read':
      return oneLine(`read ${s(input['file_path'])}`);
    case 'Glob':
    case 'Grep':
      return oneLine(`${name.toLowerCase()} ${s(input['pattern'])}`);
    case 'WebFetch':
      return oneLine(`fetch ${s(input['url'])}`);
    case 'WebSearch':
      return oneLine(`search ${s(input['query'])}`);
    case 'Agent':
    case 'Task':
      return oneLine(`subagent ${s(input['subagent_type'])}: ${s(input['description'])}`);
    case 'TodoWrite':
      return 'update the task list';
    default: {
      const first = firstString(input);
      return oneLine(first === '' ? name : `${name} ${first}`);
    }
  }
}

/**
 * Commands that run tests. Matched against each part of a compound command, so
 * `npm ci && npm test` counts.
 */
export const TEST_COMMANDS: readonly RegExp[] = [
  /^(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test(?::\S*)?(?:\s|$)/,
  /^(?:npx\s+|pnpm\s+(?:exec\s+)?|yarn\s+|bunx\s+)?(?:vitest|jest|mocha|ava|tap|playwright\s+test|cypress\s+run)(?:\s|$)/,
  /^node\s+(?:\S+\s+)*--test(?:\s|$)/,
  /^bun\s+test(?:\s|$)/,
  /^deno\s+test(?:\s|$)/,
  /^(?:python3?\s+-m\s+)?(?:pytest|unittest)(?:\s|$)/,
  /^tox(?:\s|$)/,
  /^go\s+test(?:\s|$)/,
  /^cargo\s+(?:test|nextest)(?:\s|$)/,
  /^dotnet\s+test(?:\s|$)/,
  /^(?:mvn|\.\/mvnw)\s+(?:\S+\s+)*(?:test|verify)(?:\s|$)/,
  /^(?:gradle|\.\/gradlew)\s+(?:\S+\s+)*test(?:\s|$)/,
  /^(?:bundle\s+exec\s+)?(?:rspec|rake\s+test)(?:\s|$)/,
  /^(?:vendor\/bin\/)?phpunit(?:\s|$)/,
  /^ctest(?:\s|$)/,
  /^make\s+(?:\S+\s+)*(?:test|check)(?:\s|$)/,
  /^swift\s+test(?:\s|$)/,
  /^mix\s+test(?:\s|$)/,
];

export function isTestCommand(cmd: string): boolean {
  for (const part of cmd.split(/&&|\|\||;|\|/)) {
    const p = part.trim().replace(/^(?:[A-Z_][A-Z0-9_]*=\S*\s+)+/, '');
    if (TEST_COMMANDS.some((re) => re.test(p))) return true;
  }
  return false;
}

/** The exit code in a failed Bash result ("Exit code 3"), or null. */
export function exitCodeOf(text: string): number | null {
  const m = /^(?:Error: )?Exit code (\d{1,3})\b/.exec(text.trim());
  return m?.[1] === undefined ? null : Number(m[1]);
}
