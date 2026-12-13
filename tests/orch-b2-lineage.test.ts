import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { Miniflare } from 'miniflare';
import { consolidateFoldBody, consolidateFoldId, consolidateMem } from '../src/mem/consolidate.ts';
import { lookupMem, type MemRow, type MemoryTier } from '../src/mem/tiers.ts';
import type { Database } from '../src/server/db.ts';

const NOW = '2026-10-28T12:00:00.000Z';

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

async function countRows(db: Database): Promise<number> {
  const count = await db.prepare('SELECT count(*) AS n FROM mem_entries').all<{ n: number | string }>();
  return Number(count.results[0]?.n);
}

async function readRow(db: Database, id: string): Promise<MemRow> {
  const queried = await db.prepare('SELECT id, tier, body, superseded_by, created_at FROM mem_entries WHERE id = ?').bind(id).all<MemRow>();
  const found = queried.results[0];
  assert.ok(found);
  return found;
}

async function allRows(db: Database): Promise<MemRow[]> {
  const queried = await db.prepare('SELECT id, tier, body, superseded_by, created_at FROM mem_entries ORDER BY created_at ASC, id ASC').all<MemRow>();
  return queried.results;
}

async function apply(db: Database) {
  return consolidateMem(db, { dryRun: false, now: NOW });
}

test('working rows stay after an episodic fold sets superseded_by', async () => {
  await withDb(async db => {
    await applyMigration(db);
    await insert(db, 'a', 'working', 'late', null, '2026-10-27T01:00:00.000Z');
    await insert(db, 'b', 'working', 'early', null, '2026-10-27T00:00:00.000Z');
    assert.equal(await countRows(db), 2);
    const sourceIds = ['b', 'a'];
    const sources = [
      { id: 'b', body: 'early' },
      { id: 'a', body: 'late' },
    ];
    const hashed = `fold_${createHash('sha256').update(`episodic\n${sourceIds.join('\n')}`, 'utf8').digest('hex').slice(0, 32)}`;
    assert.equal(consolidateFoldId('episodic', sourceIds), hashed);
    const body = consolidateFoldBody('working', 'episodic', sources);
    const applied = await apply(db);
    assert.equal(applied.dry_run, false);
    assert.equal(applied.folds.length, 1);
    const fold = applied.folds[0];
    assert.ok(fold);
    assert.equal(fold.id, hashed);
    assert.equal(fold.tier, 'episodic');
    assert.equal(fold.body, body);
    assert.equal(fold.created_at, NOW);
    assert.deepEqual(fold.source_ids, sourceIds);
    assert.equal(await countRows(db), 3);
    assert.deepEqual(await readRow(db, 'b'), {
      id: 'b', tier: 'working', body: 'early', superseded_by: hashed, created_at: '2026-10-27T00:00:00.000Z',
    });
    assert.deepEqual(await readRow(db, 'a'), {
      id: 'a', tier: 'working', body: 'late', superseded_by: hashed, created_at: '2026-10-27T01:00:00.000Z',
    });
    assert.deepEqual(await readRow(db, hashed), {
      id: hashed, tier: 'episodic', body, superseded_by: null, created_at: NOW,
    });
    const present = await db.prepare('SELECT id FROM mem_entries WHERE id IN (?, ?) ORDER BY id ASC').bind('a', 'b').all<{ id: string }>();
    assert.deepEqual(present.results.map(row => row.id), ['a', 'b']);
    const live = await lookupMem(db);
    assert.deepEqual(live.map(row => row.id), [hashed]);
    assert.equal(live[0]?.tier, 'episodic');
    assert.equal(live[0]?.superseded_by, null);
    assert.equal(live[0]?.body, body);
    assert.equal(live[0]?.created_at, NOW);
  });
});

test('same created_at working rows fold in id order', async () => {
  await withDb(async db => {
    await applyMigration(db);
    const createdAt = '2026-10-27T04:00:00.000Z';
    await insert(db, 'b', 'working', 'beta', null, createdAt);
    await insert(db, 'a', 'working', 'alpha', null, createdAt);
    const sourceIds = ['a', 'b'];
    const sources = [
      { id: 'a', body: 'alpha' },
      { id: 'b', body: 'beta' },
    ];
    const body = consolidateFoldBody('working', 'episodic', sources);
    const applied = await apply(db);
    assert.equal(applied.dry_run, false);
    assert.equal(applied.folds.length, 1);
    const fold = applied.folds[0];
    assert.ok(fold);
    assert.deepEqual(fold.source_ids, sourceIds);
    assert.equal(fold.id, consolidateFoldId('episodic', sourceIds));
    assert.equal(fold.body, body);
    assert.deepEqual(fold.body.split('\n'), ['fold working episodic', 'a\talpha', 'b\tbeta']);
    assert.equal(await countRows(db), 3);
    assert.deepEqual(await readRow(db, 'a'), {
      id: 'a', tier: 'working', body: 'alpha', superseded_by: fold.id, created_at: createdAt,
    });
    assert.deepEqual(await readRow(db, 'b'), {
      id: 'b', tier: 'working', body: 'beta', superseded_by: fold.id, created_at: createdAt,
    });
    assert.deepEqual(await readRow(db, fold.id), {
      id: fold.id, tier: 'episodic', body, superseded_by: null, created_at: NOW,
    });
    const present = await db.prepare('SELECT id FROM mem_entries WHERE id IN (?, ?) ORDER BY id ASC').bind('b', 'a').all<{ id: string }>();
    assert.deepEqual(present.results.map(row => row.id), ['a', 'b']);
  });
});

test('episodic rows stay after a semantic fold and lookup hides them', async () => {
  await withDb(async db => {
    await applyMigration(db);
    await insert(db, 'n', 'episodic', 'noon', null, '2026-10-26T01:00:00.000Z');
    await insert(db, 'm', 'episodic', 'morning', null, '2026-10-26T00:00:00.000Z');
    const sourceIds = ['m', 'n'];
    const sources = [
      { id: 'm', body: 'morning' },
      { id: 'n', body: 'noon' },
    ];
    const hashed = `fold_${createHash('sha256').update(`semantic\n${sourceIds.join('\n')}`, 'utf8').digest('hex').slice(0, 32)}`;
    assert.equal(consolidateFoldId('semantic', sourceIds), hashed);
    const body = consolidateFoldBody('episodic', 'semantic', sources);
    const applied = await apply(db);
    assert.equal(applied.dry_run, false);
    assert.equal(applied.folds.length, 1);
    const fold = applied.folds[0];
    assert.ok(fold);
    assert.equal(fold.id, hashed);
    assert.equal(fold.tier, 'semantic');
    assert.equal(fold.body, body);
    assert.equal(fold.created_at, NOW);
    assert.deepEqual(fold.source_ids, sourceIds);
    assert.equal(await countRows(db), 3);
    assert.deepEqual(await readRow(db, 'm'), {
      id: 'm', tier: 'episodic', body: 'morning', superseded_by: hashed, created_at: '2026-10-26T00:00:00.000Z',
    });
    assert.deepEqual(await readRow(db, 'n'), {
      id: 'n', tier: 'episodic', body: 'noon', superseded_by: hashed, created_at: '2026-10-26T01:00:00.000Z',
    });
    assert.deepEqual(await readRow(db, hashed), {
      id: hashed, tier: 'semantic', body, superseded_by: null, created_at: NOW,
    });
    const semantic = await lookupMem(db, { tier: 'semantic' });
    assert.deepEqual(semantic.map(row => row.id), [hashed]);
    assert.equal(semantic[0]?.tier, 'semantic');
    assert.equal(semantic[0]?.body, body);
    assert.equal(semantic[0]?.created_at, NOW);
    assert.equal(semantic[0]?.superseded_by, null);
    assert.deepEqual(await lookupMem(db, { tier: 'episodic' }), []);
    const present = await db.prepare('SELECT id FROM mem_entries WHERE id IN (?, ?) ORDER BY id ASC').bind('m', 'n').all<{ id: string }>();
    assert.deepEqual(present.results.map(row => row.id), ['m', 'n']);
  });
});

test('owner_decision rows are not folded or deleted', async () => {
  await withDb(async db => {
    await applyMigration(db);
    await insert(db, 'od-a', 'owner_decision', 'decide-a', null, '2026-10-27T01:00:00.000Z');
    await insert(db, 'od-b', 'owner_decision', 'decide-b', null, '2026-10-27T02:00:00.000Z');
    const before = await allRows(db);
    assert.equal(before.length, 2);
    const applied = await apply(db);
    assert.equal(applied.dry_run, false);
    assert.deepEqual(applied.folds, []);
    assert.equal(await countRows(db), 2);
    assert.deepEqual(await allRows(db), before);
    assert.equal((await readRow(db, 'od-a')).superseded_by, null);
    assert.equal((await readRow(db, 'od-b')).superseded_by, null);
    assert.deepEqual((await lookupMem(db)).map(row => row.id), ['od-b', 'od-a']);
    assert.deepEqual((await lookupMem(db, { tier: 'owner_decision' })).map(row => row.id), ['od-b', 'od-a']);
  });
});

test('live semantic rows are not folded or updated', async () => {
  await withDb(async db => {
    await applyMigration(db);
    await insert(db, 's-a', 'semantic', 'fact-a', null, '2026-10-27T01:00:00.000Z');
    await insert(db, 's-b', 'semantic', 'fact-b', null, '2026-10-27T02:00:00.000Z');
    const before = await allRows(db);
    assert.equal(before.length, 2);
    const applied = await apply(db);
    assert.equal(applied.dry_run, false);
    assert.deepEqual(applied.folds, []);
    assert.equal(await countRows(db), 2);
    assert.deepEqual(await allRows(db), before);
    assert.equal((await readRow(db, 's-a')).superseded_by, null);
    assert.equal((await readRow(db, 's-b')).superseded_by, null);
    assert.equal((await readRow(db, 's-a')).tier, 'semantic');
    assert.equal((await readRow(db, 's-b')).tier, 'semantic');
    assert.deepEqual((await lookupMem(db, { tier: 'semantic' })).map(row => row.id), ['s-b', 's-a']);
  });
});

test('an already superseded working row is not a fold source and keeps superseded_by', async () => {
  await withDb(async db => {
    await applyMigration(db);
    await insert(db, 'keep', 'semantic', 'canon', null, '2026-10-20T00:00:00.000Z');
    await insert(db, 'gone', 'working', 'old-scratch', 'keep', '2026-10-27T03:00:00.000Z');
    await insert(db, 'b', 'working', 'bee', null, '2026-10-27T01:00:00.000Z');
    await insert(db, 'a', 'working', 'aye', null, '2026-10-27T05:00:00.000Z');
    const before = await countRows(db);
    assert.equal(before, 4);
    const kept = await readRow(db, 'keep');
    const sourceIds = ['b', 'a'];
    const sources = [
      { id: 'b', body: 'bee' },
      { id: 'a', body: 'aye' },
    ];
    const body = consolidateFoldBody('working', 'episodic', sources);
    const foldId = consolidateFoldId('episodic', sourceIds);
    const applied = await apply(db);
    assert.equal(applied.dry_run, false);
    assert.equal(applied.folds.length, 1);
    const fold = applied.folds[0];
    assert.ok(fold);
    assert.equal(fold.id, foldId);
    assert.equal(fold.tier, 'episodic');
    assert.deepEqual(fold.source_ids, sourceIds);
    assert.equal(fold.source_ids.includes('gone'), false);
    assert.equal(fold.source_ids.includes('keep'), false);
    assert.equal(fold.body, body);
    assert.equal(fold.body.includes('gone'), false);
    assert.equal(fold.body.includes('old-scratch'), false);
    assert.equal(await countRows(db), before + 1);
    assert.deepEqual(await readRow(db, 'gone'), {
      id: 'gone', tier: 'working', body: 'old-scratch', superseded_by: 'keep', created_at: '2026-10-27T03:00:00.000Z',
    });
    assert.deepEqual(await readRow(db, 'keep'), kept);
    assert.deepEqual(await readRow(db, 'b'), {
      id: 'b', tier: 'working', body: 'bee', superseded_by: foldId, created_at: '2026-10-27T01:00:00.000Z',
    });
    assert.deepEqual(await readRow(db, 'a'), {
      id: 'a', tier: 'working', body: 'aye', superseded_by: foldId, created_at: '2026-10-27T05:00:00.000Z',
    });
    assert.deepEqual(await readRow(db, foldId), {
      id: foldId, tier: 'episodic', body, superseded_by: null, created_at: NOW,
    });
    const ids = await db.prepare('SELECT id FROM mem_entries ORDER BY id ASC').all<{ id: string }>();
    assert.deepEqual(ids.results.map(row => row.id), ['a', 'b', 'gone', foldId, 'keep'].sort());
    assert.deepEqual((await lookupMem(db)).map(row => row.id), [foldId, 'keep']);
  });
});

test('consolidate source does not delete from mem_entries or drop tables', () => {
  const source = readFileSync('src/mem/consolidate.ts', 'utf8');
  assert.doesNotMatch(source, /\bDELETE\s+FROM\b/i);
  assert.doesNotMatch(source, /\bDROP\s+(TABLE|INDEX)\b/i);
});
