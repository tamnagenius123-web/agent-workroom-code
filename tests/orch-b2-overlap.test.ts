import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { Miniflare } from 'miniflare';
import { consolidateMem } from '../src/mem/consolidate.ts';
import { lookupMem, type MemRow } from '../src/mem/tiers.ts';
import type { Database } from '../src/server/db.ts';

// VERIFY-80 P1 (312abfed): run A plans a fold, run B commits an overlapping fold first, then A's batch runs.

async function withDb(run: (db: Database) => Promise<void>): Promise<void> {
  const mf = new Miniflare({ modules: true, script: 'export default { async fetch() { return new Response(null, { status: 204 }); } }',
    compatibilityDate: '2026-07-28', d1Databases: { DB: 'orchb2-' + crypto.randomUUID() }, cf: false } as ConstructorParameters<typeof Miniflare>[0]);
  try {
    await mf.ready;
    const db = await mf.getD1Database('DB') as Database;
    for (const statement of readFileSync('migrations/0085_mem_tiers.sql', 'utf8').split(/;\s*\n/).map(part => part.trim()).filter(part => part.length > 0)) {
      await db.prepare(statement).all();
    }
    await run(db);
  } finally {
    await mf.dispose();
  }
}

function insert(db: Database, id: string, createdAt: string) {
  return db.prepare('INSERT INTO mem_entries (id, tier, body, superseded_by, created_at) VALUES (?, ?, ?, NULL, ?)').bind(id, 'working', 'body-' + id, createdAt).all();
}

async function allRows(db: Database): Promise<MemRow[]> {
  return (await db.prepare('SELECT id, tier, body, superseded_by, created_at FROM mem_entries ORDER BY id').all<MemRow>()).results;
}

// Runs `before` once, just before the wrapped db's first batch reaches D1.
function beforeFirstBatch(db: Database, before: () => Promise<void>): Database {
  let fired = false;
  return new Proxy(db, {
    get(target, prop) {
      if (prop === 'batch') {
        return async (statements: Parameters<Database['batch']>[0]) => {
          if (!fired) {
            fired = true;
            await before();
          }
          return target.batch(statements);
        };
      }
      const value = Reflect.get(target, prop);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

function sourceIdsOf(fold: MemRow): string[] {
  return fold.body.split('\n').slice(1).map(line => line.split('\t')[0] ?? '');
}

test('an overlapping run that commits first leaves the late run with no orphan live fold', async () => {
  await withDb(async db => {
    await insert(db, 'w1', '2026-10-28T01:00:00.000Z');
    await insert(db, 'w2', '2026-10-28T02:00:00.000Z');
    const slowA = beforeFirstBatch(db, async () => {
      await insert(db, 'w3', '2026-10-28T03:00:00.000Z');
      const runB = await consolidateMem(db, { dryRun: false, now: '2026-10-28T12:05:00.000Z' });
      assert.deepEqual(runB.folds.map(fold => fold.source_ids), [['w1', 'w2', 'w3']]);
    });

    const runA = await consolidateMem(slowA, { dryRun: false, now: '2026-10-28T12:00:00.000Z' });

    assert.deepEqual(runA.folds, [], 'run A must not report a fold it did not commit');
    const live = await lookupMem(db, { tier: 'episodic' });
    assert.equal(live.length, 1, 'exactly one live episodic fold');
    const rows = await allRows(db);
    for (const fold of live) {
      const linked = rows.filter(row => row.superseded_by === fold.id).map(row => row.id).sort();
      assert.deepEqual(linked, sourceIdsOf(fold).sort(), 'every listed source is superseded by its fold');
    }
    assert.equal(rows.filter(row => row.tier === 'episodic').length, 1, 'no second episodic row was written');
  });
});

test('a run whose sources were all folded by another run writes nothing', async () => {
  await withDb(async db => {
    await insert(db, 'w1', '2026-10-28T01:00:00.000Z');
    await insert(db, 'w2', '2026-10-28T02:00:00.000Z');
    const slowA = beforeFirstBatch(db, async () => {
      await consolidateMem(db, { dryRun: false, now: '2026-10-28T12:00:00.000Z' });
    });

    const runA = await consolidateMem(slowA, { dryRun: false, now: '2026-10-28T12:00:00.000Z' });

    assert.deepEqual(runA.folds, []);
    assert.equal((await lookupMem(db, { tier: 'episodic' })).length, 1);
    assert.equal((await allRows(db)).length, 3);
  });
});

test('a run that lost only some planned sources links none of the rest', async () => {
  await withDb(async db => {
    await insert(db, 'w0', '2026-10-28T01:00:00.000Z');
    await insert(db, 'w1', '2026-10-28T02:00:00.000Z');
    await insert(db, 'w2', '2026-10-28T09:00:00.000Z');
    const slowA = beforeFirstBatch(db, async () => {
      const runB = await consolidateMem(db, { dryRun: false, now: '2026-10-28T05:00:00.000Z' });
      assert.deepEqual(runB.folds.map(fold => fold.source_ids), [['w0', 'w1']]);
    });

    const runA = await consolidateMem(slowA, { dryRun: false, now: '2026-10-28T12:00:00.000Z' });

    assert.deepEqual(runA.folds, []);
    const rows = await allRows(db);
    assert.equal(rows.find(row => row.id === 'w2')?.superseded_by, null, 'w2 stays live for the next run');
    assert.equal((await lookupMem(db, { tier: 'episodic' })).length, 1);
  });
});

// VERIFY-254 survivor (cfe71eb8): a guard that counts every live row, not only the planned sources, passes the races above
// because they hold no unrelated live rows. Real data does.
test('a late run that lost some sources commits nothing while unrelated live rows exist', async () => {
  await withDb(async db => {
    const other = (id: string, tier: string, createdAt: string) => db.prepare('INSERT INTO mem_entries (id, tier, body, superseded_by, created_at) VALUES (?, ?, ?, NULL, ?)').bind(id, tier, 'body-' + id, createdAt).all();
    await other('s1', 'semantic', '2026-10-27T01:00:00.000Z');
    await other('s2', 'semantic', '2026-10-27T02:00:00.000Z');
    await other('d1', 'owner_decision', '2026-10-27T03:00:00.000Z');
    await insert(db, 'w0', '2026-10-28T01:00:00.000Z');
    await insert(db, 'w1', '2026-10-28T02:00:00.000Z');
    await insert(db, 'w2', '2026-10-28T09:00:00.000Z');
    const slowA = beforeFirstBatch(db, async () => {
      const runB = await consolidateMem(db, { dryRun: false, now: '2026-10-28T05:00:00.000Z' });
      assert.deepEqual(runB.folds.map(fold => fold.source_ids), [['w0', 'w1']]);
    });

    const runA = await consolidateMem(slowA, { dryRun: false, now: '2026-10-28T12:00:00.000Z' });

    assert.deepEqual(runA.folds, [], 'run A commits nothing');
    const rows = await allRows(db);
    assert.equal(rows.find(row => row.id === 'w2')?.superseded_by, null, 'w2 stays live for the next run');
    assert.equal((await lookupMem(db, { tier: 'episodic' })).length, 1, 'exactly one live episodic fold');
    assert.equal(rows.filter(row => row.tier === 'episodic').length, 1, 'no second episodic row was written');
    assert.deepEqual(rows.filter(row => ['s1', 's2', 'd1'].includes(row.id)).map(row => row.superseded_by), [null, null, null]);
  });
});
