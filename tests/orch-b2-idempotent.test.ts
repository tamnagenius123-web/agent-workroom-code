import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { Miniflare } from 'miniflare';
import type { Database } from '../src/server/db.ts';
import type { MemRow, MemoryTier } from '../src/mem/tiers.ts';
import { consolidateMem } from '../src/mem/consolidate.ts';

const NOW = '2026-10-28T12:00:00.000Z';

type FoldTier = 'episodic' | 'semantic';

type Fold = {
  id: string;
  tier: FoldTier;
  body: string;
  created_at: string;
  source_ids: readonly string[];
};

type ConsolidateResult = {
  dry_run: boolean;
  folds: readonly Fold[];
};

function migrationSql(): string {
  return readFileSync('migrations/0085_mem_tiers.sql', 'utf8');
}

async function applyMigration(db: Database): Promise<void> {
  for (const statement of migrationSql().split(/;\s*\n/).map(part => part.trim()).filter(part => part.length > 0)) {
    await db.prepare(statement).all();
  }
}

async function withDb(run: (db: Database) => Promise<void>): Promise<void> {
  const mf = new Miniflare({ modules: true, script: 'export default { async fetch() { return new Response(null, { status: 204 }); } }',
    compatibilityDate: '2026-07-28', d1Databases: { DB: 'mem1-' + crypto.randomUUID() }, cf: false } as ConstructorParameters<typeof Miniflare>[0]);
  try {
    await mf.ready;
    await run(await mf.getD1Database('DB') as Database);
  } finally {
    await mf.dispose();
  }
}

function insert(db: Database, id: string, tier: MemoryTier, body: string, supersededBy: string | null, createdAt: string) {
  return db.prepare('INSERT INTO mem_entries (id, tier, body, superseded_by, created_at) VALUES (?, ?, ?, ?, ?)').bind(id, tier, body, supersededBy, createdAt).all();
}

async function snapshot(db: Database): Promise<MemRow[]> {
  const queried = await db.prepare('SELECT id, tier, body, superseded_by, created_at FROM mem_entries ORDER BY id').all<MemRow>();
  return queried.results;
}

function sortedIds(ids: readonly string[]): string[] {
  return [...ids].sort();
}

function oneFold(folds: readonly Fold[], tier: FoldTier): Fold {
  const found = folds.filter(fold => fold.tier === tier);
  assert.equal(found.length, 1);
  const fold = found[0];
  assert.ok(fold);
  return fold;
}

test('two due working rows and two due episodic rows fold once and a second apply is a no-op', async () => {
  await withDb(async db => {
    await applyMigration(db);
    await insert(db, 'w1', 'working', 'scratch-a', null, '2026-10-27T08:00:00.000Z');
    await insert(db, 'w2', 'working', 'scratch-b', null, '2026-10-27T09:00:00.000Z');
    await insert(db, 'e1', 'episodic', 'event-a', null, '2026-10-26T08:00:00.000Z');
    await insert(db, 'e2', 'episodic', 'event-b', null, '2026-10-26T09:00:00.000Z');
    const first: ConsolidateResult = await consolidateMem(db, { dryRun: false, now: NOW });
    assert.equal(first.dry_run, false);
    assert.equal(first.folds.length, 2);
    const episodic = oneFold(first.folds, 'episodic');
    const semantic = oneFold(first.folds, 'semantic');
    assert.deepEqual(sortedIds(episodic.source_ids), ['w1', 'w2']);
    assert.deepEqual(sortedIds(semantic.source_ids), ['e1', 'e2']);
    assert.equal(semantic.source_ids.includes(episodic.id), false);
    assert.notEqual(episodic.id, semantic.id);
    assert.ok(episodic.body.length > 0);
    assert.ok(semantic.body.length > 0);
    assert.ok(episodic.created_at.length > 0);
    assert.ok(semantic.created_at.length > 0);
    const afterFirst = await snapshot(db);
    assert.deepEqual(sortedIds(afterFirst.map(row => row.id)), sortedIds(['w1', 'w2', 'e1', 'e2', episodic.id, semantic.id]));
    const second: ConsolidateResult = await consolidateMem(db, { dryRun: false, now: NOW });
    assert.equal(second.dry_run, false);
    assert.deepEqual(second.folds, []);
    assert.deepEqual(await snapshot(db), afterFirst);
    const preview: ConsolidateResult = await consolidateMem(db, { now: NOW });
    assert.deepEqual(preview.folds, []);
  });
});

test('a single due working row does not fold', async () => {
  await withDb(async db => {
    await applyMigration(db);
    await insert(db, 'w1', 'working', 'only', null, '2026-10-27T08:00:00.000Z');
    const before = await snapshot(db);
    const applied: ConsolidateResult = await consolidateMem(db, { dryRun: false, now: NOW });
    assert.equal(applied.dry_run, false);
    assert.deepEqual(applied.folds, []);
    const after = await snapshot(db);
    assert.deepEqual(after, before);
    assert.equal(after[0]?.superseded_by, null);
    assert.equal(after[0]?.tier, 'working');
    assert.equal(after[0]?.id, 'w1');
  });
});

test('a working row timestamped at now is not due so one older working row does not fold', async () => {
  await withDb(async db => {
    await applyMigration(db);
    await insert(db, 'old', 'working', 'past', null, '2026-10-27T08:00:00.000Z');
    await insert(db, 'edge', 'working', 'boundary', null, NOW);
    const before = await snapshot(db);
    const applied: ConsolidateResult = await consolidateMem(db, { dryRun: false, now: NOW });
    assert.equal(applied.dry_run, false);
    assert.deepEqual(applied.folds, []);
    const after = await snapshot(db);
    assert.deepEqual(after, before);
    assert.equal(after.find(row => row.id === 'old')?.superseded_by, null);
    assert.equal(after.find(row => row.id === 'edge')?.superseded_by, null);
    assert.equal(after.find(row => row.id === 'old')?.tier, 'working');
    assert.equal(after.find(row => row.id === 'edge')?.tier, 'working');
  });
});
