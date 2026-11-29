import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonical, digest, pinDigest, toolDigest, type RunPin, type ToolManifest } from '../scripts/orch/session-ledger.ts';
import { createMemorySessionStore, openFileSessionStore, type SessionStore } from '../scripts/orch/session-store.ts';

const KEY = /^[A-Za-z0-9_.-]{8,128}$/;

function tool(units = 3): ToolManifest {
  return { name: 'increment', version: '1', schema_sha256: digest('schema'), capability: 'compute', effect: 'pure',
    reservation_units: units, max_input_bytes: 65536 };
}

function makePin(catalog: ToolManifest[], over: Partial<RunPin> = {}): RunPin {
  return { bundle_sha256: digest('bundle'), interpreter_sha256: digest('interpreter'),
    tool_catalog_sha256: digest(canonical(catalog)), model: 'approved-model',
    memory_snapshot_sha256: digest('memory'), evaluator_sha256: digest('evaluator'), ...over };
}

function harness(store: SessionStore, catalog = [tool()], pin = makePin(catalog)) {
  const created = store.create({ task_id: 'task-1', project: 'workroom', contract: { goal: 'increment' },
    run_id: 'run-1', pin, catalog, fuel: 5, cap_units: 9, deadline_ms: 10_000, tool_grants: catalog.map(toolDigest) });
  return { pin, catalog, ready: created };
}

test('fuel, cost and deadline stay on the task across continuation', async () => {
  const clock = { t: 1_000 };
  const store = createMemorySessionStore({ now: () => clock.t, uuid: () => { throw new Error('uuid'); } });
  const spec = tool();
  const { ready } = harness(store, [spec]);
  await ready;
  await store.execute({ run_id: 'run-1', epoch: 1, effect_id: 'effect-01', tool: spec, inputs: { x: 2 },
    tool_fn: (input) => ({ y: Number(input.x) + 1 }), checker: (input, result) => result.y === Number(input.x) + 1 });
  await store.quiesce('run-1', 1);
  const cp = await store.checkpoint('run-1', 1, { remaining: ['next'] });
  const next = makePin([spec], { bundle_sha256: digest('bundle-2'), memory_snapshot_sha256: digest('memory-2') });
  await store.continueRun({ predecessor: 'run-1', epoch: 1, checkpoint_digest: cp, pin: next, catalog: [spec],
    successor: 'run-2', key: 'continue-1' });
  await store.execute({ run_id: 'run-2', epoch: 2, effect_id: 'effect-02', tool: spec, inputs: { x: 4 },
    tool_fn: (input) => ({ y: Number(input.x) + 1 }), checker: () => true });
  const snap = await store.snapshot('task-1');
  assert.deepEqual({ fuel: snap.task.fuel, spent_units: snap.task.spent_units, cap_units: snap.task.cap_units,
    deadline_ms: snap.task.deadline_ms }, { fuel: 2, spent_units: 6, cap_units: 9, deadline_ms: 10_000 });
  assert.equal(snap.runs[0]?.pin_sha256, pinDigest(makePin([spec])));
  assert.equal(snap.runs[1]?.pin.bundle_sha256, digest('bundle-2'));
  assert.equal(snap.runs.filter(run => run.pin.model === 'approved-model').length, 2);
  await store.close();
});

test('effect intent is durable before the tool runs; timeout becomes UNKNOWN and blocks continuation', async () => {
  const store = createMemorySessionStore({ now: () => 1_000, uuid: () => { throw new Error('uuid'); } });
  const spec = tool();
  await harness(store, [spec]).ready;
  let seen = '';
  await assert.rejects(store.execute({ run_id: 'run-1', epoch: 1, effect_id: 'effect-01', tool: spec, inputs: { x: 2 },
    tool_fn: async () => {
      const snap = await store.snapshot('task-1');
      seen = snap.effects[0]?.state ?? '';
      assert.equal(snap.task.spent_units, 3);
      assert.equal(snap.task.fuel, 4);
      throw new Error('timeout');
    }, checker: () => true }), /timeout/);
  assert.equal(seen, 'sending');
  const blocked = await store.snapshot('task-1');
  assert.equal(blocked.effects[0]?.state, 'unknown');
  assert.equal(blocked.task.spent_units, 3);
  await assert.rejects(store.reserve({ run_id: 'run-1', epoch: 1, effect_id: 'effect-02', tool: spec, inputs: { x: 1 } }),
    /unresolved_effect/);
  await store.quiesce('run-1', 1);
  await assert.rejects(store.checkpoint('run-1', 1, {}), /unresolved_effect/);
  await assert.rejects(store.continueRun({ predecessor: 'run-1', epoch: 1, checkpoint_digest: digest('none'),
    pin: makePin([spec]), catalog: [spec], key: 'continue-1' }), /unresolved_effect/);
  await store.close();
});

test('quiesce, checkpoint and continue reject a stale epoch, a stale event sequence and a cancelled task', async () => {
  const store = createMemorySessionStore({ now: () => 1_000, uuid: () => { throw new Error('uuid'); } });
  const spec = tool();
  const pin = makePin([spec]);
  await harness(store, [spec], pin).ready;
  await store.quiesce('run-1', 1);
  await assert.rejects(store.reserve({ run_id: 'run-1', epoch: 1, effect_id: 'effect-01', tool: spec, inputs: {} }),
    /dispatch_disabled/);
  const cp = await store.checkpoint('run-1', 1, { step: 1 });
  await assert.rejects(store.continueRun({ predecessor: 'run-1', epoch: 99, checkpoint_digest: cp, pin, catalog: [spec],
    key: 'continue-stale' }), /stale_epoch/);
  await store.invalidate('task-1', { feed: 'authority' });
  await assert.rejects(store.continueRun({ predecessor: 'run-1', epoch: 1, checkpoint_digest: cp, pin, catalog: [spec],
    key: 'continue-seq' }), /stale_event_sequence/);
  const again = await store.checkpoint('run-1', 1, { step: 2 });
  await store.cancel('task-1');
  await assert.rejects(store.continueRun({ predecessor: 'run-1', epoch: 1, checkpoint_digest: again, pin, catalog: [spec],
    key: 'continue-cancel' }), /task_canceled/);
  await assert.rejects(store.quiesce('run-1', 1), /task_canceled/);
  await store.close();
});

test('replaying a continuation returns the same successor and key and does not mint another key', async () => {
  const minted: string[] = [];
  let n = 0;
  const store = createMemorySessionStore({ now: () => 1_000, uuid: () => { const id = `minted-${String(++n).padStart(4, '0')}`; minted.push(id); return id; } });
  const spec = tool();
  const pin = makePin([spec]);
  await harness(store, [spec], pin).ready;
  await store.quiesce('run-1', 1);
  const cp = await store.checkpoint('run-1', 1, { step: 1 });
  const first = await store.continueRun({ predecessor: 'run-1', epoch: 1, checkpoint_digest: cp, pin, catalog: [spec] });
  const mintedAfter = minted.length;
  const fuelAfter = (await store.snapshot('task-1')).task.fuel;
  const second = await store.continueRun({ predecessor: 'run-1', epoch: 1, checkpoint_digest: cp, pin, catalog: [spec] });
  assert.equal(first.replayed, false);
  assert.equal(second.replayed, true);
  assert.equal(second.run_id, first.run_id);
  assert.equal(second.key, first.key);
  assert.match(first.key, KEY);
  assert.equal(minted.length, mintedAfter);
  assert.equal((await store.snapshot('task-1')).runs.length, 2);
  assert.equal((await store.snapshot('task-1')).task.fuel, fuelAfter);
  await assert.rejects(store.continueRun({ predecessor: 'run-1', epoch: 1, checkpoint_digest: cp, pin, catalog: [spec],
    successor: 'run-other', key: first.key }), /continuation_key_conflict/);
  assert.equal((await store.snapshot('task-1')).runs.length, 2);
  await store.close();
});

test('the predecessor run cannot dispatch after succession', async () => {
  const store = createMemorySessionStore({ now: () => 1_000, uuid: () => { throw new Error('uuid'); } });
  const spec = tool();
  const pin = makePin([spec]);
  await harness(store, [spec], pin).ready;
  await store.quiesce('run-1', 1);
  const cp = await store.checkpoint('run-1', 1, {});
  await store.continueRun({ predecessor: 'run-1', epoch: 1, checkpoint_digest: cp, pin, catalog: [spec],
    successor: 'run-2', key: 'continue-1' });
  const epoch = (await store.snapshot('task-1')).task.epoch;
  const spent = (await store.snapshot('task-1')).task.spent_units;
  await assert.rejects(store.reserve({ run_id: 'run-1', epoch, effect_id: 'effect-09', tool: spec, inputs: { x: 1 } }),
    /dispatch_disabled/);
  assert.equal((await store.snapshot('task-1')).task.spent_units, spent);
  assert.equal((await store.snapshot('task-1')).effects.length, 0);
  await store.close();
});

test('a fresh proposal cannot replace a saved run pin', async () => {
  const store = createMemorySessionStore({ now: () => 1_000, uuid: () => { throw new Error('uuid'); } });
  const spec = tool();
  const pin = makePin([spec]);
  await harness(store, [spec], pin).ready;
  const saved = structuredClone((await store.snapshot('task-1')).runs[0]?.pin);
  await assert.rejects(store.assertProposal('run-1', { bundle_sha256: digest('other-bundle'),
    memory_snapshot_sha256: pin.memory_snapshot_sha256 }), /proposal_replaces_pin/);
  await assert.rejects(store.assertProposal('run-1', { bundle_sha256: pin.bundle_sha256,
    memory_snapshot_sha256: digest('other-memory') }), /proposal_replaces_pin/);
  const accepted = await store.assertProposal('run-1', { bundle_sha256: pin.bundle_sha256,
    memory_snapshot_sha256: pin.memory_snapshot_sha256 });
  assert.deepEqual(accepted, saved);
  assert.deepEqual((await store.snapshot('task-1')).runs[0]?.pin, saved);
  assert.equal((await store.snapshot('task-1')).runs.length, 1);
  await store.close();
});

test('any pin digest mismatch holds', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'session-pin-'));
  try {
    const path = join(dir, 'ledger.json');
    const spec = tool();
    const pin = makePin([spec]);
    const opened = await openFileSessionStore(path, { now: () => 1_000, uuid: () => 'temp-file-0001' });
    await harness(opened, [spec], pin).ready;
    await opened.close();
    const original = await readFile(path, 'utf8');
    const fields = ['bundle_sha256', 'interpreter_sha256', 'tool_catalog_sha256', 'model', 'memory_snapshot_sha256',
      'evaluator_sha256', 'pin_sha256'] as const;
    for (const field of fields) {
      const raw = JSON.parse(original) as { runs: Record<string, Record<string, unknown>> };
      const run = raw.runs['run-1'];
      assert.ok(run);
      if (field === 'pin_sha256') run.pin_sha256 = digest('seal');
      else if (field === 'model') (run.pin as RunPin).model = 'other-model';
      else (run.pin as RunPin)[field] = digest(field);
      await writeFile(path, JSON.stringify(raw));
      const reopened = await openFileSessionStore(path, { now: () => 1_000, uuid: () => 'temp-file-0002' });
      await assert.rejects(reopened.snapshot('task-1'), /pin_digest_mismatch/, field);
      await reopened.close();
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('a restarted file ledger replays a settled effect and a continuation without a second execution or key', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'session-restart-'));
  try {
    const path = join(dir, 'ledger.json');
    const spec = tool();
    const pin = makePin([spec]);
    const opts = { now: () => 1_000, uuid: () => { throw new Error('uuid'); } };
    const first = await openFileSessionStore(path, opts);
    await harness(first, [spec], pin).ready;
    let calls = 0;
    const once = await first.execute({ run_id: 'run-1', epoch: 1, effect_id: 'effect-01', tool: spec, inputs: { x: 2 },
      tool_fn: () => { calls += 1; return { y: 3 }; }, checker: () => true });
    await first.close();
    const second = await openFileSessionStore(path, opts);
    const replay = await second.execute({ run_id: 'run-1', epoch: 1, effect_id: 'effect-01', tool: spec, inputs: { x: 2 },
      tool_fn: () => { calls += 1; return { y: 9 }; }, checker: () => true });
    await second.quiesce('run-1', 1);
    const cp = await second.checkpoint('run-1', 1, { step: 1 });
    const continued = await second.continueRun({ predecessor: 'run-1', epoch: 1, checkpoint_digest: cp, pin, catalog: [spec],
      successor: 'run-2', key: 'continue-1' });
    await second.close();
    const third = await openFileSessionStore(path, opts);
    const again = await third.continueRun({ predecessor: 'run-1', epoch: 1, checkpoint_digest: cp, pin, catalog: [spec],
      successor: 'run-2', key: 'continue-1' });
    assert.equal(once.replayed, false);
    assert.equal(replay.replayed, true);
    assert.deepEqual(replay.result, { y: 3 });
    assert.equal(calls, 1);
    assert.equal(again.replayed, true);
    assert.equal(again.run_id, continued.run_id);
    assert.equal(again.key, 'continue-1');
    assert.equal((await third.snapshot('task-1')).task.spent_units, 3);
    await third.close();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('same effect key with a different input conflicts, a short key is rejected, and the cap spans effects', async () => {
  const store = createMemorySessionStore({ now: () => 1_000, uuid: () => { throw new Error('uuid'); } });
  const spec = tool();
  await harness(store, [spec]).ready;
  await store.reserve({ run_id: 'run-1', epoch: 1, effect_id: 'effect-01', tool: spec, inputs: { x: 2 } });
  await assert.rejects(store.reserve({ run_id: 'run-1', epoch: 1, effect_id: 'effect-01', tool: spec, inputs: { x: 3 } }),
    /effect_key_conflict/);
  await store.close();
  const keys = createMemorySessionStore({ now: () => 1_000, uuid: () => { throw new Error('uuid'); } });
  await harness(keys, [spec]).ready;
  await assert.rejects(keys.reserve({ run_id: 'run-1', epoch: 1, effect_id: 'short', tool: spec, inputs: {} }),
    /invalid_idempotency_key/);
  await keys.close();
  const capped = createMemorySessionStore({ now: () => 1_000, uuid: () => { throw new Error('uuid'); } });
  await harness(capped, [spec]).ready;
  for (const id of ['effect-01', 'effect-02', 'effect-03']) {
    await capped.execute({ run_id: 'run-1', epoch: 1, effect_id: id, tool: spec, inputs: { n: id },
      tool_fn: () => ({ ok: true }), checker: () => true });
  }
  await assert.rejects(capped.execute({ run_id: 'run-1', epoch: 1, effect_id: 'effect-04', tool: spec, inputs: {},
    tool_fn: () => ({ ok: true }), checker: () => true }), /task_budget/);
  assert.equal((await capped.snapshot('task-1')).task.spent_units, 9);
  await capped.close();
});

test('a failed checker is not verified, and a deadline blocks dispatch and continuation', async () => {
  const clock = { t: 1_000 };
  const store = createMemorySessionStore({ now: () => clock.t, uuid: () => { throw new Error('uuid'); } });
  const spec = tool();
  const pin = makePin([spec]);
  await harness(store, [spec], pin).ready;
  const failed = await store.execute({ run_id: 'run-1', epoch: 1, effect_id: 'effect-01', tool: spec, inputs: { x: 2 },
    tool_fn: (input) => ({ y: Number(input.x) + 1 }), checker: () => false });
  assert.equal(failed.status, 'failed');
  await store.quiesce('run-1', 1);
  const cp = await store.checkpoint('run-1', 1, {});
  clock.t = 10_000;
  await assert.rejects(store.continueRun({ predecessor: 'run-1', epoch: 1, checkpoint_digest: cp, pin, catalog: [spec],
    key: 'continue-1' }), /task_deadline/);
  await store.close();
});

test('the checker sees the reserved input and the settled result ignores checker mutation', async () => {
  const store = createMemorySessionStore({ now: () => 1_000, uuid: () => { throw new Error('uuid'); } });
  const spec = tool();
  await harness(store, [spec]).ready;
  const original = { x: 1 };
  const out = await store.execute({ run_id: 'run-1', epoch: 1, effect_id: 'effect-01', tool: spec, inputs: original,
    tool_fn: (input) => { original.x = 2; return { y: Number(input.x) + 1 }; },
    checker: (input, result) => { const accepted = input.x === 1 && result.y === 2; result.y = 999; return accepted; } });
  assert.equal(out.status, 'verified');
  assert.deepEqual(out.result, { y: 2 });
  assert.deepEqual((await store.snapshot('task-1')).effects[0]?.result, { y: 2 });
  await store.close();
});
