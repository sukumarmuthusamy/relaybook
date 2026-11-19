// The tools whose rules files Relaybook can keep in step with `.relaybook/rules.md`.
// The list lives here and nowhere else: a repository can't name a path to write to.

export const TARGETS = [
  { id: 'claude-code', rel: 'CLAUDE.md', label: 'Claude Code' },
  { id: 'codex', rel: 'AGENTS.md', label: 'Codex' },
] as const;

export type TargetId = (typeof TARGETS)[number]['id'];
export type Target = (typeof TARGETS)[number];

export const TARGET_IDS: readonly TargetId[] = TARGETS.map((t) => t.id);

export function isTargetId(value: string): value is TargetId {
  return TARGETS.some((t) => t.id === value);
}

export function targetById(id: TargetId): Target {
  const found = TARGETS.find((t) => t.id === id);
  if (found === undefined) throw new Error(`unknown rules target: ${id}`);
  return found;
}

/**
 * A name in `names` that is the target's file spelt with other letter case (`claude.md` for
 * `CLAUDE.md`), or null. On a case-sensitive disk that is a different file, and on a
 * case-insensitive one it is the same file, so either way Relaybook declines to guess.
 */
export function caseVariant(names: readonly string[], rel: string): string | null {
  const lower = rel.toLowerCase();
  return names.find((n) => n !== rel && n.toLowerCase() === lower) ?? null;
}
