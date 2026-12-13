import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { Miniflare } from 'miniflare';
import type { Database } from '../src/server/db.ts';
import { lookupMem, type MemoryTier } from '../src/mem/tiers.ts';

const TIERS: readonly MemoryTier[] = ['working', 'episodic', 'semantic', 'owner_decision'];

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

test('0085 migration text is idempotent and declares tier, superseded_by, created_at, lookup index', () => {
  const sql = migrationSql();
  assert.ok(sql.includes('CREATE TABLE IF NOT EXISTS mem_entries'));
  assert.doesNotMatch(sql, /CREATE TABLE(?! IF NOT EXISTS)/);
  assert.doesNotMatch(sql, /CREATE INDEX(?! IF NOT EXISTS)/);
  assert.ok(sql.includes('CREATE INDEX IF NOT EXISTS mem_entries_lookup'));
  const index = sql.split(/;\s*\n/).map(part => part.trim()).find(part => part.includes('CREATE INDEX IF NOT EXISTS mem_entries_lookup')) ?? '';
  assert.match(index, /superseded_by IS NULL/);
  assert.match(index, /tier/);
  assert.match(index, /created_at/);
  for (const tier of TIERS) assert.ok(sql.includes(tier), tier);
  assert.match(sql, /superseded_by TEXT REFERENCES mem_entries\(id\)/);
  assert.equal(sql.includes('superseded_by TEXT NOT NULL'), false);
  assert.ok(sql.includes('created_at'));
});

test('0085 migration applies twice', async () => {
  await withDb(async db => {
    await applyMigration(db);
    await applyMigration(db);
    const tables = await db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'mem_entries'").all<{ n: number | string }>();
    const indexes = await db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'index' AND name = 'mem_entries_lookup'").all<{ n: number | string }>();
    assert.equal(Number(tables.results[0]?.n), 1);
    assert.equal(Number(indexes.results[0]?.n), 1);
  });
});

test('lookup hides rows with superseded_by set', async () => {
  await withDb(async db => {
    await applyMigration(db);
    await insert(db, 'new', 'semantic', 'current', null, '2026-10-28T00:02:00.000Z');
    await insert(db, 'old', 'semantic', 'stale', 'new', '2026-10-28T00:01:00.000Z');
    const rows = await lookupMem(db);
    assert.deepEqual(rows.map(row => row.id), ['new']);
    assert.equal(rows[0]?.superseded_by, null);
    const count = await db.prepare('SELECT count(*) AS n FROM mem_entries').all<{ n: number | string }>();
    assert.equal(Number(count.results[0]?.n), 2);
  });
});

test('lookup filters by memory tier and still hides superseded rows', async () => {
  await withDb(async db => {
    await applyMigration(db);
    await insert(db, 'w', 'working', 'scratch', null, '2026-10-28T00:03:00.000Z');
    await insert(db, 'e', 'episodic', 'event', null, '2026-10-28T00:01:00.000Z');
    await insert(db, 'o', 'owner_decision', 'decide', null, '2026-10-28T00:02:00.000Z');
    await insert(db, 'w2', 'working', 'scratch-2', null, '2026-10-28T00:04:00.000Z');
    await insert(db, 'w0', 'working', 'scratch-old', 'w2', '2026-10-28T00:00:00.000Z');
    assert.deepEqual((await lookupMem(db, { tier: 'working' })).map(row => row.id), ['w2', 'w']);
    assert.deepEqual((await lookupMem(db, { tier: 'episodic' })).map(row => row.id), ['e']);
    assert.deepEqual((await lookupMem(db, { tier: 'semantic' })).map(row => row.id), []);
    assert.deepEqual((await lookupMem(db, { tier: 'owner_decision' })).map(row => row.id), ['o']);
    assert.deepEqual((await lookupMem(db)).map(row => row.id), ['w2', 'w', 'o', 'e']);
  });
});
