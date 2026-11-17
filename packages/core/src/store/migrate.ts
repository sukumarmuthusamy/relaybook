// Applies schema migrations in order, each in its own transaction with the matching
// user_version, so a failed migration leaves the index at the version before it.

import type { Db } from './driver.ts';
import { StoreError } from './driver.ts';
import type { Migration } from './schema.ts';
import { MIGRATIONS } from './schema.ts';

export function schemaVersion(db: Db): number {
  const v = db.prepare('PRAGMA user_version').get()?.['user_version'];
  return typeof v === 'number' ? v : Number(v ?? 0);
}

/** Brings the index up to the latest version. Returns the versions it applied. */
export function migrate(db: Db, migrations: readonly Migration[] = MIGRATIONS): number[] {
  migrations.forEach((m, i) => {
    if (m.version !== i + 1) throw new Error(`migration ${m.name} is out of order`);
  });
  const latest = migrations.length;
  const current = schemaVersion(db);
  if (current > latest) {
    throw new StoreError(
      'index-newer',
      `The index has schema version ${String(current)}, and this Relaybook knows up to ${String(latest)}.`,
      'Update Relaybook, or run `relaybook rebuild` to recreate the index from the journal.',
    );
  }
  const applied: number[] = [];
  for (const m of migrations.slice(current)) {
    db.transaction(() => {
      db.exec(m.sql);
      db.exec(`PRAGMA user_version = ${String(m.version)}`);
    });
    applied.push(m.version);
  }
  return applied;
}
