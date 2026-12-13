import { createHash } from 'node:crypto';
import type { Database, Statement } from '../server/db.ts';

export function consolidateFoldId(tier: 'episodic' | 'semantic', sourceIds: readonly string[]): string {
  const hex = createHash('sha256').update(`${tier}\n${sourceIds.join('\n')}`, 'utf8').digest('hex');
  return `fold_${hex.slice(0, 32)}`;
}

export function consolidateFoldBody(
  from: 'working' | 'episodic',
  to: 'episodic' | 'semantic',
  sources: readonly { id: string; body: string }[],
): string {
  return [`fold ${from} ${to}`, ...sources.map(source => `${source.id}\t${source.body}`)].join('\n');
}

type Fold = {
  id: string;
  tier: 'episodic' | 'semantic';
  body: string;
  created_at: string;
  source_ids: string[];
};

type DueRow = {
  id: string;
  tier: string;
  body: string;
  superseded_by: string | null;
  created_at: string;
};

function planFold(
  from: 'working' | 'episodic',
  to: 'episodic' | 'semantic',
  rows: readonly DueRow[],
  now: string,
): Fold {
  const sourceIds = rows.map(row => row.id);
  return {
    id: consolidateFoldId(to, sourceIds),
    tier: to,
    body: consolidateFoldBody(from, to, rows),
    created_at: now,
    source_ids: sourceIds,
  };
}

export async function consolidateMem(
  db: Database,
  opts?: { dryRun?: boolean; now?: string },
): Promise<{ dry_run: boolean; folds: Fold[] }> {
  const dryRun = opts?.dryRun === false ? false : true;
  const now = opts?.now ?? new Date().toISOString();
  const queried = await db.prepare(
    `SELECT id, tier, body, superseded_by, created_at FROM mem_entries
     WHERE superseded_by IS NULL AND created_at < ?
     ORDER BY created_at ASC, id ASC`,
  ).bind(now).all<DueRow>();
  const due = queried.results;
  const working = due.filter(row => row.tier === 'working');
  const episodic = due.filter(row => row.tier === 'episodic');
  const folds: Fold[] = [];
  if (working.length >= 2) folds.push(planFold('working', 'episodic', working, now));
  if (episodic.length >= 2) folds.push(planFold('episodic', 'semantic', episodic, now));
  if (dryRun || folds.length === 0) return { dry_run: dryRun, folds };
  const statements: Statement[] = [];
  for (const fold of folds) {
    const sourceIds = JSON.stringify(fold.source_ids);
    // A run that lost a race to an overlapping run inserts nothing: the fold lands only while every planned source is live.
    statements.push(db.prepare(
      `INSERT INTO mem_entries (id, tier, body, superseded_by, created_at)
       SELECT ?, ?, ?, NULL, ?
       WHERE (SELECT count(*) FROM mem_entries WHERE superseded_by IS NULL AND id IN (SELECT value FROM json_each(?))) = ?
       RETURNING id`,
    ).bind(fold.id, fold.tier, fold.body, fold.created_at, sourceIds, fold.source_ids.length));
    statements.push(db.prepare(
      `UPDATE mem_entries SET superseded_by = ?
       WHERE superseded_by IS NULL AND id IN (SELECT value FROM json_each(?))
         AND EXISTS (SELECT 1 FROM mem_entries WHERE id = ?)`,
    ).bind(fold.id, sourceIds, fold.id));
  }
  const results = await db.batch<{ id: string }>(statements);
  return { dry_run: dryRun, folds: folds.filter((_, index) => (results[index * 2]?.results.length ?? 0) > 0) };
}
