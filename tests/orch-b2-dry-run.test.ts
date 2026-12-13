import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { Miniflare } from 'miniflare';
import { consolidateMem, consolidateFoldId, consolidateFoldBody } from '../src/mem/consolidate.ts';
import type { Database } from '../src/server/db.ts';

const NOW = '2026-10-28T12:00:00.000Z';

type MemRow = {
  id: string;
  tier: string;
  body: string;
  superseded_by: string | null;
  created_at: string;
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
    compatibilityDate: '2026-07-28', d1Databases: { DB: 'orchb2-' + crypto.randomUUID() }, cf: false } as ConstructorParameters<typeof Miniflare>[0]);
  try {
    await mf.ready;
    await run(await mf.getD1Database('DB') as Database);
  } finally {
    await mf.dispose();
  }
}

function insert(db: Database, id: string, body: string, createdAt: string) {
  return db.prepare('INSERT INTO mem_entries (id, tier, body, superseded_by, created_at) VALUES (?, ?, ?, ?, ?)').bind(id, 'working', body, null, createdAt).all();
}

async function rowsOf(db: Database): Promise<MemRow[]> {
  const queried = await db.prepare('SELECT id, tier, body, superseded_by, created_at FROM mem_entries ORDER BY created_at ASC, id ASC').all<MemRow>();
  return queried.results;
}

async function assertUnchanged(db: Database, before: readonly MemRow[], foldId: string): Promise<void> {
  const count = await db.prepare('SELECT count(*) AS n FROM mem_entries').all<{ n: number | string }>();
  assert.equal(Number(count.results[0]?.n), before.length);
  assert.deepEqual(await rowsOf(db), before);
  const absent = await db.prepare('SELECT id FROM mem_entries WHERE id = ?').bind(foldId).all<{ id: string }>();
  assert.deepEqual(absent.results, []);
}

function planned(): { dry_run: true; folds: { id: string; tier: 'episodic'; body: string; created_at: string; source_ids: string[] }[] } {
  const sourceIds = ['wrk-b', 'wrk-a'];
  const digest = createHash('sha256').update(`episodic\n${sourceIds.join('\n')}`, 'utf8').digest('hex');
  const id = `fold_${digest.slice(0, 32)}`;
  assert.equal(consolidateFoldId('episodic', sourceIds), id);
  const sources = [
    { id: 'wrk-b', body: 'first scratch' },
    { id: 'wrk-a', body: 'second scratch' },
  ];
  const body = 'fold working episodic\nwrk-b\tfirst scratch\nwrk-a\tsecond scratch';
  assert.equal(consolidateFoldBody('working', 'episodic', sources), body);
  return { dry_run: true, folds: [{ id, tier: 'episodic', body, created_at: NOW, source_ids: sourceIds }] };
}

async function seedDue(db: Database): Promise<MemRow[]> {
  await applyMigration(db);
  await insert(db, 'wrk-b', 'first scratch', '2026-10-27T00:00:00.000Z');
  await insert(db, 'wrk-a', 'second scratch', '2026-10-27T01:00:00.000Z');
  const before = await rowsOf(db);
  assert.deepEqual(before, [
    { id: 'wrk-b', tier: 'working', body: 'first scratch', superseded_by: null, created_at: '2026-10-27T00:00:00.000Z' },
    { id: 'wrk-a', tier: 'working', body: 'second scratch', superseded_by: null, created_at: '2026-10-27T01:00:00.000Z' },
  ]);
  return before;
}

test('dry-run defaults to true, plans one episodic fold, and writes nothing', async () => {
  await withDb(async db => {
    const before = await seedDue(db);
    const expected = planned();
    const fold = expected.folds[0];
    assert.ok(fold);
    const first = await consolidateMem(db, { now: NOW });
    assert.equal(first.dry_run, true);
    assert.deepEqual(first, expected);
    assert.equal(first.folds[0]?.id, fold.id);
    assert.equal(first.folds[0]?.id, consolidateFoldId('episodic', fold.source_ids));
    assert.equal(first.folds[0]?.body, consolidateFoldBody('working', 'episodic', [
      { id: 'wrk-b', body: 'first scratch' },
      { id: 'wrk-a', body: 'second scratch' },
    ]));
    assert.deepEqual(first.folds[0]?.source_ids, ['wrk-b', 'wrk-a']);
    assert.equal(first.folds[0]?.created_at, NOW);
    assert.equal(first.folds[0]?.tier, 'episodic');
    await assertUnchanged(db, before, fold.id);
    const second = await consolidateMem(db, { now: NOW });
    assert.deepEqual(second, first);
    await assertUnchanged(db, before, fold.id);
  });
});

test('explicit dryRun true returns the planned episodic fold and writes nothing', async () => {
  await withDb(async db => {
    const before = await seedDue(db);
    const expected = planned();
    const fold = expected.folds[0];
    assert.ok(fold);
    const explicit = await consolidateMem(db, { dryRun: true, now: NOW });
    assert.equal(explicit.dry_run, true);
    assert.deepEqual(explicit, expected);
    await assertUnchanged(db, before, fold.id);
    const second = await consolidateMem(db, { dryRun: true, now: NOW });
    assert.deepEqual(second, explicit);
    await assertUnchanged(db, before, fold.id);
  });
});
