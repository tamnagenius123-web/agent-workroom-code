import test, { beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Miniflare } from 'miniflare';
import { cloneD1, D1_TEMPLATE_NAME } from '../scripts/d1-template.ts';
import { Workroom } from '../src/server/domain.ts';
import { Fault } from '../src/server/contracts.ts';
import type { Database } from '../src/server/db.ts';
import { taskBundleSchema, type Bundle } from '../src/server/tasks.ts';
import { taskCreateSchema, taskSchemas, BUILDER_UNIT_LEASE_MS, MAX_UNIT_LEASE_MS } from '../src/server/task-contracts.ts';

const ROOM = 'room_main', AGENT = 'synthetic:lease-agent', BOTH = 'synthetic:lease-user'
// principal_roles.principal_id is a primary key: a principal holds exactly one role,
// so the user-role creator is a principal whose role is 'user' (no agent row).;
let db: Database, mf: Miniflare, cleanup: () => void;
beforeEach(async () => {
  const template = await cloneD1(3); cleanup = template.cleanup;
  mf = new Miniflare({ modules: true, script: 'export default { fetch() { return new Response(null) } }',
    compatibilityDate: '2026-07-28', d1Databases: { DB: D1_TEMPLATE_NAME }, d1Persist: template.dir, cf: false });
  db = await mf.getD1Database('DB') as Database;
  await db.batch([
    db.prepare('INSERT INTO rooms(id) VALUES (?)').bind(ROOM),
    ...[AGENT, BOTH].map(p => db.prepare('INSERT INTO principals(id) VALUES (?)').bind(p)),
    ...[AGENT, BOTH].map(p => db.prepare('INSERT INTO memberships(principal_id,room_id,can_post) VALUES (?,?,1)').bind(p, ROOM)),
    db.prepare("INSERT INTO principal_roles(principal_id,kind) VALUES (?,'agent')").bind(AGENT),
    db.prepare("INSERT INTO principal_roles(principal_id,kind) VALUES (?,'user')").bind(BOTH),
  ]);
});
afterEach(async () => { await mf?.dispose(); cleanup?.(); });

const service = (principal: string) => new Workroom(db, principal).tasks;
const key = () => crypto.randomUUID();
const create = async (principal: string, unit?: Record<string, unknown>): Promise<Bundle> =>
  taskBundleSchema.parse((await service(principal).create(taskCreateSchema.parse({ schema_version: '1', room: ROOM, idempotency_key: key(),
    goal: 'Builder lease cap', done_conditions: ['The check exits zero'], ...(unit ? { unit } : {}) }))).data);
const ttl = (b: Bundle) => b.lease.expires_at_ms - b.server_time_ms;
const specHash = async (id: string) => {
  const row = await db.prepare('SELECT spec_json FROM tasks WHERE id=?').bind(id).first<{ spec_json: string }>();
  assert.ok(row); return createHash('sha256').update(row.spec_json).digest('hex');
};
const over = BUILDER_UNIT_LEASE_MS + 1;

test('agent-only creator cannot exceed the 40-minute builder lease', async () => {
  for (const lease_ms of [over, 3_600_000, MAX_UNIT_LEASE_MS]) {
    await assert.rejects(create(AGENT, { kind: 'builder', lease_ms }),
      (e: unknown) => e instanceof Fault && e.code === 'UNIT_LEASE_REQUIRES_USER' && e.status === 403 && e.outcome === 'not_applied');
  }
  const count = await db.prepare('SELECT COUNT(*) AS n FROM tasks').first<{ n: number }>();
  assert.equal(count?.n, 0);
});

test('agent-only creator may still choose up to and including 40 minutes', async () => {
  const exact = await create(AGENT, { kind: 'builder', lease_ms: BUILDER_UNIT_LEASE_MS });
  assert.deepEqual(Reflect.get(exact.task, 'unit'), { kind: 'builder', lease_ms: BUILDER_UNIT_LEASE_MS });
  const short = await create(AGENT, { kind: 'builder', lease_ms: 90_000 });
  assert.deepEqual(Reflect.get(short.task, 'unit'), { kind: 'builder', lease_ms: 90_000 });
});

test('creator holding the user role may set 24 hours', async () => {
  const created = await create(BOTH, { kind: 'builder', lease_ms: MAX_UNIT_LEASE_MS });
  assert.deepEqual(Reflect.get(created.task, 'unit'), { kind: 'builder', lease_ms: MAX_UNIT_LEASE_MS });
  const claimed = taskBundleSchema.parse((await service(AGENT).action('claim', taskSchemas.claim.parse({ schema_version: '1', room: ROOM,
    idempotency_key: key(), task_id: created.task.id, expected_version: created.task.version, lease_epoch: created.lease.lease_epoch }))).data);
  assert.equal(ttl(claimed), MAX_UNIT_LEASE_MS);
});

test('omitted lease_ms keeps the 40-minute default for an agent-only creator', async () => {
  const created = await create(AGENT, { kind: 'builder' });
  assert.deepEqual(Reflect.get(created.task, 'unit'), { kind: 'builder', lease_ms: BUILDER_UNIT_LEASE_MS });
  assert.equal(BUILDER_UNIT_LEASE_MS, 2_400_000);
});

test('renewal extends the lease but never changes the stored spec', async () => {
  const created = await create(BOTH, { kind: 'builder', lease_ms: 3_600_000 });
  const digest = await specHash(created.task.id);
  const claimed = taskBundleSchema.parse((await service(AGENT).action('claim', taskSchemas.claim.parse({ schema_version: '1', room: ROOM,
    idempotency_key: key(), task_id: created.task.id, expected_version: created.task.version, lease_epoch: created.lease.lease_epoch }))).data);
  const renewed = taskBundleSchema.parse((await service(AGENT).action('renew', taskSchemas.renew.parse({ schema_version: '1', room: ROOM,
    idempotency_key: key(), task_id: created.task.id, expected_version: claimed.task.version, lease_epoch: claimed.lease.lease_epoch }))).data);
  assert.equal(ttl(renewed), 3_600_000);
  assert.ok(renewed.lease.expires_at_ms >= claimed.lease.expires_at_ms);
  assert.deepEqual(Reflect.get(renewed.task, 'unit'), { kind: 'builder', lease_ms: 3_600_000 });
  assert.equal(await specHash(created.task.id), digest);
});
