import type { Database } from '../server/db.ts';

export const MEMORY_TIERS = ['working', 'episodic', 'semantic', 'owner_decision'] as const;
export type MemoryTier = (typeof MEMORY_TIERS)[number];

export type MemRow = {
  id: string;
  tier: MemoryTier;
  body: string;
  superseded_by: string | null;
  created_at: string;
};

/** Live rows only. A set superseded_by hides the row. tier filters when passed. */
export async function lookupMem(db: Database, opts: { tier?: MemoryTier } = {}): Promise<MemRow[]> {
  const tier = opts.tier ?? null;
  const queried = await db.prepare(
    `SELECT id, tier, body, superseded_by, created_at FROM mem_entries
     WHERE superseded_by IS NULL AND (? IS NULL OR tier = ?)
     ORDER BY created_at DESC, id ASC`,
  ).bind(tier, tier).all<MemRow>();
  return queried.results;
}
