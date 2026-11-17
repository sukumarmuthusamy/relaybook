// A check for user masking rules: refuses the regex shapes that can take exponential
// or polynomial time to fail on a long input.
//
// A JavaScript regex can't be interrupted, so a slow user rule would stall every sync.
// This doesn't prove a pattern is fast. It refuses the usual causes:
//   - unbounded repetition: `*`, `+`, `{n,}`
//   - repetition inside repetition: `(a{1,9}){1,9}`
//   - a repeated group with alternatives: `(a|ab){1,30}`
//   - back-references: `\1`, `\k<name>`
// Bounded repetition of a single item, `[a-z0-9]{32}`, is fine, and so is `?` on a group.

/** Why the pattern is refused, or null when it passes. */
export function patternRisk(pattern: string): string | null {
  interface Frame {
    repeats: boolean;
    alternates: boolean;
  }
  const stack: Frame[] = [{ repeats: false, alternates: false }];
  const top = (): Frame => stack[stack.length - 1] ?? { repeats: false, alternates: false };

  /** Reads a quantifier at `i`: its length, and whether it can repeat more than once. */
  function quantifier(i: number): { len: number; many: boolean; unbounded: boolean } | null {
    const c = pattern[i];
    let q: { len: number; many: boolean; unbounded: boolean } | null = null;
    if (c === '*' || c === '+') q = { len: 1, many: true, unbounded: true };
    else if (c === '?') q = { len: 1, many: false, unbounded: false };
    else if (c === '{') {
      const m = /^\{(\d+)(,(\d*))?\}/.exec(pattern.slice(i));
      if (m !== null) {
        const min = Number(m[1]);
        const max = m[2] === undefined ? min : m[3] === '' ? Infinity : Number(m[3]);
        q = { len: m[0].length, many: max > 1, unbounded: max === Infinity };
      }
    }
    // A lazy marker after the quantifier.
    if (q !== null && pattern[i + q.len] === '?') q.len++;
    return q;
  }

  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    let atomEnd: number;
    let group: Frame | null = null;
    if (c === '\\') {
      const next = pattern[i + 1] ?? '';
      if (/[1-9]/.test(next) || (next === 'k' && pattern[i + 2] === '<')) {
        return 'it uses a back-reference';
      }
      i++;
      atomEnd = i;
    } else if (c === '[') {
      let j = i + 1;
      if (pattern[j] === '^') j++;
      if (pattern[j] === ']') j++;
      for (; j < pattern.length && pattern[j] !== ']'; j++) if (pattern[j] === '\\') j++;
      i = j;
      atomEnd = i;
    } else if (c === '(') {
      stack.push({ repeats: false, alternates: false });
      // Skip the group's prefix: `?:`, `?=`, `?!`, `?<=`, `?<!` or `?<name>`.
      if (pattern[i + 1] === '?') {
        const m = /^\?(?::|=|!|<=|<!|<[A-Za-z_$][\w$]*>)/.exec(pattern.slice(i + 1));
        if (m !== null) i += m[0].length;
      }
      continue;
    } else if (c === ')') {
      group = stack.pop() ?? null;
      if (group === null || stack.length === 0) return 'its parentheses are unbalanced';
      atomEnd = i;
    } else if (c === '|') {
      top().alternates = true;
      continue;
    } else {
      atomEnd = i;
    }

    const q = quantifier(atomEnd + 1);
    if (q !== null) {
      if (q.unbounded) return 'it has unbounded repetition (*, + or {n,}); give a maximum';
      if (q.many && group?.repeats === true) return 'it repeats a group that repeats inside';
      if (q.many && group?.alternates === true) return 'it repeats a group with alternatives';
      if (q.many) top().repeats = true;
      i = atomEnd + q.len;
    }
    if (group?.repeats === true) top().repeats = true;
  }
  return stack.length === 1 ? null : 'its parentheses are unbalanced';
}
