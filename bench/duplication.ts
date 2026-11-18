// How much smaller the index would be if prompt and reply text were held once, in the
// passages, instead of also in each event's payload. It measures the most that change
// could save, on a copy, without changing how Relaybook stores anything.
//   node --conditions=source bench/duplication.ts [--home <dir>]
// The home defaults to the 10,000-session bench store that bench/run.ts builds.

import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { homeAt, openDb } from '@relaybook/core';

/** Bytes per table and index, where this SQLite has the dbstat table; null otherwise. */
function byObject(file: string): Record<string, number> | null {
  const db = openDb(file, { readOnly: true });
  try {
    const rows = db
      .prepare('SELECT name, sum(pgsize) AS bytes FROM dbstat GROUP BY name ORDER BY 2 DESC')
      .all();
    return Object.fromEntries(rows.map((r) => [String(r['name']), Number(r['bytes'])]));
  } catch {
    return null;
  } finally {
    db.close();
  }
}

function main(): void {
  const { values } = parseArgs({ options: { home: { type: 'string' } } });
  const root = values.home ?? path.join(tmpdir(), 'relaybook-bench-10000x200', 'home');
  const home = homeAt(path.resolve(root));
  const work = mkdtempSync(path.join(tmpdir(), 'rb-dup-'));
  try {
    const now = path.join(work, 'now.db');
    const once = path.join(work, 'once.db');
    // VACUUM INTO writes a compact copy, so both sizes are measured the same way.
    const src = openDb(home.index, { readOnly: true });
    src.exec(`VACUUM INTO '${now.replace(/'/g, "''")}'`);
    src.close();

    const db = openDb(now);
    const moved = db
      .prepare(
        "SELECT count(*) AS n, sum(length(json_extract(payload, '$.text'))) AS chars FROM events WHERE kind IN ('prompt', 'reply')",
      )
      .get();
    db.exec(
      "UPDATE events SET payload = json_remove(payload, '$.text') WHERE kind IN ('prompt', 'reply')",
    );
    db.exec(`VACUUM INTO '${once.replace(/'/g, "''")}'`);
    db.close();

    // The UPDATE ran on `now`; measure the untouched size from a fresh copy.
    rmSync(now);
    const again = openDb(home.index, { readOnly: true });
    again.exec(`VACUUM INTO '${now.replace(/'/g, "''")}'`);
    again.close();

    const a = statSync(now).size;
    const b = statSync(once).size;
    const result = {
      home: home.root,
      indexBytes: a,
      textHeldOnceBytes: b,
      savedPercent: Math.round(((a - b) / a) * 1000) / 10,
      promptAndReplyEvents: Number(moved?.['n'] ?? 0),
      textChars: Number(moved?.['chars'] ?? 0),
      byObjectNow: byObject(now),
      byObjectOnce: byObject(once),
    };
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (import.meta.main) main();
