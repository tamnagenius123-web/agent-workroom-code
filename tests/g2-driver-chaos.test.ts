import test from 'node:test';
import assert from 'node:assert/strict';
import { harness } from '../scripts/local-harness.ts';
import { digest, runDriver, type DriverIO, type DriverJournal, type Envelope } from '../scripts/orch/driver.ts';

// G2 chaos evidence: the REAL runDriver talks to a REAL worker (Miniflare, dist/local-worker.mjs)
// whose only outbound path is the mock provider below. Faults are injected at the driver IO seam
// (crash/kill, lost response), at the provider (delay, lost response, cost 404) and in D1 (stale epoch).
// Assertions read D1 tables plus the driver journal. Helpers are adapted from tests/g1-driver-e2e.test.ts.
const CHAT = 'https://openrouter.ai/api/v1/chat/completions';
const GENERATION = 'https://openrouter.ai/api/v1/generation';
const ROOT = 'http://127.0.0.1/api/v1/rooms/room_main';
const ALPHA = { Authorization: 'Bearer local-alpha-fixture' };
const ENDPOINT = digest('http://127.0.0.1');

type Mode = 'ok' | 'lost';
interface Provider { mode: Mode; chat: number; gen: number; genStatus: number; delayMs: number; onChat?: () => Promise<void>; blocked: string[] }
function provider(mode: Mode): Provider { return { mode, chat: 0, gen: 0, genStatus: 200, delayMs: 0, blocked: [] }; }
function outbound(p: Provider) {
  return async (request: Request): Promise<Response> => {
    if (request.method === 'POST' && request.url === CHAT) {
      p.chat++;
      if (p.onChat) await p.onChat();
      if (p.delayMs) await new Promise(r => setTimeout(r, p.delayMs));
      if (p.mode === 'lost') throw new Error('socket closed');
      return Response.json({ id: 'gen-g2', choices: [{ message: { content: 'hello from model' } }], usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 } });
    }
    if (request.method === 'GET' && request.url.startsWith(GENERATION)) {
      p.gen++;
      if (p.genStatus !== 200) return new Response(null, { status: p.genStatus });
      return Response.json({ data: { id: 'gen-g2', total_cost: 0.000021, tokens_prompt: 4, tokens_completion: 2, provider_name: 'mock', model: 'z-ai/glm-5.3-flash' } });
    }
    p.blocked.push(request.method + ' ' + request.url);
    return new Response('blocked', { status: 599 });
  };
}

type App = Awaited<ReturnType<typeof harness>>;
async function open(p: Provider, bindings: Record<string, string | number> = {}) {
  const app = await harness({ through: 84, seed: true, bindings: { OPENROUTER_API_KEY: 'test-key', ...bindings }, outboundService: outbound(p) });
  try {
    await app.db.prepare(`INSERT INTO owner_directives(id,room_id,actor_id,text,message_id,idempotency_key,request_hash,created_at)
      VALUES ('dir_g2c','room_main','user:minsung','north',NULL,'intent-key-g2c','hash-g2c','2026-11-22T00:00:00.000Z')`).all();
    await app.db.prepare(`INSERT INTO intent_versions(version,north_star,intent_md,parent_version,directive_id,author_principal,content_hash,created_at)
      VALUES (4,'north','do the one job',NULL,'dir_g2c','user:minsung','hash-g2c','2026-11-22T00:00:00.000Z')`).all();
    await app.db.prepare("INSERT OR IGNORE INTO principal_roles(principal_id,kind) VALUES ('synthetic:beta','agent')").all();
    const made = await app.mf.dispatchFetch(ROOT + '/tasks', { method: 'POST',
      headers: { ...ALPHA, 'Content-Type': 'application/json', 'Idempotency-Key': 'g2c-create-0001' },
      body: JSON.stringify({ schema_version: '1', goal: 'one job', done_conditions: ['Produce the requested text'] }) });
    assert.ok(made.status === 200 || made.status === 201, 'task create ' + made.status);
  } catch (e) { await app.close(); throw e; }
  return app;
}

interface RigOptions {
  journal?: unknown;
  before?: (method: string, path: string) => Promise<void>;
  after?: (method: string, path: string) => Promise<void>;
}
interface Rig { io: DriverIO; journal: () => DriverJournal; trace: string[]; kill: () => void }
function rig(app: App, o: RigOptions = {}): Rig {
  let saved: unknown = o.journal === undefined ? null : structuredClone(o.journal);
  const trace: string[] = [];
  let dead = false;
  let wake: () => void = () => undefined;
  const killed = new Promise<never>((_, rej) => { wake = () => rej(new Error('driver process killed')); });
  killed.catch(() => undefined);
  const live = <T>(work: Promise<T>, signal?: AbortSignal): Promise<T> => {
    const aborted = new Promise<never>((_, rej) => { signal?.addEventListener('abort', () => rej(new Error('aborted')), { once: true }); });
    aborted.catch(() => undefined);
    return Promise.race([work, killed, aborted]);
  };
  const io: DriverIO = {
    rest: (method, path, body, opt = {}) => live((async () => {
      if (dead) throw new Error('driver process killed');
      if (o.before) await o.before(method, path);
      const r = await app.mf.dispatchFetch('http://127.0.0.1' + path, { method,
        headers: { ...ALPHA, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(opt.key ? { 'Idempotency-Key': opt.key } : {}) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      const j = await r.json() as Envelope; trace.push(`${method} ${path.split('?')[0]} -> ${r.status}`);
      if (o.after) await o.after(method, path);
      return j;
    })(), opt.signal),
    mcp: (name, input, opt = {}) => live((async () => {
      if (dead) throw new Error('driver process killed');
      const r = await app.mf.dispatchFetch('http://127.0.0.1/mcp', { method: 'POST',
        headers: { ...ALPHA, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': '2026-07-28', 'MCP-Method': 'tools/call', 'Mcp-Name': name },
        body: JSON.stringify({ jsonrpc: '2.0', id: crypto.randomUUID(), method: 'tools/call', params: { name, arguments: input,
          _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} } } }) });
      const rpc = JSON.parse(await r.text()) as { result?: { structuredContent?: Envelope } } & Envelope;
      trace.push(`MCP ${name} -> ${r.status}`);
      if (rpc.ok === false) return rpc;
      if (!r.ok || !rpc.result?.structuredContent) return { ok: false, error: { code: 'mcp_response_unavailable' } };
      return rpc.result.structuredContent;
    })(), opt.signal),
    load: async () => (saved === null ? null : structuredClone(saved)),
    // A killed process cannot write its journal: the last durable checkpoint is what a restart sees.
    save: async j => { if (!dead) saved = structuredClone(j); },
  };
  return { io, journal: () => saved as DriverJournal, trace, kill: () => { dead = true; wake(); } };
}
const drive = (r: Rig, extra: { max_runtime_ms?: number } = {}) =>
  runDriver({ execute: true, endpoint_sha256: ENDPOINT, heartbeat_ms: 2000, max_runtime_ms: 60_000, ...extra }, r.io);

const one = async <T>(app: App, sql: string, ...args: unknown[]) => await app.db.prepare(sql).bind(...args).first<T>();
const all = async <T>(app: App, sql: string, ...args: unknown[]): Promise<T[]> => (await app.db.prepare(sql).bind(...args).all<T>()).results as T[];
const n = async (app: App, sql: string, ...args: unknown[]) => (await one<{ n: number }>(app, sql, ...args))!.n;
interface RunRow { run_id: string; attempt_id: string; task_id: string; lease_epoch: number; intent_revision: number; cancel_generation: number;
  state: string; failure: string | null; generation_id: string | null; reservation_id: string | null; artifact_id: string | null; receipt_id: string | null }
const taskId = async (app: App) => (await one<{ id: string }>(app, 'SELECT id FROM tasks'))!.id;
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
async function waitFor(app: App, sql: string, ok: (row: Record<string, unknown> | null) => boolean, ms = 15_000) {
  const end = Date.now() + ms;
  for (;;) {
    const row = await one<Record<string, unknown>>(app, sql);
    if (ok(row)) return row;
    if (Date.now() > end) assert.fail('timed out waiting for ' + sql);
    await sleep(50);
  }
}
async function post(app: App, path: string, body: unknown, headers: Record<string, string> = {}) {
  const r = await app.mf.dispatchFetch(ROOT + path, { method: 'POST', headers: { ...ALPHA, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json() as { ok: boolean; data?: Record<string, unknown>; error?: { code?: string } } };
}
const interrupt = async (app: App, id: string, runId?: string) => {
  const r = await post(app, '/execution-runs/interrupt', { schema_version: '1', task_id: id, ...(runId ? { run_id: runId } : {}), reason: 'g2-chaos' });
  assert.equal(r.status, 200, 'interrupt');
};
/** Every table that must never gain a duplicate row. task_audit is excluded on purpose: renew/heartbeat append to it by design. */
const ledger = async (app: App) => ({
  runs: await n(app, 'SELECT COUNT(*) AS n FROM execution_runs'),
  checkpoints: await n(app, 'SELECT COUNT(*) AS n FROM execution_checkpoints'),
  reservations: await n(app, 'SELECT COUNT(*) AS n FROM budget_reservations'),
  actuals: await n(app, 'SELECT COUNT(*) AS n FROM budget_actuals'),
  receipts: await n(app, 'SELECT COUNT(*) AS n FROM execution_receipts'),
  submissions: await n(app, 'SELECT COUNT(*) AS n FROM task_submissions'),
  messages: await n(app, 'SELECT COUNT(*) AS n FROM messages'),
});

// ---- Case 1 ---------------------------------------------------------------------------------
// RULE: after an interrupt (execution_cancels.generation bumped) the driver either continues under the CURRENT
// cancel generation or HOLDs with a reason that names the cancellation. It is never left re-sending an
// envelope that can never pass.
async function interrupted(p: Provider) {
  const app = await open(p);
  let hit = false;
  const r1 = rig(app, { before: async (_m, path) => { if (!hit && path === '/v1/intent') { hit = true; await interrupt(app, await taskId(app)); } } });
  const s1 = await drive(r1);
  const id = await taskId(app);
  const gen = (await one<{ generation: number }>(app, 'SELECT generation FROM execution_cancels WHERE task_id=?', id))!.generation;
  return { app, r1, s1, id, gen };
}

test('case 1a: same journal after interrupt: the canceled run is a clear, stable HOLD; nothing is sent', async () => {
  const p = provider('ok');
  const { app, r1, s1, gen } = await interrupted(p);
  try {
    assert.equal(gen, 1);
    const r2 = rig(app, { journal: r1.journal() }); const s2 = await drive(r2);
    const r3 = rig(app, { journal: r2.journal() }); const s3 = await drive(r3);
    const j = r3.journal(); const a = j.attempts[0]!;
    const row = (await one<RunRow>(app, 'SELECT * FROM execution_runs WHERE run_id=?', a.run_id))!;
    console.log('G2_CASE1A ' + JSON.stringify({ server_generation: gen, envelope_generation: a.envelope?.cancel_generation, first: s1.reason, restart1: s2.reason, restart2: s3.reason,
      run_state: row.state, failure: row.failure, attempts: j.attempts.length, active_run_id: j.active_run_id, chat: p.chat }));
    assert.equal(p.chat, 0, 'no provider call after interrupt');
    for (const s of [s1, s2, s3]) { assert.equal(s.disposition, 'HOLD'); assert.match(String(s.reason), /cancel/i); }
    assert.equal(row.state, 'canceled');
    assert.equal(await n(app, 'SELECT COUNT(*) AS n FROM budget_reservations WHERE state IN (?,?,?)', 'open', 'pending_actual', 'unknown'), 0);
    assert.equal(a.submission, undefined);
    assert.equal(await n(app, "SELECT COUNT(*) AS n FROM execution_runs WHERE state='settled'"), 0);
    assert.equal(await n(app, 'SELECT COUNT(*) AS n FROM execution_runs'), 1, 'restarts created no new run');
  } finally { await app.close(); }
});

// CAUSE of RED: scripts/orch/driver.ts:432 hardcodes cancel_generation: 0 for every NEW envelope, while
// src/server/run-supervisor.ts:299 requires equality with execution_cancels.generation. After any interrupt a fresh
// attempt on the same task therefore carries an envelope that can never pass, and the driver reports a generic
// execution_rejected/stale reason instead of re-reading the current generation.
test('case 1b: fresh attempt on a task after an interrupt HOLDs with stale_cancel_generation, never a generic cancel',
  async () => {
  const p = provider('ok');
  const { app, gen } = await interrupted(p);
  try {
    assert.equal(gen, 1);
    // The task lease lapses; a fresh driver process (empty journal) reclaims the same task.
    await app.db.prepare('UPDATE task_leases SET expires_at_ms=1').all();
    const r2 = rig(app); const s2 = await drive(r2);
    const a = r2.journal().attempts[0]!;
    const rows = await all<RunRow>(app, 'SELECT run_id,state,failure,cancel_generation FROM execution_runs ORDER BY created_at');
    console.log('G2_CASE1B ' + JSON.stringify({ report: a.report, server_generation: gen, envelope_generation: a.envelope?.cancel_generation, fresh: s2, rows, chat: p.chat }));
    // No existing server response exposes the live cancel generation before a run row exists (claim result, task snapshot,
    // /v1/intent and context_pack carry none; GET /execution-runs/:id needs a run). The driver therefore cannot build a
    // correct envelope and must not guess: it HOLDs with a reason that names the stale generation, sends nothing, and
    // never reports the run as an ordinary cancellation. Fixing this fully needs the server to expose the generation.
    assert.equal(s2.disposition, 'HOLD', JSON.stringify(s2));
    assert.equal(s2.reason, 'stale_cancel_generation', JSON.stringify(s2));
    assert.equal(p.chat, 0, 'no provider call under a stale generation');
    assert.equal(await n(app, 'SELECT COUNT(*) AS n FROM budget_reservations WHERE state IN (?,?,?)', 'open', 'pending_actual', 'unknown'), 0, 'holds released');
    assert.equal(await n(app, 'SELECT COUNT(*) AS n FROM budget_actuals'), 0);
    assert.equal(a.submission, undefined);
  } finally { await app.close(); }
});

// ---- Case 2 ---------------------------------------------------------------------------------
async function recovered(app: App, p: Provider, r: Rig, summary: Awaited<ReturnType<typeof drive>>) {
  assert.equal(summary.disposition, 'AWAITING_REVIEW', JSON.stringify(summary) + r.trace.join('|'));
  const j = r.journal(); const a = j.attempts[0]!;
  const runs = await all<RunRow>(app, 'SELECT * FROM execution_runs');
  assert.equal(runs.length, 1, 'one execution_runs row');
  assert.equal(await n(app, 'SELECT COUNT(*) AS n FROM budget_reservations'), 1, 'one reservation');
  assert.ok(await n(app, 'SELECT COUNT(*) AS n FROM budget_actuals') <= 1, 'at most one actual');
  assert.equal(await n(app, 'SELECT COUNT(*) AS n FROM budget_actuals'), 1);
  assert.equal(p.chat, 1, 'exactly one chat POST across the crash');
  assert.deepEqual(p.blocked, []);
  const row = runs[0]!;
  // Journal and D1 agree.
  assert.equal(row.state, 'settled');
  assert.equal(a.run_id, row.run_id); assert.equal(a.attempt_id, row.attempt_id);
  assert.equal(a.envelope!.lease_epoch, row.lease_epoch); assert.equal(a.envelope!.cancel_generation, row.cancel_generation);
  assert.equal(a.report!.reservation_id, row.reservation_id); assert.equal(a.report!.artifact_id, row.artifact_id);
  assert.equal(j.active_run_id, null); assert.equal(a.phase, 'completed');
  const task = (await one<{ state: string; current_submission_id: string }>(app, 'SELECT state,current_submission_id FROM tasks WHERE id=?', a.envelope!.task_id))!;
  assert.equal(task.state, 'review');
  assert.equal(task.current_submission_id, (a.submission_result!.submitted as { id: string }).id);
  assert.equal(await n(app, 'SELECT COUNT(*) AS n FROM task_submissions'), 1, 'one submission');
  return { runs: runs.length, chat: p.chat, run_state: row.state };
}

test('case 2a: crash after the envelope checkpoint but before the execution POST is sent: no duplicate effect (safety)', async () => {
  const p = provider('ok');
  const app = await open(p);
  try {
    let armed = true;
    const r1 = rig(app, { before: async (m, path) => { if (armed && m === 'POST' && path.endsWith('/execution-runs')) { armed = false; r1.kill(); throw new Error('crash'); } } });
    const s1 = await drive(r1);
    assert.equal(r1.journal().attempts[0]!.phase, 'sending', 'durable journal says an execution POST may have been sent');
    assert.equal(await n(app, 'SELECT COUNT(*) AS n FROM execution_runs'), 0, 'server never saw the envelope');
    const r2 = rig(app, { journal: r1.journal() });
    const s2 = await drive(r2);
    console.log('G2_CASE2A ' + JSON.stringify({ crashed: s1, restart: s2, chat: p.chat, runs: await n(app, 'SELECT COUNT(*) AS n FROM execution_runs') }));
    assert.ok(p.chat <= 1);
    assert.equal(await n(app, 'SELECT COUNT(*) AS n FROM execution_runs'), s2.disposition === 'AWAITING_REVIEW' ? 1 : 0);
    assert.equal(await n(app, 'SELECT COUNT(*) AS n FROM budget_reservations'), s2.disposition === 'AWAITING_REVIEW' ? 1 : 0);
  } finally { await app.close(); }
});

// RULE: a restart from a saved journal is recoverable. CAUSE of RED: the durable phase 'sending' is written before the POST
// (scripts/orch/driver.ts:295); when the POST never reached the server, status() is NOT_FOUND -> null and the driver throws
// execution_response_unknown (driver.ts:464) on every restart. The unsent envelope is never re-sent although run_id makes it idempotent.
test('case 2a-liveness: crash before the execution POST is delivered: restart reaches the run instead of holding forever',
  async () => {
  const p = provider('ok');
  const app = await open(p);
  try {
    let armed = true;
    const r1 = rig(app, { before: async (m, path) => { if (armed && m === 'POST' && path.endsWith('/execution-runs')) { armed = false; r1.kill(); throw new Error('crash'); } } });
    await drive(r1);
    const r2 = rig(app, { journal: r1.journal() });
    const s2 = await drive(r2);
    const r3 = rig(app, { journal: r2.journal() });
    const s3 = await drive(r3);
    console.log('G2_CASE2A_LIVENESS ' + JSON.stringify({ restart1: s2, restart2: s3, chat: p.chat }));
    // The very first restart re-sends the exact journaled envelope and completes; a further restart finds nothing to redo.
    assert.equal(s2.disposition, 'AWAITING_REVIEW', JSON.stringify(s2));
    assert.equal(s3.disposition, 'IDLE', JSON.stringify(s3));
    assert.equal(p.chat, 1, 'exactly one chat POST');
    assert.equal(await n(app, 'SELECT COUNT(*) AS n FROM execution_runs'), 1, 'exactly one run');
    assert.equal(await n(app, 'SELECT COUNT(*) AS n FROM budget_reservations'), 1, 'exactly one reservation');
    assert.equal(r2.journal().attempts[0]!.envelope_sha256, r1.journal().attempts[0]!.envelope_sha256, 'same envelope re-sent');
    assert.equal(r2.journal().attempts.length, 1, 'no new attempt');
  } finally { await app.close(); }
});

test('case 2b: crash while the model call is in flight (after reserve): restart reads back, no second chat POST, one row/reservation/actual', async () => {
  const p = provider('ok');
  const app = await open(p);
  try {
    let release: () => void = () => undefined;
    const gate = new Promise<void>(res => { release = res; });
    const r1 = rig(app);
    p.onChat = async () => { p.onChat = undefined; r1.kill(); await gate; };
    const s1 = await drive(r1);
    assert.equal(p.chat, 1);
    assert.equal(r1.journal().attempts[0]!.phase, 'sending');
    const mid = await one<RunRow>(app, 'SELECT * FROM execution_runs');
    assert.equal(mid?.state, 'sending', 'server run is still in flight');
    assert.ok(mid!.reservation_id, 'reservation exists before the model call completed');
    // Restart while the provider call is still outstanding: must not send a second chat.
    const r2 = rig(app, { journal: r1.journal() });
    const s2 = await drive(r2);
    assert.equal(s2.disposition, 'HOLD'); assert.equal(p.chat, 1, 'no second chat POST while the first is outstanding');
    release();
    await waitFor(app, 'SELECT state AS s FROM execution_runs', row => row?.s !== 'sending');
    const r3 = rig(app, { journal: r2.journal() });
    const s3 = await drive(r3);
    const out = await recovered(app, p, r3, s3);
    console.log('G2_CASE2B ' + JSON.stringify({ killed: s1.reason, restart_in_flight: s2.reason, restart_after: s3, ...out }));
  } finally { await app.close(); }
});

test('case 2c: crash after the response/artifact exists but before the submission is sent: restart submits once', async () => {
  const p = provider('ok');
  const app = await open(p);
  try {
    let armed = true;
    const r1 = rig(app, { before: async (m, path) => { if (armed && m === 'POST' && /\/tasks\/[^/]+\/submit$/.test(path)) { armed = false; r1.kill(); throw new Error('crash'); } } });
    await drive(r1);
    const j1 = r1.journal();
    assert.equal(j1.attempts[0]!.phase, 'submitting');
    assert.equal(await n(app, 'SELECT COUNT(*) AS n FROM task_submissions'), 0);
    assert.equal(await n(app, "SELECT COUNT(*) AS n FROM execution_runs WHERE state='settled'"), 1, 'artifact and settlement are already durable');
    const r2 = rig(app, { journal: j1 });
    const s2 = await drive(r2);
    console.log('G2_CASE2C ' + JSON.stringify(await recovered(app, p, r2, s2)));
  } finally { await app.close(); }
});

test('case 2d: crash after the submit was delivered but its response lost: restart replays the same key, one submission', async () => {
  const p = provider('ok');
  const app = await open(p);
  try {
    let armed = true;
    const r1 = rig(app, { after: async (m, path) => { if (armed && m === 'POST' && /\/tasks\/[^/]+\/submit$/.test(path)) { armed = false; r1.kill(); throw new Error('crash'); } } });
    await drive(r1);
    assert.equal(r1.journal().attempts[0]!.phase, 'submitting');
    assert.equal(await n(app, 'SELECT COUNT(*) AS n FROM task_submissions'), 1, 'submit landed server-side');
    const key = r1.journal().attempts[0]!.submission!.key;
    const r2 = rig(app, { journal: r1.journal() });
    const s2 = await drive(r2);
    assert.equal(r2.journal().attempts[0]!.submission!.key, key, 'same intent reuses the same idempotency key');
    console.log('G2_CASE2D ' + JSON.stringify(await recovered(app, p, r2, s2)));
  } finally { await app.close(); }
});

// ---- Case 3 ---------------------------------------------------------------------------------
async function staleEpoch(takeover: 'other_principal' | 'same_principal_new_epoch') {
  const p = provider('ok');
  const app = await open(p);
  try {
    let armed = true;
    const r1 = rig(app, { before: async (m, path) => {
      if (armed && m === 'POST' && path.endsWith('/execution-runs')) {
        armed = false;
        // The lease is re-claimed under a new epoch after the driver's last renew and before its execution POST.
        await app.db.prepare('UPDATE task_leases SET holder_id=?, lease_epoch=lease_epoch+1, expires_at_ms=? WHERE task_id=(SELECT id FROM tasks)')
          .bind(takeover === 'other_principal' ? 'synthetic:beta' : 'synthetic:alpha', Date.now() + 60_000).all();
      }
    } });
    const s1 = await drive(r1);
    const a = r1.journal().attempts[0]!;
    const cur = (await one<{ lease_epoch: number; holder_id: string }>(app, 'SELECT lease_epoch,holder_id FROM task_leases'))!;
    assert.ok(cur.lease_epoch > a.envelope!.lease_epoch, 'server epoch moved past the driver envelope');
    assert.equal(s1.disposition, 'HOLD', JSON.stringify(s1));
    assert.equal(p.chat, 0, 'no provider call under a stale epoch');
    assert.equal(a.submission, undefined, 'journal produced no submission');
    assert.ok(!r1.trace.some(t => /\/submit/.test(t)));
    const row = (await one<RunRow>(app, 'SELECT * FROM execution_runs WHERE run_id=?', a.run_id))!;
    assert.equal(row.state, 'rejected'); assert.equal(row.failure, 'stale_epoch');
    assert.equal(row.reservation_id, null);
    assert.equal(await n(app, 'SELECT COUNT(*) AS n FROM budget_reservations'), 0);
    assert.equal(await n(app, 'SELECT COUNT(*) AS n FROM budget_actuals'), 0);
    assert.equal(await n(app, 'SELECT COUNT(*) AS n FROM task_submissions'), 0);
    assert.equal(await n(app, "SELECT COUNT(*) AS n FROM tasks WHERE state='review'"), 0);
    // The old envelope stays refused on replay and on /resume; a restarted driver does not get through either.
    for (const path of ['/execution-runs', '/execution-runs/resume']) {
      const rep = await post(app, path, a.envelope);
      assert.equal(rep.body.data?.state, 'rejected', path + JSON.stringify(rep.body));
    }
    const s2 = await drive(rig(app, { journal: r1.journal() }));
    assert.equal(s2.disposition, 'HOLD');
    assert.equal(p.chat, 0);
    assert.equal(await n(app, 'SELECT COUNT(*) AS n FROM budget_reservations'), 0);
    assert.equal(await n(app, 'SELECT COUNT(*) AS n FROM task_submissions'), 0);
    console.log('G2_CASE3_' + takeover + ' ' + JSON.stringify({ driver: s1.reason, restart: s2.reason, run_state: row.state, failure: row.failure, envelope_epoch: a.envelope!.lease_epoch, server_epoch: cur.lease_epoch, holder: cur.holder_id }));
  } finally { await app.close(); }
}
test('case 3a: stale epoch (lease re-claimed by another principal): refused, no provider call, no submission', () => staleEpoch('other_principal'));
test('case 3b: stale epoch (same principal, epoch bumped): refused, no provider call, no submission', () => staleEpoch('same_principal_new_epoch'));

// ---- Case 4 ---------------------------------------------------------------------------------
test('case 4: duplicate heartbeat, reconcile, submit and native-submit events create no duplicate rows', async () => {
  const p = provider('ok');
  const app = await open(p);
  try {
    const hb: { status: number; alive: unknown; failure: unknown }[] = [];
    const heartbeat = async (a: { envelope: NonNullable<DriverJournal['attempts'][number]['envelope']> }, execution_generation?: number) => {
      const e = a.envelope;
      const r = await post(app, '/execution-runs/heartbeat', { schema_version: '1', task_id: e.task_id, run_id: e.run_id, attempt_id: e.attempt_id,
        lease_epoch: e.lease_epoch, intent_revision: e.intent_revision, cancel_generation: e.cancel_generation, ...(execution_generation === undefined ? {} : { execution_generation }) });
      hb.push({ status: r.status, alive: r.body.data?.alive, failure: r.body.data?.failure });
    };
    const r = rig(app);
    let midLedger: Awaited<ReturnType<typeof ledger>> | null = null;
    p.onChat = async () => {
      p.onChat = undefined;
      const a = r.journal().attempts[0]!;
      const view = await (await app.mf.dispatchFetch(`${ROOT}/execution-runs/${a.run_id}`, { headers: ALPHA })).json() as { data: { execution_generation: number } };
      const before = await ledger(app);
      await heartbeat({ envelope: a.envelope! }, view.data.execution_generation);
      await heartbeat({ envelope: a.envelope! }, view.data.execution_generation);
      midLedger = { ...before };
      assert.deepEqual(await ledger(app), before, 'duplicate mid-run heartbeats added no rows');
    };
    const summary = await drive(r);
    assert.equal(summary.disposition, 'AWAITING_REVIEW', JSON.stringify(summary) + r.trace.join('|'));
    assert.ok(midLedger, 'mid-run duplicate heartbeats ran');
    const a = r.journal().attempts[0]!; const e = a.envelope!;
    const settled = await ledger(app);
    assert.deepEqual(settled, { runs: 1, checkpoints: 1, reservations: 1, actuals: 1, receipts: 1, submissions: 1, messages: settled.messages });

    // Duplicate reconcile.
    const rec: unknown[] = [];
    for (let i = 0; i < 2; i++) { const x = await post(app, '/execution-runs/reconcile', { schema_version: '1', run_id: a.run_id }); rec.push({ status: x.status, chat_posts: x.body.data?.chat_posts, fetches: x.body.data?.fetches, state: x.body.data?.state }); assert.equal(x.status, 200); assert.equal(x.body.data?.chat_posts, 0); }
    // Duplicate heartbeat after the run is terminal.
    await heartbeat({ envelope: e }); await heartbeat({ envelope: e });
    assert.ok(hb.slice(2).every(h => h.alive === false), 'terminal run never heartbeats alive: ' + JSON.stringify(hb));
    // Duplicate submit: same key (replay) and a new key for the same intent.
    const sub = a.submission!;
    const subPath = `/tasks/${e.task_id}/submit`;
    const again = await post(app, subPath, sub.body, { 'Idempotency-Key': sub.key });
    const fresh = await post(app, subPath, sub.body, { 'Idempotency-Key': 'g2c-other-key-0001' });
    // Duplicate native-submit: the native lane is not driven here; a replayed/forged one must still not create rows.
    const nat: number[] = [];
    for (let i = 0; i < 2; i++) nat.push((await post(app, '/execution-runs/native-submit', { schema_version: '1', run_id: a.run_id, attempt_id: a.attempt_id, task_id: e.task_id,
      lease_epoch: e.lease_epoch, intent_revision: e.intent_revision, cancel_generation: e.cancel_generation, expected_version: 1, idempotency_key: 'g2c-native-0001', receipt_json: '{}' })).status);
    console.log('G2_CASE4 ' + JSON.stringify({ heartbeats: hb, reconcile: rec, submit_same_key: again.status, submit_new_key: fresh.status, native: nat, ledger: await ledger(app) }));
    assert.equal(again.status, 200);
    assert.equal(again.body.data?.submitted && (again.body.data.submitted as { id: string }).id, (a.submission_result!.submitted as { id: string }).id, 'replay returns the original submission');
    assert.notEqual(fresh.status, 200, 'a second submission under a new key is refused');
    assert.ok(nat.every(s => s >= 400), 'native-submit without an approved native run is refused: ' + nat);
    assert.deepEqual(await ledger(app), settled, 'no duplicate rows after any duplicate event');
    assert.equal(p.chat, 1);
  } finally { await app.close(); }
});

// ---- Case 5 ---------------------------------------------------------------------------------
test('case 5a: provider answers after the run was canceled: cost recorded once, never refunded, run never flips to settled', async () => {
  const p = provider('ok');
  const app = await open(p);
  try {
    const r = rig(app);
    let id = '', runId = '';
    p.onChat = async () => { p.onChat = undefined; id = await taskId(app); runId = r.journal().active_run_id!; await interrupt(app, id, runId); };
    const s1 = await drive(r);
    assert.equal(s1.disposition, 'HOLD'); assert.equal(p.chat, 1);
    const snap = async () => ({
      run: await one<RunRow>(app, 'SELECT * FROM execution_runs WHERE run_id=?', runId),
      res: await all<{ state: string; pending_reason: string | null; micro_usd: number }>(app, 'SELECT state,pending_reason,micro_usd FROM budget_reservations'),
      act: await all<{ micro_usd: number; generation_id: string }>(app, 'SELECT micro_usd,generation_id FROM budget_actuals'),
      l: await ledger(app),
    });
    const first = await snap();
    assert.equal(first.run!.state, 'canceled'); assert.equal(first.run!.artifact_id, null);
    assert.equal(first.act.length, 1, 'late provider cost counted once');
    assert.ok(first.act[0]!.micro_usd > 0);
    assert.equal(first.res.length, 1);
    assert.equal(first.res[0]!.state, 'settled', 'the hold converts to the actual; it is not refunded: ' + JSON.stringify(first.res));
    assert.notEqual(first.res[0]!.state, 'closed_no_charge');
    // Late events replayed after the fact cannot flip the run or charge again.
    const e = r.journal().attempts[0]!.envelope!;
    const late: unknown[] = [];
    for (const path of ['/execution-runs', '/execution-runs/resume', '/execution-runs/reconcile']) {
      const x = await post(app, path, path.endsWith('reconcile') ? { schema_version: '1', run_id: runId } : e);
      late.push({ path, status: x.status, state: x.body.data?.state });
      assert.notEqual(x.body.data?.state, 'settled', path);
    }
    const s2 = await drive(rig(app, { journal: r.journal() }));
    assert.equal(s2.disposition, 'HOLD');
    const last = await snap();
    console.log('G2_CASE5A ' + JSON.stringify({ driver: s1.reason, restart: s2.reason, run_state: last.run!.state, failure: last.run!.failure, reservation: last.res, actuals: last.act, late, chat: p.chat }));
    assert.deepEqual(last, first, 'late replays changed nothing');
    assert.equal(p.chat, 1);
    assert.equal(await n(app, "SELECT COUNT(*) AS n FROM tasks WHERE id=? AND state='review'", id), 0);
    assert.equal(await n(app, 'SELECT COUNT(*) AS n FROM task_submissions'), 0);
  } finally { await app.close(); }
});

test('case 5b: driver hits its runtime bound while the provider is slow: cost recorded once, hold not refunded, driver submits nothing', async () => {
  const p = provider('ok'); p.delayMs = 3500;
  const app = await open(p);
  try {
    const r = rig(app);
    const s1 = await drive(r, { max_runtime_ms: 1500 });
    assert.equal(s1.disposition, 'HOLD'); // reason observed: execution_response_unknown (the abort surfaces as a lost response, not as runtime_bound)
    assert.match(String(s1.reason), /^(runtime_bound|execution_response_unknown)$/);
    assert.equal(r.journal().attempts[0]!.submission, undefined);
    await waitFor(app, 'SELECT state AS s FROM execution_runs', row => row?.s !== 'sending');
    const run = (await one<RunRow>(app, 'SELECT * FROM execution_runs'))!;
    const res = await all<{ state: string; pending_reason: string | null }>(app, 'SELECT state,pending_reason FROM budget_reservations');
    const act = await all<{ micro_usd: number }>(app, 'SELECT micro_usd FROM budget_actuals');
    console.log('G2_CASE5B ' + JSON.stringify({ driver: s1.reason, run_state: run.state, failure: run.failure, reservation: res, actuals: act, chat: p.chat }));
    assert.equal(p.chat, 1);
    assert.equal(act.length, 1, 'cost recorded exactly once');
    assert.equal(res.length, 1);
    assert.notEqual(res[0]!.state, 'closed_no_charge', 'a timeout never refunds the hold');
    assert.equal(res[0]!.state, 'settled');
    assert.equal(await n(app, 'SELECT COUNT(*) AS n FROM task_submissions'), 0, 'the timed-out driver submitted nothing');
    assert.equal(await n(app, "SELECT COUNT(*) AS n FROM tasks WHERE state='review'"), 0);
  } finally { await app.close(); }
});

// ---- Case 6 ---------------------------------------------------------------------------------
test('case 6a: lost response -> UNKNOWN blocks redispatch (same journal and a fresh driver), the hold stays counted', async () => {
  const p = provider('lost');
  const app = await open(p);
  try {
    const r1 = rig(app);
    const s1 = await drive(r1);
    assert.equal(s1.disposition, 'HOLD'); assert.equal(p.chat, 1);
    const a = r1.journal().attempts[0]!;
    const unknown = (await one<RunRow>(app, 'SELECT * FROM execution_runs WHERE run_id=?', a.run_id))!;
    assert.equal(unknown.state, 'unknown'); assert.equal(unknown.generation_id, null);
    const hold = (await one<{ state: string; pending_reason: string; reservation_id: string }>(app, 'SELECT reservation_id,state,pending_reason FROM budget_reservations'))!;
    assert.equal(hold.state, 'pending_actual');
    // Same journal restarts: still no second chat.
    const r2 = rig(app, { journal: r1.journal() }); const s2 = await drive(r2);
    assert.equal(s2.disposition, 'HOLD'); assert.equal(p.chat, 1, 'same-journal restart did not re-dispatch');
    // A fresh driver (new journal) after the task lease lapsed reclaims the task and tries to run it.
    await app.db.prepare('UPDATE task_leases SET expires_at_ms=1').all();
    const r3 = rig(app); const s3 = await drive(r3);
    const rows = await all<RunRow>(app, 'SELECT run_id,state,failure,reservation_id FROM execution_runs ORDER BY created_at');
    // Reconcile cannot resolve an effect whose generation id was never learned; it must say so and charge nothing new.
    const rec = await post(app, '/execution-runs/reconcile', { schema_version: '1', run_id: a.run_id });
    console.log('G2_CASE6A ' + JSON.stringify({ first: s1.reason, restart: s2.reason, fresh: s3, chat: p.chat, rows, reconcile: rec.body.data ? { state: rec.body.data.state, failure: rec.body.data.failure, chat_posts: rec.body.data.chat_posts, fetches: rec.body.data.fetches } : rec.body }));
    assert.equal(p.chat, 1, 'a fresh driver did not send a second chat while the unknown effect is unresolved');
    assert.equal(s3.disposition, 'HOLD'); assert.equal(s3.reason, 'prior_task_run_unresolved');
    assert.equal(await n(app, 'SELECT COUNT(*) AS n FROM budget_reservations'), 1, 'no second reservation');
    assert.equal(await n(app, 'SELECT COUNT(*) AS n FROM budget_actuals'), 0);
    assert.equal(rec.status, 200); assert.equal(rec.body.data?.chat_posts, 0); assert.equal(rec.body.data?.failure, 'generation_unknown');
    assert.equal(rec.body.data?.state, 'unknown');
    assert.equal(p.gen, 0, 'no generation id to read back');
    assert.equal((await one<{ state: string }>(app, 'SELECT state FROM budget_reservations'))!.state, 'pending_actual', 'hold still counted');
    assert.equal(await n(app, 'SELECT COUNT(*) AS n FROM task_submissions'), 0);
  } finally { await app.close(); }
});

test('case 6b: cost-unknown effect is read back under the SAME run/reservation key once the generation endpoint answers, then resolves', async () => {
  const p = provider('ok'); p.genStatus = 404;
  const app = await open(p);
  try {
    const r1 = rig(app);
    const s1 = await drive(r1);   // the worker waits out its own cost retries (~30s) before reporting cost_unknown
    assert.equal(s1.disposition, 'HOLD', JSON.stringify(s1)); assert.equal(s1.reason, 'ambiguous_provider_effect');
    const a = r1.journal().attempts[0]!;
    const unk = (await one<RunRow>(app, 'SELECT * FROM execution_runs WHERE run_id=?', a.run_id))!;
    assert.equal(unk.state, 'unknown'); assert.equal(unk.failure, 'cost_unknown');
    assert.ok(unk.generation_id && unk.artifact_id && unk.reservation_id);
    assert.equal(p.chat, 1);
    assert.equal(await n(app, 'SELECT COUNT(*) AS n FROM budget_actuals'), 0);
    assert.equal((await one<{ state: string }>(app, 'SELECT state FROM budget_reservations'))!.state, 'pending_actual');
    // Restart while the endpoint still answers 404: unknown stays unknown, no re-dispatch, no task submission.
    const r2 = rig(app, { journal: r1.journal() }); const s2 = await drive(r2);
    assert.equal(s2.disposition, 'HOLD'); assert.equal(p.chat, 1);
    assert.equal(await n(app, 'SELECT COUNT(*) AS n FROM task_submissions'), 0);
    assert.equal((await one<RunRow>(app, 'SELECT * FROM execution_runs'))!.state, 'unknown');
    // The generation endpoint now returns the cost: the next restart reads it back under the existing identity.
    p.genStatus = 200;
    const r3 = rig(app, { journal: r2.journal() }); const s3 = await drive(r3);
    const runs = await all<RunRow>(app, 'SELECT * FROM execution_runs');
    const act = await all<{ generation_id: string; reservation_id: string; micro_usd: number }>(app, 'SELECT * FROM budget_actuals');
    const res = await all<{ reservation_id: string; state: string }>(app, 'SELECT reservation_id,state FROM budget_reservations');
    console.log('G2_CASE6B ' + JSON.stringify({ first: s1.reason, restart_404: s2.reason, restart_200: s3, chat: p.chat, runs: runs.map(x => [x.run_id === a.run_id, x.state, x.failure]), actuals: act.length, reservation: res.map(x => x.state) }));
    assert.equal(p.chat, 1, 'resolution never re-dispatched');
    assert.equal(runs.length, 1); assert.equal(runs[0]!.run_id, a.run_id); assert.equal(runs[0]!.reservation_id, unk.reservation_id); assert.equal(runs[0]!.generation_id, unk.generation_id);
    assert.equal(act.length, 1); assert.equal(act[0]!.reservation_id, unk.reservation_id); assert.equal(act[0]!.generation_id, unk.generation_id);
    assert.equal(res.length, 1); assert.equal(res[0]!.state, 'settled');
    assert.equal(runs[0]!.state, 'settled');
    assert.equal(s3.disposition, 'AWAITING_REVIEW', JSON.stringify(s3));
    assert.equal(await n(app, 'SELECT COUNT(*) AS n FROM task_submissions'), 1);
  } finally { await app.close(); }
});
