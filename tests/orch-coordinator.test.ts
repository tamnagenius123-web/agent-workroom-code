import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonical, digest, toolDigest, type RunPin, type ToolManifest } from '../scripts/orch/session-ledger.ts';
import { createMemorySessionStore, openFileSessionStore, type SessionStore } from '../scripts/orch/session-store.ts';
import { FAILURE_ACTION, FAILURE_CLASSES, actionFor, classifyFailure } from '../scripts/orch/failure-class.ts';
import { Coordinator, CoordinatorHold, subtaskIntentKey, subtaskSliceInputs, type Plan, type SlotExecutor, type SlotExecutorResult } from '../scripts/orch/coordinator.ts';

const KEY = /^[A-Za-z0-9_.-]{8,128}$/;
const ACTIONS = { knowledge_gap: 'switch_model', missing_tool: 'request_tool', wrong_representation: 'retry',
  insufficient_compute: 'hold_ask', bad_procedure: 'retry', invalid_evidence: 'hold_ask', ambiguous_goal: 'hold_ask' } as const;

function manifest(): ToolManifest {
  return { name: 'slice', version: '1', schema_sha256: digest('schema'), capability: 'compute', effect: 'pure',
    reservation_units: 1, max_input_bytes: 65536 };
}
function pinFor(catalog: ToolManifest[], model = 'model-a'): RunPin {
  return { bundle_sha256: digest('bundle'), interpreter_sha256: digest('interpreter'), tool_catalog_sha256: digest(canonical(catalog)),
    model, memory_snapshot_sha256: digest('memory'), evaluator_sha256: digest('evaluator') };
}
function clock() {
  const minted: string[] = [];
  let n = 0;
  return { minted, now: () => 1_000, uuid: () => { const id = `switch-${String(++n).padStart(4, '0')}`; minted.push(id); return id; } };
}
async function openTask(store: SessionStore, options: { fuel?: number; cap?: number; model?: string } = {}) {
  const catalog = [manifest()];
  const pin = pinFor(catalog, options.model ?? 'model-a');
  await store.create({ task_id: 'task-1', project: 'workroom', contract: { goal: 'coordinate' }, run_id: 'run-1', pin, catalog,
    fuel: options.fuel ?? 20, cap_units: options.cap ?? 100, deadline_ms: 100_000, tool_grants: catalog.map(toolDigest) });
  return { catalog, pin };
}
function sub(id: string, deps: string[] = [], cost = 1): Plan['subtasks'][number] {
  return { id, deps, cost_units: cost, input: { n: id } };
}
function subtaskOf(prompt: string): string {
  const line = prompt.split('\n').at(-1);
  const body: unknown = JSON.parse(line ?? '');
  if (!body || typeof body !== 'object' || Array.isArray(body) || typeof (body as { subtask_id?: unknown }).subtask_id !== 'string') {
    throw new Error('prompt');
  }
  return (body as { subtask_id: string }).subtask_id;
}
function allow() { return { permitDispatch: async () => true }; }
function accept() { return { check: async () => true }; }
function slot(id: string, execute: SlotExecutor) { return { id, execute }; }
function reviewed(output: Record<string, unknown>, signals?: SlotExecutorResult['signals']): SlotExecutorResult {
  return { disposition: 'AWAITING_REVIEW', output, ...(signals ? { signals } : {}) };
}

test('failure classes map onto the next control action', () => {
  assert.deepEqual(FAILURE_CLASSES, ['knowledge_gap', 'missing_tool', 'wrong_representation', 'insufficient_compute',
    'bad_procedure', 'invalid_evidence', 'ambiguous_goal']);
  for (const kind of FAILURE_CLASSES) {
    assert.equal(actionFor(kind), ACTIONS[kind]);
    assert.equal(FAILURE_ACTION[kind], ACTIONS[kind]);
    assert.equal(classifyFailure({ [kind]: true }), kind);
  }
  assert.equal(classifyFailure(undefined), null);
  assert.equal(classifyFailure({}), null);
});

test('a dependency cycle is rejected before the store is touched', async () => {
  const store = new Proxy({}, { get: () => () => { throw new Error('store'); } }) as SessionStore;
  const coordinator = new Coordinator({ store, slots: [slot('s1', async () => { throw new Error('executor'); })],
    authority: allow(), checker: accept(), admitted_models: ['model-a'] });
  const cycle: Plan = { task_id: 'task-1', subtasks: [sub('sub-a', ['sub-b']), sub('sub-b', ['sub-a']), sub('sub-c')] };
  await assert.rejects(coordinator.run(cycle), (error: unknown) => error instanceof CoordinatorHold && error.code === 'dependency_cycle');
  await assert.rejects(coordinator.run({ task_id: 'task-1', subtasks: [sub('sub-a', ['sub-a'])] }),
    (error: unknown) => error instanceof CoordinatorHold && error.code === 'dependency_cycle');
});

test('a subtask starts only after each dependency is checker-valid', async () => {
  const store = createMemorySessionStore(clock());
  await openTask(store);
  const calls: string[] = [];
  let checked = false;
  const execute: SlotExecutor = async (execution) => {
    const id = subtaskOf(execution.envelope.prompt);
    if (id === 'sub-b') assert.equal(checked, true);
    calls.push(id);
    assert.equal(execution.envelope.schema_version, '1');
    assert.equal(execution.envelope.project, 'workroom');
    assert.equal(execution.envelope.model, 'model-a');
    assert.match(execution.envelope.attempt_id, KEY);
    return reviewed({ ok: true });
  };
  const coordinator = new Coordinator({ store, slots: [slot('s1', execute)], authority: allow(),
    checker: { check: async ({ subtask_id }) => { if (subtask_id === 'sub-a') checked = true; return true; } },
    admitted_models: ['model-a'] });
  const result = await coordinator.run({ task_id: 'task-1', subtasks: [sub('sub-b', ['sub-a']), sub('sub-a')] });
  assert.deepEqual(calls, ['sub-a', 'sub-b']);
  assert.deepEqual(result.done, ['sub-a', 'sub-b']);
  await store.close();
});

test('a failed dependency is not success and blocks the successor', async () => {
  const store = createMemorySessionStore(clock());
  await openTask(store);
  const calls: string[] = [];
  const execute: SlotExecutor = async (execution) => { calls.push(subtaskOf(execution.envelope.prompt)); return reviewed({ ok: true }); };
  const coordinator = new Coordinator({ store, slots: [slot('s1', execute)], authority: allow(),
    checker: { check: async ({ subtask_id }) => subtask_id !== 'sub-a' }, admitted_models: ['model-a'] });
  const result = await coordinator.run({ task_id: 'task-1', subtasks: [sub('sub-a'), sub('sub-b', ['sub-a'])] });
  assert.deepEqual(calls, ['sub-a']);
  assert.deepEqual(result.done, []);
  assert.equal(result.held.find((item) => item.subtask_id === 'sub-a')?.failure_class, 'invalid_evidence');
  assert.equal(result.held.find((item) => item.subtask_id === 'sub-b')?.reason, 'dependency_blocked');
  await store.close();
});

test('slot admission is one decision at a time and a denied dispatch releases the slot', { timeout: 2_000 }, async () => {
  const store = createMemorySessionStore(clock());
  await openTask(store);
  let inside = 0;
  let maxInside = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const events: string[] = [];
  const calls: string[] = [];
  const execute: SlotExecutor = async (execution) => {
    const id = subtaskOf(execution.envelope.prompt);
    calls.push(id);
    events.push(`executor-enter:${id}`);
    return reviewed({ ok: true });
  };
  const coordinator = new Coordinator({ store, slots: [slot('s1', execute), slot('s2', execute)], concurrency: 2, authority: {
    permitDispatch: async (subtaskId) => {
      inside += 1;
      maxInside = Math.max(maxInside, inside);
      await gate;
      inside -= 1;
      return subtaskId !== 'sub-a';
    },
  }, checker: accept(), admitted_models: ['model-a'], onObservation: (event) => { events.push(`${event.kind}:${event.subtask_id}`); } });
  const plan: Plan = { task_id: 'task-1', subtasks: [sub('sub-a'), sub('sub-b')] };
  const first = coordinator.run(plan);
  const second = coordinator.run(plan);
  while (maxInside < 1) await new Promise((resolve) => setImmediate(resolve));
  for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(maxInside, 1);
  release();
  const [left, right] = await Promise.all([first, second]);
  assert.equal(maxInside, 1);
  assert.deepEqual(calls, ['sub-b']);
  assert.deepEqual(left.done, ['sub-b']);
  assert.deepEqual(right.done, ['sub-b']);
  assert.equal(left.held.find((item) => item.subtask_id === 'sub-a')?.reason, 'authority_denied');
  const released = events.indexOf('slot-release:sub-a');
  const started = events.indexOf('executor-enter:sub-b');
  assert.ok(released >= 0 && started > released);
  await store.close();
});

test('the concurrency cap bounds in-flight executors', { timeout: 2_000 }, async () => {
  const store = createMemorySessionStore(clock());
  await openTask(store);
  let live = 0;
  let maxLive = 0;
  let entered = 0;
  let opened = false;
  const gates = new Map<string, () => void>();
  const execute: SlotExecutor = async (execution) => {
    const id = subtaskOf(execution.envelope.prompt);
    live += 1;
    maxLive = Math.max(maxLive, live);
    entered += 1;
    await new Promise<void>((resolve) => { gates.set(id, resolve); });
    live -= 1;
    return reviewed({ ok: true });
  };
  const slots = ['s1', 's2', 's3', 's4'].map((id) => slot(id, execute));
  const coordinator = new Coordinator({ store, slots, concurrency: 2, authority: allow(), checker: accept(), admitted_models: ['model-a'] });
  const pending = coordinator.run({ task_id: 'task-1', subtasks: [sub('sub-a'), sub('sub-b'), sub('sub-c'), sub('sub-d')] });
  while (entered < 2) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(maxLive, 2);
  assert.equal(live, 2);
  opened = true;
  for (const open of gates.values()) open();
  const waitMore = async () => { while (gates.size < 4) { for (const open of [...gates.values()]) open(); await new Promise((resolve) => setImmediate(resolve)); } };
  await waitMore();
  for (const open of gates.values()) open();
  const result = await pending;
  assert.equal(opened, true);
  assert.equal(maxLive, 2);
  assert.deepEqual(result.done, ['sub-a', 'sub-b', 'sub-c', 'sub-d']);
  await store.close();
});

test('budget slices cannot reserve more than the task still has', async () => {
  const store = createMemorySessionStore(clock());
  await openTask(store, { fuel: 20, cap: 10 });
  const calls: string[] = [];
  const execute: SlotExecutor = async (execution) => { calls.push(subtaskOf(execution.envelope.prompt)); return reviewed({ ok: true }); };
  const coordinator = new Coordinator({ store, slots: [slot('s1', execute)], authority: allow(), checker: accept(), admitted_models: ['model-a'] });
  const before = await store.snapshot('task-1');
  const result = await coordinator.run({ task_id: 'task-1', subtasks: [sub('sub-a', [], 6), sub('sub-b', [], 6), sub('sub-c', [], 4)] });
  const after = await store.snapshot('task-1');
  assert.deepEqual(calls, ['sub-a', 'sub-c']);
  assert.equal(after.task.spent_units, 10);
  assert.equal(after.task.cap_units, 10);
  assert.equal(after.task.deadline_ms, before.task.deadline_ms);
  assert.ok(after.task.fuel < before.task.fuel);
  assert.equal(result.held.find((item) => item.subtask_id === 'sub-b')?.reason, 'task_budget');
  assert.deepEqual(result.done, ['sub-a', 'sub-c']);
  await store.close();
});

test('the same intent keeps its key and an unknown effect is not retried', async () => {
  const ticks = clock();
  const store = createMemorySessionStore(ticks);
  await openTask(store);
  const calls: string[] = [];
  const execute: SlotExecutor = async (execution) => {
    calls.push(execution.envelope.attempt_id);
    return execution.envelope.model === 'model-a' && calls.length === 1
      ? reviewed({ ok: false }, { bad_procedure: true }) : reviewed({ ok: true });
  };
  const checker = { check: async () => calls.length > 1 };
  const plan: Plan = { task_id: 'task-1', subtasks: [sub('sub-a')] };
  const first = await new Coordinator({ store, slots: [slot('s1', execute)], authority: allow(), checker, admitted_models: ['model-a'] }).run(plan);
  const key = first.dispatched[0]?.idempotency_key ?? '';
  assert.match(key, KEY);
  assert.equal(first.failures[0]?.failure_class, 'bad_procedure');
  assert.equal(first.failures[0]?.next_action, 'retry');
  const second = await new Coordinator({ store, slots: [slot('s1', execute)], authority: allow(), checker, admitted_models: ['model-a'] }).run(plan);
  assert.deepEqual(calls, [key]);
  assert.equal(second.dispatched[0]?.idempotency_key, key);
  assert.equal(ticks.minted.length, 0);
  await store.close();
});

test('a knowledge gap switches to the next admitted model under the same task budget', async () => {
  const ticks = clock();
  const store = createMemorySessionStore(ticks);
  const opened = await openTask(store, { fuel: 20, cap: 30 });
  const calls: string[] = [];
  const execute: SlotExecutor = async (execution) => {
    calls.push(`${execution.envelope.model}:${execution.envelope.attempt_id}`);
    return execution.envelope.model === 'model-a' ? reviewed({ pass: false }, { knowledge_gap: true }) : reviewed({ pass: true });
  };
  const plan: Plan = { task_id: 'task-1', subtasks: [sub('sub-a', [], 3)] };
  const options = { store, slots: [slot('s1', execute)], authority: allow(),
    checker: { check: async ({ output }: { output: unknown }) => Boolean(output && typeof output === 'object' && (output as { pass?: boolean }).pass) },
    admitted_models: ['model-a', 'model-b'] };
  const before = await store.snapshot('task-1');
  const first = await new Coordinator(options).run(plan);
  assert.equal(first.done[0], 'sub-a');
  assert.equal(first.failures[0]?.failure_class, 'knowledge_gap');
  assert.equal(first.failures[0]?.next_action, 'switch_model');
  assert.equal(calls.length, 2);
  assert.notEqual(calls[0]?.split(':')[1], calls[1]?.split(':')[1]);
  assert.match(calls[0]?.split(':')[1] ?? '', KEY);
  assert.match(calls[1]?.split(':')[1] ?? '', KEY);
  assert.equal(ticks.minted.length, 2);
  const after = await store.snapshot('task-1');
  assert.equal(after.task.deadline_ms, before.task.deadline_ms);
  assert.ok(after.task.fuel < before.task.fuel);
  assert.equal(after.runs.find((run) => run.id === 'run-1')?.pin.model, 'model-a');
  assert.equal(after.task.active_run_id === 'run-1', false);
  await assert.rejects(store.reserve({ run_id: 'run-1', epoch: after.task.epoch, effect_id: 'effect-01', tool: opened.catalog[0]!, inputs: {} }),
    /dispatch_disabled/);
  const again = await new Coordinator(options).run(plan);
  assert.equal(calls.length, 2);
  assert.equal(ticks.minted.length, 2);
  assert.equal(again.done[0], 'sub-a');
  await store.close();
});

test('a knowledge gap with no other admitted model does not dispatch a second time', async () => {
  const store = createMemorySessionStore(clock());
  await openTask(store);
  let calls = 0;
  const execute: SlotExecutor = async () => { calls += 1; return reviewed({ pass: false }, { knowledge_gap: true }); };
  const coordinator = new Coordinator({ store, slots: [slot('s1', execute)], authority: allow(), checker: { check: async () => false },
    admitted_models: ['model-a'] });
  const result = await coordinator.run({ task_id: 'task-1', subtasks: [sub('sub-a')] });
  assert.equal(calls, 1);
  assert.deepEqual(result.done, []);
  assert.equal(result.failures[0]?.next_action, 'switch_model');
  assert.equal(result.held.find((item) => item.subtask_id === 'sub-a')?.reason, 'switch_model_unavailable');
  await store.close();
});

test('timeout without a receipt stays UNKNOWN and is not dispatched again', async () => {
  const store = createMemorySessionStore(clock());
  await openTask(store);
  let calls = 0;
  const execute: SlotExecutor = async () => { calls += 1; return { disposition: 'HOLD', outcome: 'timeout' }; };
  const plan: Plan = { task_id: 'task-1', subtasks: [sub('sub-a')] };
  const first = await new Coordinator({ store, slots: [slot('s1', execute)], authority: allow(), checker: accept(), admitted_models: ['model-a'] }).run(plan);
  assert.equal((await store.snapshot('task-1')).effects[0]?.state, 'unknown');
  assert.equal(first.held.find((item) => item.subtask_id === 'sub-a')?.reason, 'unknown_not_retried');
  await new Coordinator({ store, slots: [slot('s1', execute)], authority: allow(), checker: accept(), admitted_models: ['model-a'] }).run(plan);
  assert.equal(calls, 1);
  await store.close();
});

test('self-reported success is not done until the independent checker accepts it', async () => {
  const store = createMemorySessionStore(clock());
  await openTask(store);
  const execute: SlotExecutor = async () => reviewed({ ok: true });
  const coordinator = new Coordinator({ store, slots: [slot('s1', execute)], authority: allow(), checker: { check: async () => false },
    admitted_models: ['model-a'] });
  const result = await coordinator.run({ task_id: 'task-1', subtasks: [sub('sub-a')] });
  assert.deepEqual(result.done, []);
  assert.equal(result.failures[0]?.failure_class, 'invalid_evidence');
  assert.equal(result.failures[0]?.next_action, 'hold_ask');
  await store.close();
});

test('each failure class is recorded with its next action', async () => {
  const store = createMemorySessionStore(clock());
  await openTask(store);
  const plan: Plan = { task_id: 'task-1', subtasks: FAILURE_CLASSES.map((kind) => sub(kind.replaceAll('_', '-'))) };
  const execute: SlotExecutor = async (execution) => {
    const id = subtaskOf(execution.envelope.prompt);
    const kind = FAILURE_CLASSES.find((item) => item.replaceAll('_', '-') === id);
    if (!kind) throw new Error('class');
    return reviewed({ ok: false }, { [kind]: true });
  };
  const result = await new Coordinator({ store, slots: [slot('s1', execute)], authority: allow(), checker: { check: async () => false },
    admitted_models: ['model-a'] }).run(plan);
  assert.equal(result.failures.length, FAILURE_CLASSES.length);
  for (const kind of FAILURE_CLASSES) {
    const found = result.failures.find((item) => item.failure_class === kind);
    assert.equal(found?.next_action, ACTIONS[kind]);
    assert.match(found?.idempotency_key ?? '', KEY);
  }
  assert.deepEqual(result.done, []);
  await store.close();
});

test('a restarted coordinator does not dispatch an effect that is already sending', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orch-coord-'));
  const path = join(dir, 'ledger.json');
  const ticks = clock();
  const first = await openFileSessionStore(path, ticks);
  const opened = await openTask(first);
  const plan: Plan = { task_id: 'task-1', subtasks: [sub('sub-a', [], 2)] };
  const key = subtaskIntentKey({ task_id: 'task-1', subtask_id: 'sub-a', model: opened.pin.model, cost_units: 2, input: { n: 'sub-a' }, pin: opened.pin });
  const claim = await first.claimSlice({ run_id: 'run-1', epoch: 1, effect_id: key, units: 2, inputs: subtaskSliceInputs(plan.subtasks[0]!, opened.pin) });
  assert.equal(claim.owned, true);
  await first.close();
  let calls = 0;
  const second = await openFileSessionStore(path, ticks);
  const result = await new Coordinator({ store: second, slots: [slot('s1', async () => { calls += 1; return reviewed({ ok: true }); })],
    authority: allow(), checker: accept(), admitted_models: ['model-a'] }).run(plan);
  assert.equal(calls, 0);
  assert.deepEqual(result.done, []);
  assert.equal((await second.snapshot('task-1')).effects[0]?.state, 'sending');
  await second.close();
  await rm(dir, { recursive: true, force: true });
});

test('a different plan does not replace the saved plan or dispatch again', async () => {
  const store = createMemorySessionStore(clock());
  await openTask(store);
  let calls = 0;
  const execute: SlotExecutor = async () => { calls += 1; return reviewed({ ok: true }); };
  const coordinator = new Coordinator({ store, slots: [slot('s1', execute)], authority: allow(), checker: accept(), admitted_models: ['model-a'] });
  await coordinator.run({ task_id: 'task-1', subtasks: [sub('sub-a')] });
  await assert.rejects(coordinator.run({ task_id: 'task-1', subtasks: [sub('sub-a', [], 4)] }),
    (error: unknown) => error instanceof Error && error.message === 'document_conflict');
  assert.equal(calls, 1);
  await store.close();
});

test('an executor failure without a receipt is recorded as unknown and releases the slot', async () => {
  const store = createMemorySessionStore(clock());
  await openTask(store);
  const events: string[] = [];
  const execute: SlotExecutor = async (execution) => {
    if (subtaskOf(execution.envelope.prompt) === 'sub-a') throw new Error('timeout');
    return reviewed({ ok: true });
  };
  const coordinator = new Coordinator({ store, slots: [slot('s1', execute)], concurrency: 1, authority: allow(), checker: accept(), admitted_models: ['model-a'],
    onObservation: (event) => { events.push(`${event.kind}:${event.subtask_id}`); } });
  const result = await coordinator.run({ task_id: 'task-1', subtasks: [sub('sub-a'), sub('sub-b')] });
  assert.equal((await store.snapshot('task-1')).effects.find((effect) => effect.input_json.includes('"sub-a"'))?.state, 'unknown');
  assert.deepEqual(result.done, ['sub-b']);
  const released = events.indexOf('slot-release:sub-a');
  const started = events.indexOf('executor-enter:sub-b');
  assert.ok(released >= 0 && started > released);
  await store.close();
});
