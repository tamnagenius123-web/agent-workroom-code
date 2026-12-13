import test from 'node:test';
import assert from 'node:assert/strict';
import { harness } from '../scripts/local-harness.ts';
import { OpenRouterError, chatOnce, dispatch, loadRoster, sendReservedChat, type Ledger } from '../src/or-harness/client.ts';
import { LIVE_MAX_TOKENS, LIVE_MODEL, superviseRun } from '../src/server/run-supervisor.ts';
import type { Database } from '../src/server/db.ts';

const CHAT = 'https://openrouter.ai/api/v1/chat/completions';
const GENERATION = 'https://openrouter.ai/api/v1/generation';
const KEY = 'test-openrouter-key';
const PRINCIPAL = 'synthetic:alpha';
// Pin refreshed from the live OpenRouter endpoints list 2026-12-13 (PM-Q16-PIN-FLASH-ONLY-20261213).
const PIN_SLUG = 'z-ai/fp8';
const PIN_NAME = 'Z.AI';

interface Seen { chatBodies: unknown[]; posts: number; gets: number }

function mock(provider: string | undefined, seen: Seen) {
  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? 'GET';
    if (method === 'POST' && url === CHAT) {
      seen.posts++;
      seen.chatBodies.push(JSON.parse(String(init?.body)));
      return Response.json({
        id: 'gen-pin-1', ...(provider === undefined ? {} : { provider }),
        choices: [{ message: { content: 'hello from model' } }], usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
      });
    }
    if (method === 'GET' && url.startsWith(GENERATION)) {
      seen.gets++;
      return Response.json({ data: { id: 'gen-pin-1', total_cost: 0.000021, tokens_prompt: 4, tokens_completion: 2, provider_name: provider ?? PIN_NAME, model: LIVE_MODEL } });
    }
    throw new Error('unexpected ' + method + ' ' + url);
  };
}
const fresh = (): Seen => ({ chatBodies: [], posts: 0, gets: 0 });

test('the chat POST body pins the G1 model provider with no fallbacks', async () => {
  const seen = fresh();
  await chatOnce({ model: LIVE_MODEL, prompt: 'hi', maxTokens: 16, timeoutMs: 1000, fetchImpl: mock(PIN_NAME, seen), apiKey: KEY });
  assert.equal(seen.posts, 1);
  const body = seen.chatBodies[0] as Record<string, unknown>;
  assert.deepEqual(body.provider, { order: [PIN_SLUG], allow_fallbacks: false });
  assert.equal(body.model, LIVE_MODEL);
  assert.equal(body.max_tokens, 16);
});

test('the pin comes from the roster, so every pinned roster entry is well formed', () => {
  const pinned = loadRoster().models.filter(row => row.provider_pin !== undefined);
  assert.ok(pinned.some(row => row.id === LIVE_MODEL));
  for (const row of pinned) {
    assert.equal(typeof row.provider_pin?.order_slug, 'string');
    assert.equal(typeof row.provider_pin?.response_name, 'string');
  }
});

test('a response from a different provider is refused with its generation id kept', async () => {
  const seen = fresh();
  await assert.rejects(
    chatOnce({ model: LIVE_MODEL, prompt: 'hi', maxTokens: 16, timeoutMs: 1000, fetchImpl: mock('GMICloud', seen), apiKey: KEY }),
    (error: unknown) => error instanceof OpenRouterError && error.reason === 'provider_mismatch'
      && error.generation_id === 'gen-pin-1' && error.text === '' && error.retryable === false,
  );
  assert.equal(seen.posts, 1);
});

test('a matching provider returns the chat unchanged', async () => {
  const seen = fresh();
  const chat = await chatOnce({ model: LIVE_MODEL, prompt: 'hi', maxTokens: 16, timeoutMs: 1000, fetchImpl: mock(PIN_NAME, seen), apiKey: KEY });
  assert.equal(chat.generation_id, 'gen-pin-1');
  assert.equal(chat.text, 'hello from model');
});

test('a model with no configured pin is refused before any POST', async () => {
  const seen = fresh();
  const unpinned = loadRoster().models.find(row => row.provider_pin === undefined);
  assert.ok(unpinned, 'roster has an unpinned model');
  await assert.rejects(
    chatOnce({ model: unpinned.id, prompt: 'hi', maxTokens: 16, timeoutMs: 1000, fetchImpl: mock(PIN_NAME, seen), apiKey: KEY }),
    (error: unknown) => error instanceof OpenRouterError && error.reason === 'provider_pin_missing',
  );
  assert.equal(seen.posts, 0);
  await assert.rejects(
    sendReservedChat({
      model: unpinned.id, prompt: 'hi', maxTokens: 16, timeoutMs: 1000, fetchImpl: mock(PIN_NAME, seen), apiKey: KEY,
      ledger: { assertReservation: async () => {} },
      reservation: { reservation_id: 'r', project: 'p', run_id: 'run', attempt_id: 'a', model: unpinned.id },
    }),
    (error: unknown) => error instanceof OpenRouterError && error.reason === 'provider_pin_missing',
  );
  assert.equal(seen.posts, 0);
});

async function setup(db: Database, taskId: string) {
  const now = Date.now();
  await db.prepare(`INSERT INTO owner_directives(id,room_id,actor_id,text,message_id,idempotency_key,request_hash,created_at)
    VALUES ('dir_g1','room_main','user:minsung','north',NULL,'intent-key-g1','hash-g1','2026-11-22T00:00:00.000Z')`).all();
  await db.prepare(`INSERT INTO intent_versions(version,north_star,intent_md,parent_version,directive_id,author_principal,content_hash,created_at)
    VALUES (4,'north','do the one job',NULL,'dir_g1','user:minsung','hash-g1','2026-11-22T00:00:00.000Z')`).all();
  await db.prepare(`INSERT INTO tasks(id,room_id,creator_id,owner_id,spec_json,state,version,current_submission_id,cancel_reason,created_at_ms,updated_at_ms)
    VALUES (?,?,?,NULL,?,'in_progress',2,NULL,NULL,?,?)`).bind(taskId, 'room_main', PRINCIPAL, JSON.stringify({ goal: 'one job', owner: null, dependencies: [], input_versions: [], done_conditions: ['Produce the requested result'] }), now, now).all();
  await db.prepare('INSERT INTO task_leases(task_id,holder_id,lease_epoch,expires_at_ms) VALUES (?,?,?,?)').bind(taskId, PRINCIPAL, 3, now + 60_000).all();
  await db.prepare('INSERT INTO execution_cancels(task_id,generation) VALUES (?,0)').bind(taskId).all();
}

async function run(provider: string, id: string) {
  const app = await harness({ through: 84, seed: true });
  try {
    const db = app.db;
    await setup(db, id);
    const seen = fresh();
    const result = await superviseRun(db, {
      project: 'g1', principal: PRINCIPAL, lease_epoch: 3, intent_revision: 4, cancel_generation: 0,
      model: LIVE_MODEL, prompt: 'Reply with hello', max_tokens: LIVE_MAX_TOKENS, api_key: KEY, cap_micro_usd: 3_000_000,
      task_id: id, run_id: `run-${id}`, attempt_id: `run-${id}-a1`, fetch: mock(provider, seen),
    });
    const hold = await db.prepare('SELECT state, pending_reason, generation_id FROM budget_reservations WHERE attempt_id=?')
      .bind(`run-${id}-a1`).first<{ state: string; pending_reason: string | null; generation_id: string | null }>();
    const actuals = await db.prepare('SELECT COUNT(*) AS n FROM budget_actuals').first<{ n: number }>();
    return { result, hold, actuals: actuals?.n, seen };
  } finally { await app.close(); }
}

test('through superviseRun a matching provider still PASSes and posts the pinned body', async () => {
  const { result, hold, actuals, seen } = await run(PIN_NAME, 'ok');
  assert.equal(result.disposition, 'PASS');
  assert.equal(result.failure, null);
  assert.equal(hold?.state, 'settled');
  assert.equal(actuals, 1);
  assert.deepEqual((seen.chatBodies[0] as { provider: unknown }).provider, { order: [PIN_SLUG], allow_fallbacks: false });
});

test('through superviseRun a different provider is UNKNOWN, keeps the hold, and never double-charges', async () => {
  const { result, hold, actuals, seen } = await run('GMICloud', 'mismatch');
  assert.equal(result.disposition, 'UNKNOWN');
  assert.equal(result.state, 'unknown');
  assert.equal(result.failure, 'lost_response');
  assert.equal(result.artifact_id, null);
  assert.equal(result.generation_id, 'gen-pin-1');
  assert.equal(seen.posts, 1);
  assert.equal(hold?.state, 'pending_actual');
  assert.equal(hold?.generation_id, 'gen-pin-1');
  assert.equal(actuals, 0);
});

test('dispatch with an unpinned model refuses before reserving: no hold, no POST, wallet untouched', async () => {
  const unpinned = loadRoster().models.find(row => row.provider_pin === undefined);
  assert.ok(unpinned);
  const calls: string[] = [];
  const ledger: Ledger = {
    reserve: () => { calls.push('reserve'); return { ok: true, reservation_id: 'r1', created: true, state: 'open' }; },
    markPending: () => { calls.push('markPending'); },
    settle: () => { calls.push('settle'); },
    summary: () => ({ remaining_micro_usd: 1_000_000 }),
  };
  const seen = fresh();
  await assert.rejects(
    dispatch({ model: unpinned.id, project: 'test', prompt: 'hi', maxTokens: 16, ledger, fetchImpl: mock(PIN_NAME, seen), apiKey: KEY }),
    (error: unknown) => error instanceof OpenRouterError && error.reason === 'provider_pin_missing',
  );
  assert.deepEqual(calls, []);
  assert.equal(seen.posts, 0);
  assert.equal(seen.gets, 0);
});

test('dispatch dry-run is unaffected by a missing pin', async () => {
  const unpinned = loadRoster().models.find(row => row.provider_pin === undefined);
  assert.ok(unpinned);
  const report = await dispatch({ model: unpinned.id, project: 'test', prompt: 'hi', maxTokens: 16, dryRun: true });
  assert.equal(report.state, 'dry_run');
});

const EXEC = 'http://127.0.0.1/api/v1/rooms/room_main/execution-runs';

async function routeRun(model: string | undefined, id: string) {
  const calls: string[] = [];
  const outboundService = async (request: Request) => { calls.push(`${request.method} ${request.url}`); return new Response('outbound blocked', { status: 599 }); };
  const app = await harness({ through: 84, seed: true, bindings: { OPENROUTER_API_KEY: KEY }, outboundService });
  try {
    await setup(app.db, id);
    const count = async () => (await app.db.prepare('SELECT COUNT(*) AS n FROM budget_reservations').first<{ n: number }>())?.n;
    const counted = async () => (await app.db.prepare(`SELECT COALESCE(SUM(micro_usd),0) AS s FROM budget_reservations WHERE state IN ('open','pending_actual','unknown')`).first<{ s: number }>())?.s;
    const before = { rows: await count(), counted: await counted() };
    const response = await app.mf.dispatchFetch(EXEC, {
      method: 'POST', headers: { Authorization: 'Bearer local-alpha-fixture', 'Content-Type': 'application/json' },
      body: JSON.stringify({ schema_version: '1', task_id: id, run_id: `run-${id}`, attempt_id: `run-${id}-a1`, lease_epoch: 3, intent_revision: 4, prompt: 'Reply with hello', ...(model ? { model } : {}) }),
    });
    const body = await response.json() as { data?: { disposition: string; failure: string | null; fetches: number; state: string }; error?: unknown };
    return { status: response.status, body, calls, before, after: { rows: await count(), counted: await counted() } };
  } finally { await app.close(); }
}

test('POST /execution-runs with an unpinned roster model is rejected FAIL with no hold and no outbound call', async () => {
  const unpinned = loadRoster().models.find(row => row.provider_pin === undefined);
  assert.ok(unpinned);
  const r = await routeRun(unpinned.id, 'unpinned');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.data?.disposition, 'FAIL', JSON.stringify(r.body));
  assert.equal(r.body.data?.state, 'rejected');
  assert.equal(r.body.data?.failure, 'provider_pin_missing');
  assert.equal(r.body.data?.fetches, 0);
  assert.deepEqual(r.calls, []);
  assert.deepEqual(r.after, r.before);
});

for (const [label, value] of [['null', null], ['empty', ''], ['number', 7], ['object', { name: 'Z.AI' }], ['array', ['Z.AI']]] as const) {
  test(`a present but malformed provider field (${label}) fails closed`, async () => {
    const fetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if ((init?.method ?? 'GET') === 'POST' && url === CHAT) {
        return Response.json({ id: 'gen-bad', provider: value, choices: [{ message: { content: 'x' } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
      }
      throw new Error('unexpected');
    };
    await assert.rejects(
      chatOnce({ model: LIVE_MODEL, prompt: 'hi', maxTokens: 16, timeoutMs: 1000, fetchImpl, apiKey: KEY }),
      (error: unknown) => error instanceof OpenRouterError && error.reason === 'provider_mismatch' && error.generation_id === 'gen-bad',
    );
  });
}

test('z-ai/glm-5.3 is deliberately unpinned: dispatch and the route refuse it before reserve or fetch', async () => {
  assert.equal(loadRoster().models.find(row => row.id === 'z-ai/glm-5.3')?.provider_pin, undefined);
  const calls: string[] = [];
  const ledger: Ledger = {
    reserve: () => { calls.push('reserve'); return { ok: true, reservation_id: 'r1', created: true, state: 'open' }; },
    markPending: () => { calls.push('markPending'); }, settle: () => { calls.push('settle'); }, summary: () => ({ remaining_micro_usd: 1 }),
  };
  const seen = fresh();
  await assert.rejects(
    dispatch({ model: 'z-ai/glm-5.3', project: 'test', prompt: 'hi', maxTokens: 16, ledger, fetchImpl: mock(PIN_NAME, seen), apiKey: KEY }),
    (error: unknown) => error instanceof OpenRouterError && error.reason === 'provider_pin_missing',
  );
  assert.deepEqual(calls, []);
  assert.equal(seen.posts + seen.gets, 0);
  const r = await routeRun('z-ai/glm-5.3', 'glm53');
  assert.equal(r.body.data?.disposition, 'FAIL');
  assert.equal(r.body.data?.failure, 'provider_pin_missing');
  assert.deepEqual(r.calls, []);
  assert.deepEqual(r.after, r.before);
});
