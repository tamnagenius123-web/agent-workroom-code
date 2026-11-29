import { createHash } from 'node:crypto';
import { z } from 'zod';

/** Task-global session ledger for one host process.
 * TaskSession owns fuel, spend, deadline and cancellation. A Run is pinned to
 * one bundle, interpreter, tool catalog, model, memory snapshot and evaluator.
 * This is not server authority, not a D1 refinement, and not a multi-host proof.
 * runDriver does not call it. */
export class SessionHold extends Error {
  constructor(readonly code: string) { super(code); this.name = 'SessionHold'; }
}

const sha = z.string().regex(/^[a-f0-9]{64}$/);
const ident = z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/);
const idempotencyKey = z.string().regex(/^[A-Za-z0-9_.-]{8,128}$/);
const whole = z.number().int().nonnegative().refine(Number.isSafeInteger);
const positive = z.number().int().positive().refine(Number.isSafeInteger);
const jsonObject = z.record(z.string(), z.json());

export const toolManifestSchema = z.object({
  name: ident, version: ident, schema_sha256: sha, capability: ident,
  effect: z.enum(['pure', 'read', 'write']), reservation_units: whole, max_input_bytes: positive,
}).strict();
export type ToolManifest = z.infer<typeof toolManifestSchema>;
export const runPinSchema = z.object({
  bundle_sha256: sha, interpreter_sha256: sha, tool_catalog_sha256: sha, model: ident,
  memory_snapshot_sha256: sha, evaluator_sha256: sha,
}).strict();
export type RunPin = z.infer<typeof runPinSchema>;

const effectSchema = z.object({
  id: idempotencyKey, task_id: ident, run_id: ident, tool_digest: sha, input_digest: sha,
  input_json: z.string().min(2).max(65536), state: z.enum(['reserved', 'sending', 'unknown', 'verified', 'failed']),
  reserved_units: whole, result_json: z.string().min(2).max(65536).nullable(), result_digest: sha.nullable(),
}).strict().superRefine((effect, ctx) => {
  const paired = (effect.result_json === null) === (effect.result_digest === null);
  if (!paired || ((effect.state === 'verified' || effect.state === 'failed') && effect.result_json === null)) {
    ctx.addIssue({ code: 'custom', message: 'result' });
  }
});
const runSchema = z.object({
  id: ident, task_id: ident, epoch: positive, pin: runPinSchema, pin_sha256: sha,
  catalog: z.array(toolManifestSchema).min(1).max(32), state: z.enum(['active', 'quiescing', 'continued']),
  parent_id: ident.nullable(), checkpoint_json: z.string().min(2).max(65536).nullable(),
  checkpoint_sha256: sha.nullable(), checkpoint_seq: whole.nullable(),
}).strict();
const taskSchema = z.object({
  id: ident, project: ident, contract_sha256: sha, tool_grants: z.array(sha).max(64),
  fuel: whole, spent_units: whole, cap_units: positive, deadline_ms: positive, epoch: positive,
  active_run_id: ident, state: z.enum(['active', 'quiescing', 'canceled']), seq: whole,
}).strict();
const continuationSchema = z.object({
  key: idempotencyKey, identity: sha, successor: ident,
}).strict();
const eventSchema = z.object({ seq: positive, kind: ident, body: jsonObject }).strict();
const documentSchema = z.object({ key: idempotencyKey, body: z.string().max(65536), body_sha256: sha }).strict();
export const ledgerStateSchema = z.object({
  version: z.literal(1),
  tasks: z.record(ident, taskSchema),
  runs: z.record(ident, runSchema),
  effects: z.record(idempotencyKey, effectSchema),
  continuations: z.record(idempotencyKey, continuationSchema),
  events: z.record(ident, z.array(eventSchema).max(10000)),
  documents: z.record(ident, documentSchema),
}).strict();
export type LedgerState = z.infer<typeof ledgerStateSchema>;
export type TaskSession = z.infer<typeof taskSchema>;
export type RunRecord = z.infer<typeof runSchema>;
type EffectRecord = z.infer<typeof effectSchema>;

export interface EffectView {
  id: string; task_id: string; run_id: string; state: EffectRecord['state'];
  reserved_units: number; input_digest: string; input_json: string; result_digest: string | null; result: Record<string, unknown> | null;
}
export interface TaskSnapshot { task: TaskSession; runs: RunRecord[]; effects: EffectView[]; events: z.infer<typeof eventSchema>[] }
export interface CreateTaskInput {
  task_id: string; project: string; contract: Record<string, unknown>; run_id: string; pin: RunPin;
  catalog: ToolManifest[]; fuel: number; cap_units: number; deadline_ms: number; tool_grants: string[];
}
export interface ReserveInput { run_id: string; epoch: number; effect_id: string; tool: ToolManifest; inputs: Record<string, unknown> }
export interface SliceInput { run_id: string; epoch: number; effect_id: string; units: number; inputs: Record<string, unknown> }
export interface SliceClaim { owned: boolean; effect_id: string; state: EffectRecord['state'] }
export interface ContinueInput {
  predecessor: string; epoch: number; checkpoint_digest: string; pin: RunPin; catalog: ToolManifest[];
  successor?: string; key?: string;
}
export interface ToolEffectRequest extends ReserveInput {
  tool_fn: (input: Record<string, unknown>) => Record<string, unknown> | Promise<Record<string, unknown>>;
  checker: (input: Record<string, unknown>, result: Record<string, unknown>) => boolean;
}
export interface PreparedToolEffect {
  kind: 'replay' | 'ready'; status?: 'verified' | 'failed'; result?: Record<string, unknown>;
  effect_id: string; input_json?: string;
}
export interface ContinuationResult { run_id: string; key: string; replayed: boolean }

/** A host may carry this fence into a later driver. runDriver is not wired to it. */
export interface SessionDispatchFence { task_id: string; run_id: string; epoch: number; effect_id: string }

function read<T>(schema: z.ZodType<T>, value: unknown, code: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new SessionHold(code);
  return parsed.data;
}
function freeze(value: unknown): unknown {
  if (value === null) return null;
  if (typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') { if (!Number.isFinite(value)) throw new SessionHold('invalid_value'); return value; }
  if (Array.isArray(value)) return value.map(freeze);
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const item = (value as Record<string, unknown>)[key];
      if (item === undefined) throw new SessionHold('invalid_value');
      out[key] = freeze(item);
    }
    return out;
  }
  throw new SessionHold('invalid_value');
}
export function canonical(value: unknown): string { return JSON.stringify(freeze(value)); }
export function digest(value: string): string { return createHash('sha256').update(value).digest('hex'); }
export function pinDigest(pin: RunPin): string { return digest(canonical(pin)); }
export function toolDigest(tool: ToolManifest): string { return digest(canonical(tool)); }
export function emptyLedger(): LedgerState {
  return { version: 1, tasks: {}, runs: {}, effects: {}, continuations: {}, events: {}, documents: {} };
}
function objectValue(value: unknown, code: string): Record<string, unknown> {
  return read(jsonObject, value, code);
}
function assertRunPin(run: RunRecord): void {
  if (pinDigest(run.pin) !== run.pin_sha256 || digest(canonical(run.catalog)) !== run.pin.tool_catalog_sha256) throw new SessionHold('pin_digest_mismatch'); // GUARD:pin-digest
}
export function assertPinsIntact(state: LedgerState): void {
  for (const run of Object.values(state.runs)) assertRunPin(run);
  for (const effect of Object.values(state.effects)) {
    if (digest(effect.input_json) !== effect.input_digest) throw new SessionHold('pin_digest_mismatch');
    if (effect.result_json !== null && effect.result_digest !== null && digest(effect.result_json) !== effect.result_digest) {
      throw new SessionHold('result_integrity');
    }
  }
}
export function seal(state: unknown): LedgerState {
  const parsed = read(ledgerStateSchema, state, 'ledger_corrupt');
  assertPinsIntact(parsed);
  return parsed;
}
function taskOf(state: LedgerState, taskId: string): TaskSession {
  const task = state.tasks[taskId];
  if (!task) throw new SessionHold('unknown_task');
  return task;
}
function appendEvent(state: LedgerState, taskId: string, kind: string, body: Record<string, unknown>): void {
  const task = taskOf(state, taskId);
  task.seq += 1;
  const events = state.events[taskId] ?? [];
  events.push({ seq: task.seq, kind, body: read(jsonObject, body, 'invalid_value') });
  state.events[taskId] = events;
}
function assertResolved(state: LedgerState, taskId: string): void {
  const unresolved = Object.values(state.effects).some((effect) => effect.task_id === taskId
    && (effect.state === 'reserved' || effect.state === 'sending' || effect.state === 'unknown'));
  if (unresolved) throw new SessionHold('unresolved_effect'); // GUARD:unknown-blocks
}
function loadPair(state: LedgerState, runId: string, epoch: number, now: number, mode: 'dispatch' | 'quiescing'): { task: TaskSession; run: RunRecord } {
  const run = state.runs[runId];
  if (!run) throw new SessionHold('unknown_run');
  const task = taskOf(state, run.task_id);
  assertRunPin(run);
  if (task.state === 'canceled') throw new SessionHold('task_canceled'); // GUARD:canceled
  if (now >= task.deadline_ms) throw new SessionHold('task_deadline');
  if (task.epoch !== epoch) throw new SessionHold('stale_epoch'); // GUARD:stale-epoch
  if (mode === 'dispatch' && (run.epoch !== epoch || task.active_run_id !== run.id || run.state !== 'active')) throw new SessionHold('dispatch_disabled'); // GUARD:predecessor-dispatch
  if (mode === 'quiescing' && (run.epoch !== epoch || task.active_run_id !== run.id || run.state !== 'quiescing' || task.state !== 'quiescing')) {
    throw new SessionHold('not_quiescing');
  }
  return { task, run };
}
function effectView(effect: EffectRecord): EffectView {
  if (digest(effect.input_json) !== effect.input_digest) throw new SessionHold('pin_digest_mismatch');
  if (effect.result_json === null || effect.result_digest === null) return { ...viewBase(effect), result_digest: null, result: null };
  if (digest(effect.result_json) !== effect.result_digest) throw new SessionHold('result_integrity');
  return { ...viewBase(effect), result_digest: effect.result_digest, result: objectValue(JSON.parse(effect.result_json), 'result_integrity') };
}
function viewBase(effect: EffectRecord): Omit<EffectView, 'result' | 'result_digest'> {
  return { id: effect.id, task_id: effect.task_id, run_id: effect.run_id, state: effect.state,
    reserved_units: effect.reserved_units, input_digest: effect.input_digest, input_json: effect.input_json };
}
function charge(task: TaskSession, units: number): void {
  if (task.fuel < 1 || task.spent_units + units > task.cap_units) throw new SessionHold('task_budget');
  task.fuel -= 1;
  task.spent_units += units;
}
function bindCatalog(pin: RunPin, catalog: ToolManifest[], grants: string[]): void {
  if (digest(canonical(catalog)) !== pin.tool_catalog_sha256) throw new SessionHold('pin_digest_mismatch');
  if (new Set(catalog.map((item) => item.name)).size !== catalog.length) throw new SessionHold('invalid_input');
  for (const item of catalog) if (!grants.includes(toolDigest(item))) throw new SessionHold('tool_not_granted');
}

export function createTask(state: LedgerState, input: CreateTaskInput, now: number): void {
  const taskId = read(ident, input.task_id, 'invalid_input');
  const project = read(ident, input.project, 'invalid_input');
  const runId = read(ident, input.run_id, 'invalid_input');
  const pin = read(runPinSchema, input.pin, 'invalid_input');
  const catalog = read(z.array(toolManifestSchema).min(1).max(32), input.catalog, 'invalid_input');
  const contract = objectValue(input.contract, 'invalid_input');
  const fuel = read(positive, input.fuel, 'invalid_input');
  const cap = read(positive, input.cap_units, 'invalid_input');
  const deadline = read(positive, input.deadline_ms, 'invalid_input');
  const grants = [...new Set(read(z.array(sha).min(1).max(64), input.tool_grants, 'invalid_input'))].sort();
  if (!Number.isSafeInteger(now) || deadline <= now) throw new SessionHold('invalid_input');
  if (state.tasks[taskId] || state.runs[runId]) throw new SessionHold('already_exists');
  bindCatalog(pin, catalog, grants);
  if (canonical(contract).length > 8192) throw new SessionHold('invalid_input');
  state.tasks[taskId] = { id: taskId, project, contract_sha256: digest(canonical(contract)), tool_grants: grants,
    fuel, spent_units: 0, cap_units: cap, deadline_ms: deadline, epoch: 1, active_run_id: runId, state: 'active', seq: 0 };
  state.runs[runId] = { id: runId, task_id: taskId, epoch: 1, pin, pin_sha256: pinDigest(pin), catalog, state: 'active',
    parent_id: null, checkpoint_json: null, checkpoint_sha256: null, checkpoint_seq: null };
  appendEvent(state, taskId, 'created', { run_id: runId, pin_sha256: pinDigest(pin) });
}

function reserveNew(state: LedgerState, input: ReserveInput, now: number): EffectRecord {
  const effectId = read(idempotencyKey, input.effect_id, 'invalid_idempotency_key');
  const tool = read(toolManifestSchema, input.tool, 'invalid_input');
  const inputs = objectValue(input.inputs, 'invalid_input');
  const encoded = canonical(inputs);
  if (Buffer.byteLength(encoded, 'utf8') > tool.max_input_bytes) throw new SessionHold('input_size');
  const { task, run } = loadPair(state, read(ident, input.run_id, 'invalid_input'), read(positive, input.epoch, 'invalid_input'), now, 'dispatch');
  const current = state.effects[effectId];
  if (current) {
    if (current.run_id !== run.id || current.tool_digest !== toolDigest(tool) || current.input_digest !== digest(encoded)) {
      throw new SessionHold('effect_key_conflict');
    }
    return current;
  }
  assertResolved(state, task.id);
  if (!run.catalog.some((item) => toolDigest(item) === toolDigest(tool))) throw new SessionHold('tool_not_in_bundle');
  if (!task.tool_grants.includes(toolDigest(tool))) throw new SessionHold('tool_not_granted');
  charge(task, tool.reservation_units);
  const effect: EffectRecord = { id: effectId, task_id: task.id, run_id: run.id, tool_digest: toolDigest(tool),
    input_digest: digest(encoded), input_json: encoded, state: 'reserved', reserved_units: tool.reservation_units,
    result_json: null, result_digest: null };
  state.effects[effectId] = effect;
  appendEvent(state, task.id, 'reserved', { effect_id: effectId, tool: effect.tool_digest, input: effect.input_digest });
  return effect;
}
export function reserveEffect(state: LedgerState, input: ReserveInput, now: number): EffectView {
  return effectView(reserveNew(state, input, now));
}
export function markEffectSending(state: LedgerState, runId: string, epoch: number, effectId: string, now: number): void {
  const id = read(idempotencyKey, effectId, 'invalid_idempotency_key');
  const { task } = loadPair(state, read(ident, runId, 'invalid_input'), read(positive, epoch, 'invalid_input'), now, 'dispatch');
  const effect = state.effects[id];
  if (!effect || effect.run_id !== runId || effect.state !== 'reserved') throw new SessionHold('effect_not_reserved');
  effect.state = 'sending';
  appendEvent(state, task.id, 'sending', { effect_id: id });
}
/** Host slice. Unlike a tool reserve, other slices on the same task may already be in flight.
 * The task cap still rejects a slice that would make spent cost exceed the task budget. */
export function reserveSlice(state: LedgerState, input: SliceInput, now: number): EffectView {
  const effectId = read(idempotencyKey, input.effect_id, 'invalid_idempotency_key');
  const units = read(positive, input.units, 'invalid_input');
  const encoded = canonical(objectValue(input.inputs, 'invalid_input'));
  if (Buffer.byteLength(encoded, 'utf8') > 65536) throw new SessionHold('input_size');
  const { task, run } = loadPair(state, read(ident, input.run_id, 'invalid_input'), read(positive, input.epoch, 'invalid_input'), now, 'dispatch');
  const current = state.effects[effectId];
  if (current) {
    if (current.run_id !== run.id || current.input_digest !== digest(encoded) || current.reserved_units !== units) {
      throw new SessionHold('effect_key_conflict');
    }
    return effectView(current);
  }
  charge(task, units);
  const effect: EffectRecord = { id: effectId, task_id: task.id, run_id: run.id, tool_digest: digest('host-slice'),
    input_digest: digest(encoded), input_json: encoded, state: 'reserved', reserved_units: units, result_json: null, result_digest: null };
  state.effects[effectId] = effect;
  appendEvent(state, task.id, 'reserved', { effect_id: effectId, input: effect.input_digest, units });
  return effectView(effect);
}
/** One transaction owns the send. A caller that finds the effect already sending does not dispatch again. */
export function claimSlice(state: LedgerState, input: SliceInput, now: number): SliceClaim {
  const view = reserveSlice(state, input, now);
  const effect = state.effects[view.id];
  if (!effect) throw new SessionHold('unknown_effect');
  if (effect.state !== 'reserved') return { owned: false, effect_id: effect.id, state: effect.state };
  markEffectSending(state, input.run_id, input.epoch, effect.id, now);
  return { owned: true, effect_id: effect.id, state: 'sending' };
}
export function writeDocument(state: LedgerState, name: string, key: string, body: string): { replayed: boolean } {
  const docName = read(ident, name, 'invalid_input');
  const docKey = read(idempotencyKey, key, 'invalid_idempotency_key');
  if (body.length > 65536) throw new SessionHold('invalid_input');
  const bodySha = digest(body);
  const existing = state.documents[docName];
  if (existing) {
    if (existing.key !== docKey || existing.body !== body || existing.body_sha256 !== bodySha) throw new SessionHold('document_conflict');
    return { replayed: true };
  }
  state.documents[docName] = { key: docKey, body, body_sha256: bodySha };
  return { replayed: false };
}
export function prepareToolEffect(state: LedgerState, input: ReserveInput, now: number): PreparedToolEffect {
  const effect = reserveNew(state, input, now);
  if (effect.state === 'verified' || effect.state === 'failed') {
    const view = effectView(effect);
    return { kind: 'replay', status: effect.state, result: view.result ?? {}, effect_id: effect.id };
  }
  if (effect.state !== 'reserved') throw new SessionHold('unresolved_effect');
  markEffectSending(state, input.run_id, input.epoch, effect.id, now);
  return { kind: 'ready', effect_id: effect.id, input_json: effect.input_json };
}
export function settleEffect(state: LedgerState, effectId: string, result: Record<string, unknown>, verified: boolean): void {
  if (typeof verified !== 'boolean') throw new SessionHold('invalid_value');
  const id = read(idempotencyKey, effectId, 'invalid_idempotency_key');
  const effect = state.effects[id];
  if (!effect || (effect.state !== 'sending' && effect.state !== 'unknown')) throw new SessionHold('effect_not_reconcilable');
  const body = canonical(objectValue(result, 'invalid_value'));
  effect.state = verified ? 'verified' : 'failed';
  effect.result_json = body;
  effect.result_digest = digest(body);
  appendEvent(state, effect.task_id, 'observed', { effect_id: id, verified, result: effect.result_digest });
}
export function unknownEffect(state: LedgerState, effectId: string): void {
  const id = read(idempotencyKey, effectId, 'invalid_idempotency_key');
  const effect = state.effects[id];
  if (!effect || effect.state !== 'sending') throw new SessionHold('effect_not_sending');
  effect.state = 'unknown';
  appendEvent(state, effect.task_id, 'unknown', { effect_id: id });
}
export function quiesceRun(state: LedgerState, runId: string, epoch: number, now: number): void {
  const { task, run } = loadPair(state, read(ident, runId, 'invalid_input'), read(positive, epoch, 'invalid_input'), now, 'dispatch');
  run.state = 'quiescing';
  task.state = 'quiescing';
  appendEvent(state, task.id, 'quiescing', { run_id: run.id });
}
const checkpointSchema = z.object({
  task_id: ident, run_id: ident, epoch: positive, source_seq: whole, pin_sha256: sha, state: jsonObject,
}).strict();
export function checkpointRun(state: LedgerState, runId: string, epoch: number, body: Record<string, unknown>, now: number): string {
  const { task, run } = loadPair(state, read(ident, runId, 'invalid_input'), read(positive, epoch, 'invalid_input'), now, 'quiescing');
  assertResolved(state, task.id);
  const checkpoint = { task_id: task.id, run_id: run.id, epoch, source_seq: task.seq, pin_sha256: run.pin_sha256,
    state: objectValue(body, 'invalid_input') };
  const encoded = canonical(checkpoint);
  if (encoded.length > 65536) throw new SessionHold('invalid_input');
  run.checkpoint_json = encoded;
  run.checkpoint_sha256 = digest(encoded);
  run.checkpoint_seq = task.seq;
  return run.checkpoint_sha256;
}
function continuationIdentity(input: { predecessor: string; epoch: number; checkpoint_digest: string; pin: RunPin; catalog: ToolManifest[] }): string {
  return digest(canonical({ predecessor: input.predecessor, epoch: input.epoch, checkpoint_digest: input.checkpoint_digest,
    pin: input.pin, catalog_sha256: digest(canonical(input.catalog)) }));
}
export function continueRun(state: LedgerState, input: ContinueInput, now: number, uuid: () => string): ContinuationResult {
  const predecessor = read(ident, input.predecessor, 'invalid_input');
  const epoch = read(positive, input.epoch, 'invalid_input');
  const checkpointDigest = read(sha, input.checkpoint_digest, 'invalid_input');
  const pin = read(runPinSchema, input.pin, 'invalid_input');
  const catalog = read(z.array(toolManifestSchema).min(1).max(32), input.catalog, 'invalid_input');
  const requestedKey = input.key === undefined ? undefined : read(idempotencyKey, input.key, 'invalid_idempotency_key');
  const requestedSuccessor = input.successor === undefined ? undefined : read(ident, input.successor, 'invalid_input');
  const identity = continuationIdentity({ predecessor, epoch, checkpoint_digest: checkpointDigest, pin, catalog });
  const byIdentity = Object.values(state.continuations).find((item) => item.identity === identity);
  const byKey = requestedKey ? state.continuations[requestedKey] : undefined;
  const existing = byIdentity ?? byKey;
  if (existing) { // GUARD:continuation-replay
    if (existing.identity !== identity || (requestedKey !== undefined && requestedKey !== existing.key)
      || (requestedSuccessor !== undefined && requestedSuccessor !== existing.successor)) throw new SessionHold('continuation_key_conflict');
    return { run_id: existing.successor, key: existing.key, replayed: true };
  }
  const { task, run } = loadPair(state, predecessor, epoch, now, 'quiescing');
  assertResolved(state, task.id);
  if (!run.checkpoint_json || !run.checkpoint_sha256 || run.checkpoint_seq === null) throw new SessionHold('continuation_not_ready');
  if (run.checkpoint_sha256 !== checkpointDigest || digest(run.checkpoint_json) !== checkpointDigest) throw new SessionHold('checkpoint_integrity');
  const checkpoint = read(checkpointSchema, JSON.parse(run.checkpoint_json), 'checkpoint_integrity');
  if (checkpoint.task_id !== task.id || checkpoint.run_id !== run.id || checkpoint.pin_sha256 !== run.pin_sha256
    || checkpoint.source_seq !== run.checkpoint_seq) throw new SessionHold('checkpoint_integrity');
  if (run.checkpoint_seq !== task.seq) throw new SessionHold('stale_event_sequence'); // GUARD:stale-sequence
  bindCatalog(pin, catalog, task.tool_grants);
  if (task.fuel < 1) throw new SessionHold('task_budget');
  const key = requestedKey ?? read(idempotencyKey, uuid(), 'invalid_idempotency_key');
  const successor = requestedSuccessor ?? read(ident, uuid(), 'invalid_input');
  if (state.runs[successor] || state.continuations[key]) throw new SessionHold('already_exists');
  const spentBefore = task.spent_units;
  const deadlineBefore = task.deadline_ms;
  const capBefore = task.cap_units;
  task.fuel -= 1; // GUARD:shared-budget
  if (task.spent_units !== spentBefore || task.deadline_ms !== deadlineBefore || task.cap_units !== capBefore) throw new SessionHold('budget_reset');
  run.state = 'continued';
  const nextEpoch = task.epoch + 1;
  state.runs[successor] = { id: successor, task_id: task.id, epoch: nextEpoch, pin, pin_sha256: pinDigest(pin), catalog,
    state: 'active', parent_id: run.id, checkpoint_json: null, checkpoint_sha256: null, checkpoint_seq: null };
  state.continuations[key] = { key, identity, successor };
  task.active_run_id = successor;
  task.epoch = nextEpoch;
  task.state = 'active';
  appendEvent(state, task.id, 'continued', { predecessor, successor, key, pin_sha256: pinDigest(pin) });
  return { run_id: successor, key, replayed: false };
}
export function cancelTask(state: LedgerState, taskId: string): void {
  const task = taskOf(state, read(ident, taskId, 'invalid_input'));
  task.state = 'canceled';
  task.epoch += 1;
  appendEvent(state, task.id, 'canceled', {});
}
export function invalidateTask(state: LedgerState, taskId: string, body: Record<string, unknown>): void {
  const task = taskOf(state, read(ident, taskId, 'invalid_input'));
  if (task.state === 'canceled') throw new SessionHold('task_canceled');
  appendEvent(state, task.id, 'invalidated', objectValue(body, 'invalid_input'));
}
export function assertProposal(state: LedgerState, runId: string, proposal: { bundle_sha256: string; memory_snapshot_sha256: string }): RunPin {
  const run = state.runs[read(ident, runId, 'invalid_input')];
  if (!run) throw new SessionHold('unknown_run');
  assertRunPin(run);
  const bundle = read(sha, proposal.bundle_sha256, 'invalid_input');
  const memory = read(sha, proposal.memory_snapshot_sha256, 'invalid_input');
  if (bundle !== run.pin.bundle_sha256 || memory !== run.pin.memory_snapshot_sha256) throw new SessionHold('proposal_replaces_pin'); // GUARD:proposal-pin
  return run.pin;
}
export function snapshotTask(state: LedgerState, taskId: string): TaskSnapshot {
  const task = structuredClone(taskOf(state, read(ident, taskId, 'invalid_input')));
  const runs = Object.values(state.runs).filter((run) => run.task_id === task.id).sort((a, b) => a.epoch - b.epoch || a.id.localeCompare(b.id));
  const effects = Object.values(state.effects).filter((effect) => effect.task_id === task.id).sort((a, b) => a.id.localeCompare(b.id)).map(effectView);
  return { task, runs: structuredClone(runs), effects, events: structuredClone(state.events[task.id] ?? []) };
}
