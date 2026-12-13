import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { Miniflare } from 'miniflare';
import type { ReserveInput, SettleInput } from '../src/or-harness/client.ts';
import type { Database } from '../src/server/db.ts';
import { openD1Ledger } from '../src/server/dispatch-wire.ts';

const MODEL = 'z-ai/glm-5.3-flash';
const P = 'agent:alpha';
const CAP = 1_000_000;
let n = 0;

async function fixture() {
  const mf = new Miniflare({ modules: true, script: 'export default { fetch() { return new Response(null) } }', compatibilityDate: '2026-07-28', d1Databases: ['DB'], cf: false });
  const raw = await mf.getD1Database('DB');
  const db = raw as unknown as Database;
  const ledger = await readFile('migrations/0028_budget_ledger.sql', 'utf8');
  await db.batch(ledger.split(';').filter(s => s.trim()).map(s => db.prepare(s)));
  // owner_directives is a stub carrying only the PK that 0086 references (the real 0045 needs rooms/principals).
  await raw.exec('CREATE TABLE owner_directives (id TEXT PRIMARY KEY)');
  // 0086 keeps one statement per line so exec() can run it.
  const latch = await readFile('migrations/0086_budget_cap_latch.sql', 'utf8');
  await raw.exec(latch.split('\n').filter(l => l.trim() && !l.startsWith('--')).join('\n'));
  return { db, raw, close: () => mf.dispose() };
}
function reserveInput(est: number, attempt = `attempt-${++n}`): ReserveInput {
  return { project: 'alpha', run_id: 'run-1', attempt_id: attempt, model: MODEL, est_micro_usd: est,
    pricing_snapshot: { model: MODEL, snapshot_utc: '2026-11-24T00:00:00Z', source: 'fixture', price_usd_per_token: { prompt: '0.1', completion: '0.2' }, prompt_chars: 5, prompt_tokens_est: 18, max_tokens: 10, estimate_micro_usd: 10, reserved_micro_usd: est } };
}
function actual(micro: number, gen: string): SettleInput {
  return { generation_id: gen, provider_account: 'fixture-provider', model: MODEL, micro_usd: micro, cost_field: 'total_cost', tokens: { prompt: 5, completion: 4, total: 9, reasoning: 2, content: 2 } };
}
async function hold(db: Database, cap: number, est: number) {
  const r = await openD1Ledger(db, P, cap).reserve(reserveInput(est));
  assert.equal(r.ok, true);
  if (!r.ok) throw new Error('denied');
  return r.reservation_id;
}
async function count(db: Database, table: string) {
  return (await db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).first<{ c: number }>())?.c;
}
async function breached() {
  const f = await fixture();
  const id = await hold(f.db, CAP, 900_000);
  const act = actual(1_100_000, 'gen-breach');
  await openD1Ledger(f.db, P, CAP).settle(id, act);
  return { ...f, id, act };
}
async function reset(db: Database, directive = 'dir-1', key = 'k-1') {
  await db.prepare('INSERT OR IGNORE INTO owner_directives (id) VALUES (?)').bind(directive).run();
  const b = await db.prepare('SELECT breach_id FROM budget_cap_breaches ORDER BY seq DESC LIMIT 1').first<{ breach_id: string }>();
  await db.prepare('INSERT INTO budget_cap_resets (breach_id,directive_id,idempotency_key,created_at) VALUES (?,?,?,?)')
    .bind(b?.breach_id, directive, key, '2026-12-13T00:00:00Z').run();
}

test('B1 settle past the cap records exactly one breach', async t => {
  const f = await breached(); t.after(f.close);
  assert.equal(await count(f.db, 'budget_cap_breaches'), 1);
  const row = await f.db.prepare('SELECT cap_micro_usd,spent_micro_usd,seq FROM budget_cap_breaches').first<Record<string, number>>();
  assert.equal(row?.cap_micro_usd, 1_000_000);
  assert.equal(row?.spent_micro_usd, 1_100_000);
  assert.equal(row?.seq, 1);
});

test('B2 raising the cap alone does not reopen a breached wallet', async t => {
  const f = await breached(); t.after(f.close);
  const raised = openD1Ledger(f.db, P, 5_000_000);
  const r = await raised.reserve(reserveInput(1, 'attempt-after'));
  assert.equal(r.ok, false);
  assert.equal(await count(f.db, "budget_reservations WHERE attempt_id='attempt-after'"), 0);
  const s = await raised.summary('alpha') as { remaining: number; latched?: boolean };
  assert.equal(s.remaining, 3_900_000);
  assert.equal(s.latched, true);
});

test('B3 no reset route or tool in the product; triggers keep both tables append-only; reset must cite a real directive', async t => {
  for (const file of ['src/server/mcp.ts', 'src/server/worker.ts', 'src/server/routes.ts']) {
    const text = await readFile(file, 'utf8').catch(() => '');
    assert.doesNotMatch(text, /cap[_-]?reset|capreset|budget_cap_resets/i, file);
  }
  const f = await breached(); t.after(f.close);
  await assert.rejects(f.db.prepare("INSERT INTO budget_cap_resets (breach_id,directive_id,idempotency_key,created_at) SELECT breach_id,'no-such-directive','k-x','t' FROM budget_cap_breaches").run(), /FOREIGN KEY|constraint/i);
  assert.equal(await count(f.db, 'budget_cap_resets'), 0);
  await reset(f.db);
  for (const sql of ['UPDATE budget_cap_breaches SET seq=9', 'DELETE FROM budget_cap_breaches', "UPDATE budget_cap_resets SET directive_id='x'", 'DELETE FROM budget_cap_resets']) {
    await assert.rejects(f.db.prepare(sql).run(), /immutable/, sql);
  }
});

test('B4 an owner reset reopens the wallet only up to the cap in force', async t => {
  const f = await breached(); t.after(f.close);
  await reset(f.db);
  const five = openD1Ledger(f.db, P, 5_000_000);
  assert.equal((await five.reserve(reserveInput(3_900_001))).ok, false);
  assert.equal((await five.reserve(reserveInput(3_900_000))).ok, true);
  const one = openD1Ledger(f.db, P, CAP);
  assert.equal((await one.reserve(reserveInput(1))).ok, false);
});

test('B5 a second reset for the same breach is rejected', async t => {
  const f = await breached(); t.after(f.close);
  await reset(f.db, 'dir-1', 'k-1');
  await assert.rejects(reset(f.db, 'dir-2', 'k-2'), /UNIQUE|PRIMARY|constraint/i);
  assert.equal(await count(f.db, 'budget_cap_resets'), 1);
});

test('B6 a reset does not pre-authorise the next breach', async t => {
  const f = await breached(); t.after(f.close);
  await reset(f.db);
  const five = openD1Ledger(f.db, P, 5_000_000);
  const id = await hold(f.db, 5_000_000, 3_800_000);
  await five.settle(id, actual(4_000_000, 'gen-breach-2'));
  assert.equal(await count(f.db, 'budget_cap_breaches'), 2);
  const r = await openD1Ledger(f.db, P, 50_000_000).reserve(reserveInput(1));
  assert.equal(r.ok, false);
});

test('B7 replaying the breaching settle after the reset adds no breach', async t => {
  const f = await breached(); t.after(f.close);
  await reset(f.db);
  await openD1Ledger(f.db, P, 5_000_000).settle(f.id, f.act);
  assert.equal(await count(f.db, 'budget_cap_breaches'), 1);
});
