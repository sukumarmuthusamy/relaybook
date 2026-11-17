// Times typed by a person or a tool: a span back from now, or a date.

const UNITS: Record<string, number> = {
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 7 * 86_400_000,
};

/**
 * A span back from now (`30m`, `12h`, `7d`, `2w`), a date (`2026-10-01`) or a date and
 * time in ISO 8601, as ms. A date alone is the start of that day in UTC, or its last
 * millisecond with `endOfDay`. Null when the value is none of these.
 */
export function parseTime(value: string, now: number, endOfDay = false): number | null {
  const span = /^(\d{1,6})([mhdw])$/.exec(value);
  if (span?.[1] !== undefined && span[2] !== undefined)
    return now - Number(span[1]) * (UNITS[span[2]] ?? 0);
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (day !== null) {
    const [y, m, d] = [Number(day[1]), Number(day[2]), Number(day[3])];
    const t = Date.UTC(y, m - 1, d);
    const back = new Date(t);
    if (back.getUTCFullYear() !== y || back.getUTCMonth() !== m - 1 || back.getUTCDate() !== d)
      return null;
    return endOfDay ? t + 86_400_000 - 1 : t;
  }
  if (/^\d{4}-\d{2}-\d{2}T/.test(value)) {
    const t = Date.parse(value);
    return Number.isFinite(t) ? t : null;
  }
  return null;
}
