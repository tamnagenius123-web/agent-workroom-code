import test, { beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Miniflare } from 'miniflare';
import { harness } from '../scripts/local-harness.ts';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { cloneD1, D1_TEMPLATE_NAME } from '../scripts/d1-template.ts';
import { Workroom } from '../src/server/domain.ts';
import { Fault } from '../src/server/contracts.ts';
import type { Database } from '../src/server/db.ts';
import { taskBundleSchema, type Bundle } from '../src/server/tasks.ts';
import { taskCreateSchema, taskSchemas, BUILDER_UNIT_LEASE_MS, MAX_UNIT_LEASE_MS } from '../src/server/task-contracts.ts';

const ROOM = 'room_main', AGENT = 'synthetic:lease-agent', USER = 'synthetic:lease-user'
// principal_roles.principal_id is a primary key: a principal holds exactly one role,
// so the user-role creator is a principal whose role is 'user' (no agent row).
let db: Database, mf: Miniflare, cleanup: () => void;
beforeEach(async () => {
  const template = await cloneD1(3); cleanup = template.cleanup;
  mf = new Miniflare({ modules: true, script: 'export default { fetch() { return new Response(null) } }',
    compatibilityDate: '2026-07-28', d1Databases: { DB: D1_TEMPLATE_NAME }, d1Persist: template.dir, cf: false });
  db = await mf.getD1Database('DB') as Database;
  await db.batch([
    db.prepare('INSERT INTO rooms(id) VALUES (?)').bind(ROOM),
    ...[AGENT, USER].map(p => db.prepare('INSERT INTO principals(id) VALUES (?)').bind(p)),
    ...[AGENT, USER].map(p => db.prepare('INSERT INTO memberships(principal_id,room_id,can_post) VALUES (?,?,1)').bind(p, ROOM)),
    db.prepare("INSERT INTO principal_roles(principal_id,kind) VALUES (?,'agent')").bind(AGENT),
    db.prepare("INSERT INTO principal_roles(principal_id,kind) VALUES (?,'user')").bind(USER),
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
  const created = await create(USER, { kind: 'builder', lease_ms: MAX_UNIT_LEASE_MS });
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
  const created = await create(USER, { kind: 'builder', lease_ms: 3_600_000 });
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

// PR #51 review nits: pin the batch/REST/MCP entry points, the in-transaction fence and replay behaviour.
const createInput = (idempotency_key: string, lease_ms: number) => taskCreateSchema.parse({ schema_version: '1', room: ROOM, idempotency_key,
  goal: 'Builder lease cap', done_conditions: ['The check exits zero'], unit: { kind: 'builder', lease_ms } });
const taskCount = async () => (await db.prepare('SELECT COUNT(*) AS n FROM tasks').first<{ n: number }>())?.n;

test('a create rejected for lease authority does not consume its idempotency key', async () => {
  const k = key();
  await assert.rejects(service(AGENT).create(createInput(k, 3_600_000)), (e: unknown) => e instanceof Fault && e.code === 'UNIT_LEASE_REQUIRES_USER');
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM operations WHERE key=?').bind(k).first<{ n: number }>())?.n, 0);
  // same key, now with an in-policy lease, still lands as a fresh (non-replayed) create
  const ok = await service(AGENT).create(createInput(k, BUILDER_UNIT_LEASE_MS));
  assert.equal(ok.meta.replayed, false);
  assert.equal(await taskCount(), 1);
});

test('replaying a successful user-created 24 hour create returns the stored result', async () => {
  const k = key();
  const first = await service(USER).create(createInput(k, MAX_UNIT_LEASE_MS));
  const again = await service(USER).create(createInput(k, MAX_UNIT_LEASE_MS));
  assert.equal(again.meta.replayed, true);
  assert.deepEqual(again.data, first.data);
  assert.equal(await taskCount(), 1);
});

test('lease authority is also enforced inside the transaction (role revoked after the pre-check)', async () => {
  const racing: Database = { prepare: s => db.prepare(s), batch: async statements => {
    await db.batch([db.prepare("UPDATE principal_roles SET kind='agent' WHERE principal_id=?").bind(USER)]);
    return db.batch(statements);
  } };
  await assert.rejects(new Workroom(racing, USER).tasks.create(createInput(key(), MAX_UNIT_LEASE_MS)),
    (e: unknown) => e instanceof Fault && e.code === 'FORBIDDEN' && e.status === 403);
  assert.equal(await taskCount(), 0);
});

const revokeUser = () => db.batch([db.prepare("UPDATE principal_roles SET kind='agent' WHERE principal_id=?").bind(USER)]);

test('exact replay after the creator lost the user role returns the stored result (PM-Q15)', async () => {
  const k = key();
  const first = await service(USER).create(createInput(k, MAX_UNIT_LEASE_MS));
  await revokeUser();
  const again = await service(USER).create(createInput(k, MAX_UNIT_LEASE_MS));
  assert.equal(again.meta.replayed, true);
  assert.deepEqual(again.data, first.data);
  assert.equal(await taskCount(), 1);
});

test('after role loss a new key or a changed body under the old key is still checked against current authority', async () => {
  const k = key();
  await service(USER).create(createInput(k, MAX_UNIT_LEASE_MS));
  await revokeUser();
  await assert.rejects(service(USER).create(createInput(key(), MAX_UNIT_LEASE_MS)),
    (e: unknown) => e instanceof Fault && e.code === 'UNIT_LEASE_REQUIRES_USER' && e.status === 403 && e.outcome === 'not_applied');
  await assert.rejects(service(USER).create(createInput(k, 3_600_000)),
    (e: unknown) => e instanceof Fault && e.code === 'UNIT_LEASE_REQUIRES_USER' && e.status === 403);
  assert.equal(await taskCount(), 1);
});

test('REST, batch and MCP entry points reject an agent lease above 40 minutes and accept a user one', async () => {
  const app = await harness();
  try {
    const AGENT_TOKEN = 'local-alpha-fixture', USER_TOKEN = 'local-human-fixture';
    const rows = async () => (await app.db.prepare('SELECT COUNT(*) n FROM tasks').first<{ n: number }>())!.n;
    const call = async (path: string, body: object, token: string, k?: string) => {
      const r = await app.mf.dispatchFetch('http://127.0.0.1/api/v1' + path, { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json',
        ...(k ? { 'Idempotency-Key': k } : {}) }, body: JSON.stringify({ schema_version: '1', ...body }) });
      return { status: r.status, body: await r.json() as { ok: boolean; error?: { code: string; outcome: string; cause?: { code: string } } } };
    };
    const spec = { goal: 'lease', done_conditions: ['done'], unit: { kind: 'builder', lease_ms: 3_600_000 } };
    // REST
    const rest = await call('/rooms/room_main/tasks', spec, AGENT_TOKEN, 'rest-' + key());
    assert.equal(rest.status, 403); assert.equal(rest.body.error?.code, 'UNIT_LEASE_REQUIRES_USER');
    // batch
    const batch = await call('/batch', { ops: [{ op: 'task.create', room: ROOM, idempotency_key: key(), ...spec }] }, AGENT_TOKEN);
    assert.equal(batch.status, 403); assert.equal(batch.body.error?.code, 'BATCH_ABORTED'); assert.equal(batch.body.error?.cause?.code, 'UNIT_LEASE_REQUIRES_USER');
    assert.equal(await rows(), 0);
    // MCP
    const client = new Client({ name: 'lease-synthetic', version: '0.0.1' }, { versionNegotiation: { mode: 'auto' } });
    await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', app.url), { requestInit: { headers: { Authorization: 'Bearer ' + AGENT_TOKEN } } }));
    try {
      const mcp = await client.callTool({ name: 'workroom_task_create', arguments: { schema_version: '1', room: ROOM, ...spec, idempotency_key: key() } });
      assert.equal(mcp.isError, true);
      assert.match(JSON.stringify(mcp), /UNIT_LEASE_REQUIRES_USER/);
    } finally { await client.close(); }
    assert.equal(await rows(), 0);
    // user-role creator succeeds through batch
    const ok = await call('/batch', { ops: [{ op: 'task.create', room: ROOM, idempotency_key: key(), ...spec }] }, USER_TOKEN);
    assert.equal(ok.status, 200, JSON.stringify(ok)); assert.equal(await rows(), 1);
  } finally { await app.close(); }
});

test('another principal replaying the user\'s key and body gets no replay bypass (direct)', async () => {
  const k = key();
  await service(USER).create(createInput(k, MAX_UNIT_LEASE_MS));
  await assert.rejects(service(AGENT).create(createInput(k, MAX_UNIT_LEASE_MS)),
    (e: unknown) => e instanceof Fault && e.code === 'UNIT_LEASE_REQUIRES_USER' && e.status === 403);
  assert.equal(await taskCount(), 1);
});

test('another principal replaying the user\'s key and body gets no replay bypass (REST, batch)', async () => {
  const app = await harness();
  try {
    const rows = async () => (await app.db.prepare('SELECT COUNT(*) n FROM tasks').first<{ n: number }>())!.n;
    const call = async (path: string, body: object, token: string, idem?: string) => {
      const r = await app.mf.dispatchFetch('http://127.0.0.1/api/v1' + path, { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json',
        ...(idem ? { 'Idempotency-Key': idem } : {}) }, body: JSON.stringify({ schema_version: '1', ...body }) });
      return { status: r.status, body: await r.json() as { error?: { code: string; cause?: { code: string } } } };
    };
    const spec = { goal: 'lease', done_conditions: ['done'], unit: { kind: 'builder', lease_ms: MAX_UNIT_LEASE_MS } };
    const rk = 'xp-' + key(), bk = key();
    assert.equal((await call('/rooms/room_main/tasks', spec, 'local-human-fixture', rk)).status, 200);
    assert.equal((await call('/batch', { ops: [{ op: 'task.create', room: ROOM, idempotency_key: bk, ...spec }] }, 'local-human-fixture')).status, 200);
    assert.equal(await rows(), 2);
    const rest = await call('/rooms/room_main/tasks', spec, 'local-alpha-fixture', rk);
    assert.equal(rest.status, 403); assert.equal(rest.body.error?.code, 'UNIT_LEASE_REQUIRES_USER');
    const batch = await call('/batch', { ops: [{ op: 'task.create', room: ROOM, idempotency_key: bk, ...spec }] }, 'local-alpha-fixture');
    assert.equal(batch.status, 403); assert.equal(batch.body.error?.code, 'BATCH_ABORTED'); assert.equal(batch.body.error?.cause?.code, 'UNIT_LEASE_REQUIRES_USER');
    assert.equal(await rows(), 2);
  } finally { await app.close(); }
});
