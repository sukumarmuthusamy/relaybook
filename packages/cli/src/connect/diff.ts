// A small line diff for showing what `connect` would change. Settings files are short, so
// a plain longest-common-subsequence table is enough; a very large file gets a count.

const MAX_LINES = 1_500;
const CONTEXT = 2;

export function diffLines(before: string, after: string): string[] {
  const a = before === '' ? [] : before.split(/\r?\n/);
  const b = after === '' ? [] : after.split(/\r?\n/);
  if (a.length > MAX_LINES || b.length > MAX_LINES)
    return [
      `(${String(Math.abs(b.length - a.length))} lines differ; the file is too long to show)`,
    ];
  const n = a.length;
  const m = b.length;
  const lcs: number[][] = Array.from({ length: n + 1 }, () => Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--) {
      const row = lcs[i];
      const below = lcs[i + 1];
      if (row === undefined || below === undefined) continue;
      row[j] = a[i] === b[j] ? (below[j + 1] ?? 0) + 1 : Math.max(below[j] ?? 0, row[j + 1] ?? 0);
    }
  const ops: { op: ' ' | '+' | '-'; line: string }[] = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) {
      ops.push({ op: ' ', line: a[i] ?? '' });
      i++;
      j++;
    } else if (j < m && (i >= n || (lcs[i]?.[j + 1] ?? 0) >= (lcs[i + 1]?.[j] ?? 0))) {
      ops.push({ op: '+', line: b[j] ?? '' });
      j++;
    } else {
      ops.push({ op: '-', line: a[i] ?? '' });
      i++;
    }
  }
  // Keep the changed lines and a little around them.
  const keep = ops.map((o) => o.op !== ' ');
  const near = keep.map((_, k) => {
    for (let d = -CONTEXT; d <= CONTEXT; d++) if (keep[k + d] === true) return true;
    return false;
  });
  const out: string[] = [];
  let gap = false;
  ops.forEach((o, k) => {
    if (near[k] !== true) {
      gap = true;
      return;
    }
    if (gap && out.length > 0) out.push('  ...');
    gap = false;
    out.push(`${o.op} ${o.line}`);
  });
  return out;
}
