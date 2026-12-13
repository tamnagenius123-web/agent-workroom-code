import test from 'node:test';
import assert from 'node:assert/strict';
import { harness } from '../scripts/local-harness.ts';
import { digest, runDriver, type DriverIO, type DriverJournal, type Envelope } from '../scripts/orch/driver.ts';
import { hashEvaluationEvidence } from '../src/server/run-evaluation.ts';

// G1 conformance evidence: the REAL runDriver talks to a REAL worker (Miniflare,
// dist/local-worker.mjs) whose only outbound path is the mock provider below.
const CHAT = 'https://openrouter.ai/api/v1/chat/completions';
const GENERATION = 'https://openrouter.ai/api/v1/generation';
const ROOT = 'http://127.0.0.1/api/v1/rooms/room_main';
const ALPHA = { Authorization: 'Bearer local-alpha-fixture' };
const BETA = { Authorization: 'Bearer local-beta-fixture' };
const ENDPOINT = digest('http://127.0.0.1');

type Mode = 'ok' | 'lost' | 'costly' | 'late' | 'over_hold';
interface Provider { mode: Mode; chat: number; gen: number; released?: boolean; cost?: number; onChat?: () => Promise<void>; blocked: string[] }
function provider(mode: Mode): Provider { return { mode, chat: 0, gen: 0, blocked: [] }; }
function outbound(p: Provider) {
  return async (request: Request): Promise<Response> => {
    if (request.method === 'POST' && request.url === CHAT) {
      p.chat++;
      if (p.onChat) await p.onChat();
      if (p.mode === 'lost') throw new Error('socket closed');
      return Response.json({ id: 'gen-e2e', choices: [{ message: { content: 'hello from model' } }], usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 } });
    }
    if (request.method === 'GET' && request.url.startsWith(GENERATION)) {
      p.gen++;
      // 'costly' reports 5 USD for one call: far above the 845 micro-USD hold and the cap.
      // 'late' hides the cost (404) until released, then reports 5 USD. 'over_hold' reports 1000 micro-USD: above the hold, far below the cap.
      if (p.mode === 'late' && !p.released) return new Response('not yet', { status: 404 });
      const total = p.cost !== undefined ? p.cost : p.mode === 'costly' || p.mode === 'late' ? 5 : p.mode === 'over_hold' ? 0.001 : 0.000021;
      return Response.json({ data: { id: 'gen-e2e', total_cost: total, tokens_prompt: 4, tokens_completion: 2, provider_name: 'mock', model: 'z-ai/glm-5.3-flash' } });
    }
    p.blocked.push(request.method + ' ' + request.url);
    return new Response('blocked', { status: 599 });
  };
}

type App = Awaited<ReturnType<typeof harness>>;
async function open(p: Provider, bindings: Record<string, string | number> = {}) {
  const app = await harness({ through: 84, seed: true, bindings: { OPENROUTER_API_KEY: 'test-key', ...bindings }, outboundService: outbound(p) });
  await app.db.prepare(`INSERT INTO owner_directives(id,room_id,actor_id,text,message_id,idempotency_key,request_hash,created_at)
    VALUES ('dir_g1','room_main','user:minsung','north',NULL,'intent-key-g1','hash-g1','2026-11-22T00:00:00.000Z')`).all();
  await app.db.prepare(`INSERT INTO intent_versions(version,north_star,intent_md,parent_version,directive_id,author_principal,content_hash,created_at)
    VALUES (4,'north','do the one job',NULL,'dir_g1','user:minsung','hash-g1','2026-11-22T00:00:00.000Z')`).all();
  await app.db.prepare("INSERT OR IGNORE INTO principal_roles(principal_id,kind) VALUES ('synthetic:beta','agent')").all();
  const made = await app.mf.dispatchFetch(ROOT + '/tasks', { method: 'POST',
    headers: { ...ALPHA, 'Content-Type': 'application/json', 'Idempotency-Key': 'g1-e2e-create-0001' },
    body: JSON.stringify({ schema_version: '1', goal: 'one job', done_conditions: ['Produce the requested text'] }) });
  if (made.status !== 200 && made.status !== 201) { await app.close(); assert.fail('task create ' + made.status); }
  return app;
}

interface Rig { io: DriverIO; journal: () => DriverJournal; trace: string[]; inject?: (path: string) => Promise<void> }
function rig(app: App, before?: (method: string, path: string) => Promise<void>): Rig {
  let saved: unknown = null;
  const trace: string[] = [];
  const io: DriverIO = {
    rest: async (method, path, body, o = {}) => {
      if (before) await before(method, path);
      const r = await app.mf.dispatchFetch('http://127.0.0.1' + path, { method,
        headers: { ...ALPHA, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(o.key ? { 'Idempotency-Key': o.key } : {}) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      const j = await r.json() as Envelope; trace.push(`${method} ${path.split('?')[0]} -> ${r.status}`); return j;
    },
    mcp: async (name, input) => {
      const r = await app.mf.dispatchFetch('http://127.0.0.1/mcp', { method: 'POST',
        headers: { ...ALPHA, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': '2026-07-28', 'MCP-Method': 'tools/call', 'Mcp-Name': name },
        body: JSON.stringify({ jsonrpc: '2.0', id: crypto.randomUUID(), method: 'tools/call', params: { name, arguments: input,
          _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} } } }) });
      const rpc = JSON.parse(await r.text()) as { result?: { structuredContent?: Envelope } } & Envelope;
      trace.push(`MCP ${name} -> ${r.status}`);
      if (rpc.ok === false) return rpc;
      if (!r.ok || !rpc.result?.structuredContent) return { ok: false, error: { code: 'mcp_response_unavailable' } };
      return rpc.result.structuredContent;
    },
    load: async () => saved, save: async j => { saved = structuredClone(j); },
  };
  return { io, journal: () => saved as DriverJournal, trace };
}
const drive = (r: Rig) => runDriver({ execute: true, endpoint_sha256: ENDPOINT, heartbeat_ms: 2000, max_runtime_ms: 60_000 }, r.io);

const one = async <T>(app: App, sql: string, ...args: unknown[]) => await app.db.prepare(sql).bind(...args).first<T>();
const all = async <T>(app: App, sql: string, ...args: unknown[]): Promise<T[]> => (await app.db.prepare(sql).bind(...args).all<T>()).results as T[];
const n = async (app: App, sql: string, ...args: unknown[]) => (await one<{ n: number }>(app, sql, ...args))!.n;
interface RunRow { run_id: string; attempt_id: string; task_id: string; principal_id: string; lease_epoch: number; intent_revision: number; cancel_generation: number;
  context_digest: string; state: string; failure: string | null; generation_id: string | null; reservation_id: string | null; artifact_id: string | null; receipt_id: string | null; trace_json: string }

async function evaluate(app: App, runId: string, headers: Record<string, string>, tag: string) {
  const base = `${ROOT}/execution-runs/${runId}/evaluation`;
  const H = { ...headers, 'Content-Type': 'application/json' };
  const fr = await app.mf.dispatchFetch(base + '/manifest', { method: 'POST', headers: { ...H, 'Idempotency-Key': `g1-freeze-${tag}-0001` }, body: JSON.stringify({ schema_version: '1' }) });
  const frozen = await fr.json() as { ok: boolean; data?: { id: string; result: { manifest_digest: string; manifest: { expected_shards: { condition_id: string }[] } } }; error?: { code: string } };
  if (fr.status !== 200 && fr.status !== 201) return { freeze: fr.status, record: 0, body: frozen };
  const m = frozen.data!.result;
  const shards = await Promise.all(m.manifest.expected_shards.map(async (c, i) => { const evidence = `g1 e2e checked ${c.condition_id}`;
    return { condition_id: c.condition_id, command: `g1-check-${i}`, exit_code: 0, cases: [{ case_id: `case-${i}`, status: 'PASS', evidence, evidence_sha256: await hashEvaluationEvidence(evidence) }] }; }));
  const ev = await app.mf.dispatchFetch(base, { method: 'POST', headers: { ...H, 'Idempotency-Key': `g1-eval-${tag}-0001` },
    body: JSON.stringify({ schema_version: '1', manifest_id: frozen.data!.id, manifest_digest: m.manifest_digest, shards }) });
  return { freeze: fr.status, record: ev.status, body: await ev.json() as { ok: boolean; data?: { disposition?: string } } };
}

test('G1 happy path: one chain under one run/attempt/generation/intent, independent receipt, per-link table', async () => {
  const p = provider('ok');
  const app = await open(p);
  try {
    const r = rig(app);
    const summary = await drive(r);
    assert.equal(summary.disposition, 'AWAITING_REVIEW', JSON.stringify(summary) + r.trace.join('|'));
    assert.equal(summary.completed, 1);
    const j = r.journal(); const a = j.attempts[0]!;
    assert.equal(a.phase, 'completed');
    assert.equal(j.active_run_id, null);
    // The driver followed the required wire order.
    assert.ok(r.trace.some(t => t.startsWith('MCP workroom_task_claim_next -> 200')), 'claim_next');
    assert.ok(r.trace.includes('GET /v1/intent -> 200'), 'intent');
    assert.ok(r.trace.some(t => t.startsWith('MCP workroom_context_pack -> 200')), 'context_pack');
    assert.ok(r.trace.includes('POST /api/v1/rooms/room_main/execution-runs -> 200'), 'execution-runs');
    assert.ok(r.trace.some(t => /POST .*\/tasks\/.+\/submit -> 200/.test(t)), 'submit');
    assert.equal(p.chat, 1, 'exactly one provider chat POST');
    assert.deepEqual(p.blocked, [], 'no unmocked egress');

    const runs = await all<RunRow>(app, 'SELECT * FROM execution_runs WHERE task_id=?', a.task!.task.id);
    assert.equal(runs.length, 1);
    const row = runs[0]!;
    assert.equal(row.state, 'settled');
    assert.equal(row.failure, null);
    const env = a.envelope!;
    assert.equal(row.run_id, a.run_id); assert.equal(row.attempt_id, a.attempt_id);
    assert.equal(row.lease_epoch, env.lease_epoch); assert.equal(row.intent_revision, env.intent_revision);
    assert.equal(row.cancel_generation, env.cancel_generation);
    assert.equal(row.intent_revision, 4, 'intent revision is the live intent version');
    assert.equal(row.principal_id, j.principal_id);
    // The server-side context digest is sha256(prompt actually received); that prompt embeds the exact validated context pack.
    assert.equal(row.context_digest, Buffer.from(digest(env.prompt), 'hex').toString('base64url'), 'server stores base64url sha256(prompt)');
    assert.ok(env.prompt.includes(a.material!.context_json), 'prompt carries the context pack verbatim');
    assert.equal(digest(a.material!.context_json), a.material!.context_sha256);

    // Reservation / actual: same ids, counted once.
    const res = (await one<{ reservation_id: string; attempt_id: string; run_id: string; state: string; micro_usd: number; generation_id: string }>(app,
      'SELECT * FROM budget_reservations WHERE attempt_id=?', a.attempt_id))!;
    assert.equal(res.run_id, a.run_id); assert.equal(res.state, 'settled'); assert.equal(res.reservation_id, row.reservation_id);
    const act = await all<{ reservation_id: string; micro_usd: number; generation_id: string }>(app, 'SELECT * FROM budget_actuals');
    assert.equal(act.length, 1); assert.equal(act[0]!.reservation_id, res.reservation_id);
    assert.equal(act[0]!.generation_id, row.generation_id); assert.ok(act[0]!.micro_usd <= res.micro_usd);
    // Checkpoint, artifact, supervisor receipt, submission.
    const cp = (await one<{ checkpoint_step: string; attempt_id: string; lease_epoch: number; intent_revision: number; cancel_generation: number; tool_digest: string; model_text: string }>(app,
      'SELECT * FROM execution_checkpoints WHERE run_id=?', a.run_id))!;
    assert.equal(cp.checkpoint_step, 'settled'); assert.equal(cp.attempt_id, a.attempt_id);
    assert.equal(cp.lease_epoch, env.lease_epoch); assert.equal(cp.intent_revision, env.intent_revision);
    assert.equal(Buffer.from(digest(cp.model_text), 'hex').toString('base64url'), cp.tool_digest, 'server tool step is sha256(model text)');
    const art = (await one<{ actor_id: string; text: string }>(app, 'SELECT actor_id,text FROM messages WHERE id=?', row.artifact_id))!;
    assert.equal(art.actor_id, j.principal_id); assert.equal(art.text, 'hello from model');
    const sub = (await one<{ id: string; artifact_message_id: string; lease_epoch: number; actor_id: string }>(app,
      'SELECT id,artifact_message_id,lease_epoch,actor_id FROM task_submissions WHERE task_id=?', env.task_id).catch(() => null));
    const task = (await one<{ state: string; current_submission_id: string }>(app, 'SELECT state,current_submission_id FROM tasks WHERE id=?', env.task_id))!;
    assert.equal(task.state, 'review');
    assert.equal(task.current_submission_id, (a.submission_result!.submitted as { id: string }).id);
    assert.equal((a.submission_result!.submitted as { artifact_message_id: string }).artifact_message_id, row.artifact_id);
    assert.deepEqual((a.submission!.body.execution), { run_id: a.run_id, attempt_id: a.attempt_id, intent_revision: env.intent_revision, cancel_generation: env.cancel_generation });
    void sub;
    const sup = (await one<{ verifier: string; author_principal: string; disposition: string; run_id: string }>(app, 'SELECT * FROM execution_receipts WHERE run_id=?', a.run_id))!;
    assert.equal(sup.disposition, 'PASS'); assert.equal(sup.verifier, 'verifier:g1'); assert.equal(sup.author_principal, j.principal_id);
    assert.equal(await n(app, 'SELECT COUNT(*) AS n FROM verifier_receipts'), 0, 'supervisor self-check is not an independent receipt');

    // Independent receipt: author refused, second principal records PASS bound to the same run/attempt/artifact.
    const own = await evaluate(app, a.run_id, ALPHA, 'author');
    assert.equal(own.freeze === 403 || own.record === 403, true, 'author evaluation is refused: ' + JSON.stringify(own));
    assert.equal(await n(app, 'SELECT COUNT(*) AS n FROM verifier_receipts'), 0);
    const indep = await evaluate(app, a.run_id, BETA, 'beta');
    assert.equal(indep.record, 200, JSON.stringify(indep));
    const vr = await all<{ principal_id: string; disposition: string; result_json: string; observation_json: string }>(app, 'SELECT * FROM verifier_receipts');
    // Freeze writes a HOLD manifest receipt; the recorded evaluation is the PASS row.
    assert.deepEqual(vr.map(x => x.disposition).sort(), ['HOLD', 'PASS']);
    assert.ok(vr.every(x => x.principal_id === 'synthetic:beta' && x.principal_id !== j.principal_id));
    const pass = vr.find(x => x.disposition === 'PASS')!;
    const bound = pass.result_json + pass.observation_json;
    assert.ok(bound.includes(a.run_id), 'receipt binds run_id');
    assert.ok(bound.includes(a.attempt_id), 'receipt binds attempt_id');
    assert.ok(bound.includes(row.artifact_id!), 'receipt binds artifact');

    const table: Record<string, { status: 'measured' | 'NOT_PROVEN'; evidence: unknown }> = {
      claim: { status: 'measured', evidence: { run_id: a.run_id, attempt_id: a.attempt_id, lease_epoch: env.lease_epoch, task_state: 'in_progress->review' } },
      intent: { status: 'measured', evidence: { intent_revision: env.intent_revision, server_row: row.intent_revision } },
      context: { status: 'measured', evidence: { context_sha256: a.material!.context_sha256, server_context_digest: row.context_digest, note: 'server digest is of the prompt that embeds the context verbatim; no separate context-pack digest column' } },
      admission: { status: 'measured', evidence: { execution_runs_row: row.run_id, state: row.state, cancel_generation: row.cancel_generation } },
      reservation: { status: 'measured', evidence: { reservation_id: res.reservation_id, hold_micro_usd: res.micro_usd, state: res.state } },
      model_call: { status: 'measured', evidence: { provider_chat_posts: p.chat, generation_id: row.generation_id, actual_micro_usd: act[0]!.micro_usd } },
      tool: { status: 'NOT_PROVEN', evidence: { server_tool_step: 'sha256(model text) = ' + cp.tool_digest, reason: 'text lane runs no real tool. Native lane (scripts/orch/native-execution.ts createLocalNativeHook, /execution-runs/native-submit) needs an approved frozen spec file, a git repository and an out-of-repo root plus a model reply in the native action contract; not driven here (separate unit)' } },
      artifact: { status: 'measured', evidence: { artifact_id: row.artifact_id, actor: art.actor_id } },
      settlement: { status: 'measured', evidence: { reservation_state: res.state, actuals_rows: act.length, execution_state: row.state } },
      submission: { status: 'measured', evidence: { submission_id: task.current_submission_id, task_state: task.state } },
      independent_receipt: { status: 'measured', evidence: { verifier_receipt_principal: pass.principal_id, disposition: pass.disposition, author_refused: true } },
    };
    console.log('G1_PER_LINK_TABLE ' + JSON.stringify(table));
  } finally { await app.close(); }
});

test('counterexample (a) provider loss: no settled success, hold stays counted, no double charge', async () => {
  const p = provider('lost');
  const app = await open(p);
  try {
    const r = rig(app);
    const summary = await drive(r);
    assert.equal(summary.disposition, 'HOLD', JSON.stringify(summary));
    assert.equal(summary.completed, 0);
    const a = r.journal().attempts[0]!;
    assert.equal(a.phase, 'held');
    assert.equal(a.submission, undefined, 'driver did not submit');
    assert.ok(!r.trace.some(t => /\/submit/.test(t)));
    assert.equal(p.chat, 1);
    const row = (await one<RunRow>(app, 'SELECT * FROM execution_runs WHERE run_id=?', a.run_id))!;
    assert.notEqual(row.state, 'settled');
    assert.equal(row.artifact_id, null);
    const hold = (await one<{ state: string; pending_reason: string }>(app, 'SELECT state,pending_reason FROM budget_reservations WHERE attempt_id=?', a.attempt_id))!;
    assert.equal(hold.state, 'pending_actual'); assert.equal(hold.pending_reason, 'lost_response');
    assert.equal(await n(app, 'SELECT COUNT(*) AS n FROM budget_actuals'), 0, 'nothing charged as settled');
    assert.equal(await n(app, 'SELECT COUNT(*) AS n FROM execution_receipts WHERE run_id=? AND disposition=?', a.run_id, 'PASS'), 0);
    assert.equal(await n(app, "SELECT COUNT(*) AS n FROM tasks WHERE id=? AND state='review'", a.task!.task.id), 0);
    console.log('G1_CE_A ' + JSON.stringify({ driver: summary.reason, run_state: row.state, failure: row.failure, hold: hold.state }));
  } finally { await app.close(); }
});

async function interrupt(app: App, taskId: string, runId?: string) {
  const r = await app.mf.dispatchFetch(ROOT + '/execution-runs/interrupt', { method: 'POST', headers: { ...ALPHA, 'Content-Type': 'application/json' },
    body: JSON.stringify({ schema_version: '1', task_id: taskId, ...(runId ? { run_id: runId } : {}), reason: 'g1-e2e' }) });
  assert.equal(r.status, 200, 'interrupt');
}

test('counterexample (b) cancellation mid-run: driver submits nothing, cost accounted once', async () => {
  const p = provider('ok');
  const app = await open(p);
  try {
    let interrupted = false;
    let taskId = '', runId = '';
    const r = rig(app, async (method, path) => {
      // Cancel right before the provider response is consumed: the first execution POST is in flight at that point.
      if (method === 'POST' && path.endsWith('/execution-runs') && !interrupted) {
        interrupted = true;
        const id = (await all<{ id: string }>(app, "SELECT id FROM tasks"))[0]!.id;
        taskId = id;
        p.onChat = async () => { p.onChat = undefined; const rr = r.journal(); runId = rr.active_run_id!; await interrupt(app, taskId, runId); };
      }
    });
    const summary = await drive(r);
    assert.ok(interrupted);
    assert.equal(summary.disposition, 'HOLD', JSON.stringify(summary));
    assert.equal(summary.completed, 0);
    const a = r.journal().attempts[0]!;
    assert.equal(a.submission, undefined);
    assert.ok(!r.trace.some(t => /\/submit/.test(t)));
    const row = (await one<RunRow>(app, 'SELECT * FROM execution_runs WHERE run_id=?', runId))!;
    assert.notEqual(row.state, 'settled');
    assert.equal(row.artifact_id, null, 'no artifact committed after cancel');
    assert.equal(await n(app, "SELECT COUNT(*) AS n FROM tasks WHERE id=? AND state='review'", taskId), 0);
    assert.equal(await n(app, 'SELECT COUNT(*) AS n FROM budget_actuals'), 1, 'provider cost counted exactly once');
    assert.equal(await n(app, 'SELECT COUNT(*) AS n FROM budget_reservations WHERE attempt_id=? AND state IN (?,?,?)', a.attempt_id, 'open', 'pending_actual', 'unknown'), 0, 'no open hold left');
    assert.equal(await n(app, 'SELECT COUNT(*) AS n FROM execution_interrupts WHERE task_id=?', taskId), 1);
    const gen = (await one<{ generation: number }>(app, 'SELECT generation FROM execution_cancels WHERE task_id=?', taskId))!;
    assert.equal(gen.generation, 1);
    const cp = (await one<{ checkpoint_step: string }>(app, 'SELECT checkpoint_step FROM execution_checkpoints WHERE run_id=?', runId))!;
    console.log('G1_CE_B ' + JSON.stringify({ driver: summary.reason, run_state: row.state, failure: row.failure, checkpoint: cp.checkpoint_step, chat_posts: p.chat }));
  } finally { await app.close(); }
});

test('counterexample (b2) cancellation before execute: refused, zero provider calls, zero reservations', async () => {
  const p = provider('ok');
  const app = await open(p);
  try {
    let done = false;
    const r = rig(app, async (method, path) => {
      if (method === 'POST' && path.endsWith('/execution-runs') && !done) {
        done = true;
        const id = (await all<{ id: string }>(app, "SELECT id FROM tasks"))[0]!.id;
        await interrupt(app, id);
      }
    });
    const summary = await drive(r);
    assert.equal(summary.disposition, 'HOLD', JSON.stringify(summary));
    const a = r.journal().attempts[0]!;
    assert.equal(a.submission, undefined);
    assert.equal(p.chat, 0, 'no provider call after cancel');
    // The server reserves, sees the bumped generation before sending, and releases the hold uncharged.
    const holds = await all<{ state: string; pending_reason: string }>(app, 'SELECT state,pending_reason FROM budget_reservations');
    assert.deepEqual(holds.map(h => [h.state, h.pending_reason]), [['closed_no_charge', 'canceled_before_send']]);
    assert.equal(await n(app, 'SELECT COUNT(*) AS n FROM budget_actuals'), 0);
    assert.equal(await n(app, "SELECT COUNT(*) AS n FROM execution_runs WHERE state='settled'"), 0);
    const row = await one<RunRow>(app, 'SELECT * FROM execution_runs WHERE run_id=?', a.run_id);
    assert.equal(row?.state, 'canceled');
    console.log('G1_CE_B2 ' + JSON.stringify({ driver: summary.reason, exec_post: r.trace.filter(t => t.startsWith('POST ') && t.includes('/execution-runs')), run_state: row?.state ?? null, failure: row?.failure ?? null }));
  } finally { await app.close(); }
});

test('counterexample (c) duplicate settle: replaying the same execution POST settles once and does not recharge', async () => {
  const p = provider('ok');
  const app = await open(p);
  try {
    const r = rig(app);
    const summary = await drive(r);
    assert.equal(summary.disposition, 'AWAITING_REVIEW');
    const a = r.journal().attempts[0]!;
    const snap = async () => ({
      actuals: await all(app, 'SELECT id,reservation_id,generation_id,micro_usd FROM budget_actuals'),
      reservations: await all(app, 'SELECT reservation_id,state,micro_usd FROM budget_reservations'),
      runs: await all(app, 'SELECT run_id,state,receipt_id,artifact_id FROM execution_runs'),
      receipts: await n(app, 'SELECT COUNT(*) AS n FROM execution_receipts'),
      artifacts: await n(app, 'SELECT COUNT(*) AS n FROM messages WHERE actor_id=?', r.journal().principal_id),
    });
    const before = await snap();
    for (const path of ['/execution-runs', '/execution-runs/resume']) {
      const rep = await app.mf.dispatchFetch(ROOT + path, { method: 'POST', headers: { ...ALPHA, 'Content-Type': 'application/json' }, body: JSON.stringify(a.envelope) });
      const body = await rep.json() as { data?: { state: string; fetches: number } };
      assert.equal(rep.status, 200, path + JSON.stringify(body));
      assert.equal(body.data?.state, 'settled', path);
      assert.equal(body.data?.fetches, 0, path + ' made no provider calls');
    }
    assert.deepEqual(await snap(), before);
    assert.equal(before.actuals.length, 1);
    assert.equal(p.chat, 1);
    // The driver's own submit replays under the same key too.
    const sub = a.submission!;
    const again = await app.mf.dispatchFetch(`${ROOT}/tasks/${a.task!.task.id}/submit`, { method: 'POST',
      headers: { ...ALPHA, 'Content-Type': 'application/json', 'Idempotency-Key': sub.key }, body: JSON.stringify(sub.body) });
    assert.equal(again.status, 200);
    assert.equal(await n(app, 'SELECT COUNT(*) AS n FROM task_submissions WHERE task_id=?', a.task!.task.id), 1);
    console.log('G1_CE_C ' + JSON.stringify({ actuals: before.actuals.length, chat_posts: p.chat }));
  } finally { await app.close(); }
});

test('counterexample (d1) cap below the reservation: refused before any provider call', async () => {
  const p = provider('ok');
  const app = await open(p, { BUDGET_CAP_USD_MICROS: 100 });
  try {
    const r = rig(app);
    const summary = await drive(r);
    assert.equal(summary.disposition, 'HOLD', JSON.stringify(summary));
    const a = r.journal().attempts[0]!;
    assert.equal(a.submission, undefined);
    assert.equal(p.chat, 0);
    assert.equal(await n(app, 'SELECT COUNT(*) AS n FROM budget_reservations'), 0);
    assert.equal(await n(app, 'SELECT COUNT(*) AS n FROM budget_actuals'), 0);
    assert.equal(await n(app, "SELECT COUNT(*) AS n FROM execution_runs WHERE state='settled'"), 0);
    const row = await one<RunRow>(app, 'SELECT * FROM execution_runs WHERE run_id=?', a.run_id);
    console.log('G1_CE_D1 ' + JSON.stringify({ driver: summary.reason, run_state: row?.state ?? null, failure: row?.failure ?? null }));
  } finally { await app.close(); }
});

// U2.1: the cap is enforced at reservation time and dispatch-wire.ts settles an actual above the hold honestly as
// 'settled' + flag 'over_budget'. The supervisor must never turn that into PASS: run rejected spend_over_hold, driver HOLDs.
const spendSnap = async (app: App) => ({
  actuals: await all(app, 'SELECT id,reservation_id,generation_id,micro_usd,flag FROM budget_actuals'),
  reservations: await all(app, 'SELECT reservation_id,state,micro_usd,flag FROM budget_reservations'),
  runs: await all(app, 'SELECT run_id,state,failure,receipt_id,artifact_id FROM execution_runs'),
  receipts: await all(app, 'SELECT receipt_id,disposition FROM execution_receipts'),
});

test('counterexample (d2) provider reports cost beyond the hold and the cap: never a clean settled success', async () => {
  const p = provider('costly');
  const app = await open(p);
  try {
    const r = rig(app);
    const summary = await drive(r);
    const a = r.journal().attempts[0]!;
    const row = (await one<RunRow>(app, 'SELECT * FROM execution_runs WHERE run_id=?', a.run_id))!;
    const actuals = await all<{ micro_usd: number; flag: string | null }>(app, 'SELECT micro_usd,flag FROM budget_actuals');
    const res = (await one<{ state: string; micro_usd: number; flag: string | null }>(app, 'SELECT state,micro_usd,flag FROM budget_reservations WHERE attempt_id=?', a.attempt_id))!;
    console.log('G1_CE_D2 ' + JSON.stringify({ driver: summary, run_state: row.state, failure: row.failure, reservation: res, actuals }));
    assert.equal(summary.disposition, 'HOLD', JSON.stringify(summary));
    assert.equal(a.submission, undefined);
    assert.ok(!r.trace.some(t => /\/submit/.test(t)));
    assert.equal(row.state, 'rejected');
    assert.equal(row.failure, 'spend_over_hold');
    assert.equal(await n(app, 'SELECT COUNT(*) AS n FROM execution_receipts WHERE run_id=? AND disposition=?', a.run_id, 'PASS'), 0);
    // Recording stays honest: the real actual is kept, flagged. Recorded spend may exceed the cap; the guarantee is no green and no further admission.
    assert.deepEqual(actuals, [{ micro_usd: 5_000_000, flag: 'over_budget' }]);
    assert.deepEqual(res, { state: 'settled', micro_usd: 845, flag: 'over_budget' });
    assert.equal(p.chat, 1);
    const before = await spendSnap(app);
    for (const path of ['/execution-runs', '/execution-runs/resume']) {
      const rep = await app.mf.dispatchFetch(ROOT + path, { method: 'POST', headers: { ...ALPHA, 'Content-Type': 'application/json' }, body: JSON.stringify(a.envelope) });
      const body = await rep.json() as { data?: { state: string; fetches: number } };
      assert.equal(rep.status, 200, path + JSON.stringify(body));
      assert.equal(body.data?.state, 'rejected', path);
      assert.equal(body.data?.fetches, 0, path + ' made no provider calls');
    }
    assert.deepEqual(await spendSnap(app), before);
    assert.equal(p.chat, 1);
  } finally { await app.close(); }
});

test('R2 late cost: cost unknown first, reconcile returns 5 USD, disposition is FAIL never PASS', async () => {
  const p = provider('late');
  const app = await open(p);
  try {
    const r = rig(app);
    const summary = await drive(r);
    assert.equal(summary.disposition, 'HOLD', JSON.stringify(summary));
    const a = r.journal().attempts[0]!;
    assert.equal((await one<RunRow>(app, 'SELECT * FROM execution_runs WHERE run_id=?', a.run_id))!.state, 'unknown');
    p.released = true;
    const rep = await app.mf.dispatchFetch(ROOT + '/execution-runs/reconcile', { method: 'POST', headers: { ...ALPHA, 'Content-Type': 'application/json' },
      body: JSON.stringify({ schema_version: '1', run_id: a.run_id }) });
    const body = await rep.json() as { data?: { disposition: string; state: string; failure: string | null } };
    assert.equal(rep.status, 200, JSON.stringify(body));
      assert.equal(body.data?.disposition, 'FAIL', JSON.stringify(body));
    const row = (await one<RunRow>(app, 'SELECT * FROM execution_runs WHERE run_id=?', a.run_id))!;
    assert.equal(row.state, 'rejected');
    assert.equal(row.failure, 'spend_over_hold');
    assert.equal(await n(app, 'SELECT COUNT(*) AS n FROM execution_receipts WHERE run_id=? AND disposition=?', a.run_id, 'PASS'), 0);
    assert.deepEqual(await all(app, 'SELECT micro_usd,flag FROM budget_actuals'), [{ micro_usd: 5_000_000, flag: 'over_budget' }]);
  } finally { await app.close(); }
});

test('R3 latch: after a cap overrun a second task is held with no provider call and no new reservation', async () => {
  const p = provider('costly');
  const app = await open(p);
  try {
    const first = rig(app);
    assert.equal((await drive(first)).disposition, 'HOLD');
    assert.equal(p.chat, 1);
    const made = await app.mf.dispatchFetch(ROOT + '/tasks', { method: 'POST',
      headers: { ...ALPHA, 'Content-Type': 'application/json', 'Idempotency-Key': 'g1-e2e-create-0002' },
      body: JSON.stringify({ schema_version: '1', goal: 'second job', done_conditions: ['Produce more text'] }) });
    assert.ok(made.status === 200 || made.status === 201, 'second task create ' + made.status);
    const second = rig(app);
    const summary = await drive(second);
    assert.equal(summary.disposition, 'HOLD', JSON.stringify(summary));
    assert.equal(p.chat, 1, 'no second provider call');
    assert.equal(await n(app, 'SELECT COUNT(*) AS n FROM budget_reservations'), 1);
    const rows = await all<{ failure: string | null }>(app, 'SELECT failure FROM execution_runs');
    console.log('G1_R3 ' + JSON.stringify({ driver: summary.reason, runs: rows }));
    assert.ok(rows.some(x => x.failure === 'cap_overflow') || /cap_overflow/.test(JSON.stringify(summary)), JSON.stringify({ summary, rows }));
  } finally { await app.close(); }
});

// Default under the current design; an owner decision may relax it. Recorded actual 1000 > hold 845, far below the cap.
test('R4 within-cap over-hold (default policy, owner may change): actual above the hold is FAIL spend_over_hold, not PASS', async () => {
  const p = provider('over_hold');
  const app = await open(p);
  try {
    const r = rig(app);
    const summary = await drive(r);
    assert.equal(summary.disposition, 'HOLD', JSON.stringify(summary));
    const a = r.journal().attempts[0]!;
    assert.equal(a.submission, undefined);
    const row = (await one<RunRow>(app, 'SELECT * FROM execution_runs WHERE run_id=?', a.run_id))!;
    assert.equal(row.state, 'rejected');
    assert.equal(row.failure, 'spend_over_hold');
    assert.equal(await n(app, 'SELECT COUNT(*) AS n FROM execution_receipts WHERE run_id=? AND disposition=?', a.run_id, 'PASS'), 0);
    assert.deepEqual(await all(app, 'SELECT micro_usd,flag FROM budget_actuals'), [{ micro_usd: 1000, flag: 'over_budget' }]);
  } finally { await app.close(); }
});

// F1/F2: crash-window resumes of an over-hold run. The run is first driven to the honest over_budget settle (rejected),
// then forged back to a mid-run checkpoint (as if the process died after the settle) and resumed through the worker.
async function forgeCheckpoint(app: App, runId: string, step: 'tool' | 'artifact') {
  await app.db.prepare('DELETE FROM execution_receipts WHERE run_id=?').bind(runId).all();
  if (step === 'artifact') {
    await app.db.prepare(`INSERT INTO messages(id,room_id,actor_id,text,format,created_at) SELECT 'art_forged','room_main',principal_id,'hello from model','text','2026-12-13T00:00:00.000Z' FROM execution_runs WHERE run_id=?`).bind(runId).all();
    await app.db.prepare("UPDATE execution_runs SET artifact_id='art_forged' WHERE run_id=?").bind(runId).all();
  }
  await app.db.prepare('UPDATE execution_runs SET state=?,failure=NULL,receipt_id=NULL WHERE run_id=?').bind(step, runId).all();
  await app.db.prepare('UPDATE execution_checkpoints SET checkpoint_step=? WHERE run_id=?').bind(step, runId).all();
}
for (const step of ['tool', 'artifact'] as const) {
  test(`F1 resume from ${step} checkpoint of an over-hold run is FAIL spend_over_hold, never PASS` + (step === 'tool' ? ', and publishes no artifact (F2)' : ''), async () => {
    const p = provider('costly');
    const app = await open(p);
    try {
      const r = rig(app);
      assert.equal((await drive(r)).disposition, 'HOLD');
      const a = r.journal().attempts[0]!;
      const msgs = () => n(app, "SELECT COUNT(*) AS n FROM messages WHERE actor_id=?", r.journal().principal_id);
      const before = await msgs();
      await forgeCheckpoint(app, a.run_id, step);
      const forgedMsgs = await msgs();
      const rep = await app.mf.dispatchFetch(ROOT + '/execution-runs/resume', { method: 'POST', headers: { ...ALPHA, 'Content-Type': 'application/json' }, body: JSON.stringify(a.envelope) });
      const body = await rep.json() as { data?: { state: string; failure: string | null; disposition: string } };
      assert.equal(rep.status, 200, JSON.stringify(body));
      assert.equal(body.data?.disposition, 'FAIL', JSON.stringify(body));
      assert.equal(body.data?.failure, 'spend_over_hold', JSON.stringify(body));
      const row = (await one<RunRow>(app, 'SELECT * FROM execution_runs WHERE run_id=?', a.run_id))!;
      assert.equal(row.state, 'rejected'); assert.equal(row.failure, 'spend_over_hold');
      assert.equal(await n(app, 'SELECT COUNT(*) AS n FROM execution_receipts WHERE run_id=? AND disposition=?', a.run_id, 'PASS'), 0);
      assert.equal(await msgs(), forgedMsgs, 'resume published no new artifact message (before=' + before + ')');
      assert.equal(p.chat, 1);
    } finally { await app.close(); }
  });
}

for (const [label, cost, expectPass] of [['actual == hold (845)', 0.000845, true], ['actual == hold + 1 (846)', 0.000846, false]] as const) {
  test(`boundary: ${label} ${expectPass ? 'passes with flag null' : 'fails spend_over_hold'}`, async () => {
    const p = provider('ok'); p.cost = cost;
    const app = await open(p);
    try {
      const r = rig(app);
      const summary = await drive(r);
      const a = r.journal().attempts[0]!;
      const row = (await one<RunRow>(app, 'SELECT * FROM execution_runs WHERE run_id=?', a.run_id))!;
      const act = await all<{ micro_usd: number; flag: string | null }>(app, 'SELECT micro_usd,flag FROM budget_actuals');
      if (expectPass) {
        assert.equal(summary.disposition, 'AWAITING_REVIEW', JSON.stringify(summary));
        assert.deepEqual(act, [{ micro_usd: 845, flag: null }]);
        assert.equal(row.state, 'settled');
      } else {
        assert.equal(summary.disposition, 'HOLD', JSON.stringify(summary));
        assert.deepEqual(act, [{ micro_usd: 846, flag: 'over_budget' }]);
        assert.equal(row.state, 'rejected'); assert.equal(row.failure, 'spend_over_hold');
      }
    } finally { await app.close(); }
  });
}
