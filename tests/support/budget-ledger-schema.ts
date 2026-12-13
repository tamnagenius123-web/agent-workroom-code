import { readFile } from 'node:fs/promises';
import type { Database } from '../../src/server/db.ts';

async function statements(file: string, db: Database) {
  return (await readFile(`migrations/${file}`, 'utf8')).trim().split(/;\s*\n/).filter(s => s.trim()).map(s => db.prepare(s));
}

/**
 * Fixture schema for the D1 ledger: 0028 (ledger) plus 0086 (cap breach latch). owner_directives is a
 * PK-only stub unless a real one is already loaded, because the real 0045 needs rooms and principals.
 */
export async function applyBudgetLedgerSchema(db: Database): Promise<void> {
  const real = await db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name='owner_directives'").first();
  await db.batch([
    ...await statements('0028_budget_ledger.sql', db),
    ...(real ? [] : [db.prepare('CREATE TABLE owner_directives (id TEXT PRIMARY KEY)')]),
    ...await statements('0086_budget_cap_latch.sql', db),
  ]);
}
