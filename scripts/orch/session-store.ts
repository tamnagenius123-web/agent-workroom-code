import { open, readFile, rename, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { acquireJournalLock } from './journal-lock.ts';
import {
  SessionHold, assertProposal, cancelTask, canonical, checkpointRun, claimSlice, continueRun, createTask, emptyLedger, invalidateTask,
  markEffectSending, prepareToolEffect, quiesceRun, reserveEffect, reserveSlice, seal, settleEffect, snapshotTask,
  unknownEffect, writeDocument, type ContinueInput, type ContinuationResult, type CreateTaskInput, type EffectView,
  type LedgerState, type ReserveInput, type RunPin, type SliceClaim, type SliceInput, type TaskSnapshot, type ToolEffectRequest,
} from './session-ledger.ts';

export interface SessionClock { now(): number; uuid(): string }
export interface SessionStore {
  create(input: CreateTaskInput): Promise<void>;
  reserve(input: ReserveInput): Promise<EffectView>;
  reserveSlice(input: SliceInput): Promise<EffectView>;
  claimSlice(input: SliceInput): Promise<SliceClaim>;
  writeDocument(name: string, key: string, body: string): Promise<{ replayed: boolean }>;
  markSending(runId: string, epoch: number, effectId: string): Promise<void>;
  settle(effectId: string, result: Record<string, unknown>, verified: boolean): Promise<void>;
  unknown(effectId: string): Promise<void>;
  execute(input: ToolEffectRequest): Promise<{ status: 'verified' | 'failed'; result: Record<string, unknown>; replayed: boolean }>;
  quiesce(runId: string, epoch: number): Promise<void>;
  checkpoint(runId: string, epoch: number, state: Record<string, unknown>): Promise<string>;
  continueRun(input: ContinueInput): Promise<ContinuationResult>;
  cancel(taskId: string): Promise<void>;
  invalidate(taskId: string, body: Record<string, unknown>): Promise<void>;
  assertProposal(runId: string, proposal: { bundle_sha256: string; memory_snapshot_sha256: string }): Promise<RunPin>;
  snapshot(taskId: string): Promise<TaskSnapshot>;
  close(): Promise<void>;
}

function clockNow(now: () => number): number {
  const value = now();
  if (!Number.isSafeInteger(value) || value < 0) throw new SessionHold('invalid_clock');
  return value;
}
function frozenObject(encoded: string): Record<string, unknown> {
  const value: unknown = JSON.parse(encoded);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new SessionHold('invalid_value');
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value)) out[key] = (value as Record<string, unknown>)[key];
  return out;
}

/** Shared transitions. Subclasses only decide how a draft is committed. */
abstract class SessionStoreBase implements SessionStore {
  protected closed = false;
  constructor(private readonly clock: SessionClock) {}
  protected abstract transaction<T>(fn: (state: LedgerState) => T): Promise<T>;
  protected now(): number { return clockNow(this.clock.now); }
  async create(input: CreateTaskInput): Promise<void> { await this.transaction((state) => { createTask(state, input, this.now()); }); }
  async reserve(input: ReserveInput): Promise<EffectView> { return this.transaction((state) => reserveEffect(state, input, this.now())); }
  async reserveSlice(input: SliceInput): Promise<EffectView> { return this.transaction((state) => reserveSlice(state, input, this.now())); }
  async claimSlice(input: SliceInput): Promise<SliceClaim> { return this.transaction((state) => claimSlice(state, input, this.now())); }
  async writeDocument(name: string, key: string, body: string): Promise<{ replayed: boolean }> {
    return this.transaction((state) => writeDocument(state, name, key, body));
  }
  async markSending(runId: string, epoch: number, effectId: string): Promise<void> {
    await this.transaction((state) => { markEffectSending(state, runId, epoch, effectId, this.now()); });
  }
  async settle(effectId: string, result: Record<string, unknown>, verified: boolean): Promise<void> {
    await this.transaction((state) => { settleEffect(state, effectId, result, verified); });
  }
  async unknown(effectId: string): Promise<void> { await this.transaction((state) => { unknownEffect(state, effectId); }); }
  async execute(input: ToolEffectRequest): Promise<{ status: 'verified' | 'failed'; result: Record<string, unknown>; replayed: boolean }> {
    const prepared = await this.transaction((state) => prepareToolEffect(state, input, this.now())); // GUARD:intent-before-dispatch
    if (prepared.kind === 'replay') return { status: prepared.status ?? 'failed', result: prepared.result ?? {}, replayed: true };
    const recorded = prepared.input_json ?? '{}';
    try {
      const produced = await input.tool_fn(frozenObject(recorded));
      const encoded = canonical(produced);
      const verdict = input.checker(frozenObject(recorded), frozenObject(encoded));
      if (typeof verdict !== 'boolean') throw new SessionHold('invalid_checker');
      const settled = frozenObject(encoded);
      await this.transaction((state) => { settleEffect(state, prepared.effect_id, settled, verdict); });
      return { status: verdict ? 'verified' as const : 'failed' as const, result: frozenObject(encoded), replayed: false };
    } catch (error) {
      await this.transaction((state) => { unknownEffect(state, prepared.effect_id); });
      throw error;
    }
  }
  async quiesce(runId: string, epoch: number): Promise<void> { await this.transaction((state) => { quiesceRun(state, runId, epoch, this.now()); }); }
  async checkpoint(runId: string, epoch: number, body: Record<string, unknown>): Promise<string> {
    return this.transaction((state) => checkpointRun(state, runId, epoch, body, this.now()));
  }
  async continueRun(input: ContinueInput): Promise<ContinuationResult> {
    return this.transaction((state) => continueRun(state, input, this.now(), this.clock.uuid));
  }
  async cancel(taskId: string): Promise<void> { await this.transaction((state) => { cancelTask(state, taskId); }); }
  async invalidate(taskId: string, body: Record<string, unknown>): Promise<void> {
    await this.transaction((state) => { invalidateTask(state, taskId, body); });
  }
  async assertProposal(runId: string, proposal: { bundle_sha256: string; memory_snapshot_sha256: string }): Promise<RunPin> {
    return this.transaction((state) => assertProposal(state, runId, proposal));
  }
  async snapshot(taskId: string): Promise<TaskSnapshot> { return this.transaction((state) => snapshotTask(state, taskId)); }
  async close(): Promise<void> { this.closed = true; }
}

class MemorySessionStore extends SessionStoreBase {
  private state: LedgerState = seal(emptyLedger());
  private tail: Promise<void> = Promise.resolve();
  protected async transaction<T>(fn: (state: LedgerState) => T): Promise<T> {
    if (this.closed) throw new SessionHold('closed');
    const run = this.tail.then(() => {
      const draft = structuredClone(this.state);
      const result = fn(draft);
      this.state = seal(draft);
      return structuredClone(result);
    });
    this.tail = run.then(() => undefined, () => undefined);
    return run;
  }
}

class FileSessionStore extends SessionStoreBase {
  private serial = 0;
  constructor(private readonly path: string, clock: SessionClock) { super(clock); }
  protected async transaction<T>(fn: (state: LedgerState) => T): Promise<T> {
    if (this.closed) throw new SessionHold('closed');
    const lock = await acquireJournalLock(`${this.path}.lock`);
    try {
      const current = await this.read();
      const draft = structuredClone(current);
      const result = fn(draft);
      const sealed = seal(draft);
      if (canonical(sealed) !== canonical(current)) await this.write(sealed);
      return structuredClone(result);
    } finally { await lock.release(); }
  }
  private async read(): Promise<LedgerState> {
    try {
      const parsed: unknown = JSON.parse(await readFile(this.path, 'utf8'));
      return seal(parsed);
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return seal(emptyLedger());
      if (error instanceof SessionHold) throw error;
      throw new SessionHold('ledger_corrupt');
    }
  }
  private async write(state: LedgerState): Promise<void> {
    const temporary = `${this.path}.${process.pid}.${this.serial++}.tmp`;
    const file = await open(temporary, 'wx', 0o600);
    let renamed = false;
    try {
      await file.writeFile(`${JSON.stringify(state, null, 2)}\n`);
      await file.sync();
    } finally { await file.close(); }
    try {
      await rename(temporary, this.path);
      renamed = true;
      const directory = await open(dirname(this.path), 'r');
      try { await directory.sync(); } finally { await directory.close(); }
    } finally { if (!renamed) await rm(temporary, { force: true }); }
  }
}

export function createMemorySessionStore(clock: SessionClock): SessionStore {
  return new MemorySessionStore(clock);
}
export async function openFileSessionStore(path: string, clock: SessionClock): Promise<SessionStore> {
  return new FileSessionStore(path, clock);
}
