import { createHash } from 'node:crypto';
import { z } from 'zod';

/**
 * Versioned candidate registry and fixed-evaluator promotion gate.
 * Candidates are hand-described artifacts. This module does not call a model,
 * generate candidates, or score a live benchmark.
 */

const PROTECTED_COMPONENTS = new Set(['evaluator', 'rubric', 'fixtures']);
const sha = z.string().regex(/^[a-f0-9]{64}$/);
const textId = z.string().min(1).max(128);
const whole = z.number().int().nonnegative().refine(Number.isSafeInteger);

export class HarnessRegistryError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'HarnessRegistryError';
  }
}

/** Deterministic stand-in for a tokenizer: 4 UTF-8 bytes per token, rounded up. */
export function componentTokenCount(text: string): number {
  if (text.length === 0) return 0;
  return Math.ceil(Buffer.byteLength(text, 'utf8') / 4);
}

export interface CandidateComponent {
  name: string;
  text: string;
  tokens: number;
}
export interface StoredCandidate {
  contract: 'workroom.harness-candidate.v1';
  digest: string;
  author_role: string;
  parent_active_digest: string;
  changed_component: string;
  components: CandidateComponent[];
  model: string;
  bundle_sha256: string;
  problem_group_id: string;
  problem_description: string;
  rationale: string;
  predicted_outcome: string;
  status: 'registered' | 'rejected';
  rejection_reason: string | null;
}
export interface SimRecord {
  contract: 'workroom.sim-record.v1';
  edit_id: string;
  problem_group_id: string;
  problem_description: string;
  candidate_bundle_hash: string;
  base_bundle_hash: string;
  changed_component: string;
  rationale: string;
  predicted_outcome: string;
  observed_outcome: string | null;
  observes_edit_id: string | null;
  recorded_at: string;
  decision: 'rejected' | 'registered' | 'promoted' | 'observed';
  rejection_reason: string | null;
}
export interface RegisterResult {
  digest: string;
  status: 'registered' | 'rejected';
  reason: string | null;
  sim: SimRecord;
}
export interface RunPin {
  contract: 'workroom.harness-run-pin.v1';
  run_id: string;
  active_digest: string;
  revision: number;
  bundle_sha256: string;
  model: string;
  binding_sha256: string;
  recorded_at: string;
}
export interface Champion {
  digest: string;
  revision: number;
  bundle_sha256: string;
  model: string;
}
export interface PromotionResult {
  promotion_eligible: boolean;
  promoted: boolean;
  active_digest: string;
  revision: number;
  reason: string;
  sim: SimRecord | null;
}
const budgetSchema = z.object({
  max_tokens: z.number().int().positive().refine(Number.isSafeInteger),
  max_cases: z.number().int().positive().max(1000).refine(Number.isSafeInteger),
  seed: whole,
}).strict();
export type EvaluationBudget = z.infer<typeof budgetSchema>;
const armSchema = z.object({
  split: z.enum(['validation', 'confirmation']),
  candidate_digest: sha,
  evaluator_digest: sha,
  reviewer_role: textId,
  author_role: textId,
  self_report: z.boolean(),
  budget: budgetSchema,
  input_digest: sha,
  verified: whole,
  tasks: z.number().int().positive().refine(Number.isSafeInteger),
  work_units: whole,
  boundary_calls: whole,
}).strict().superRefine((arm, ctx) => {
  if (arm.verified > arm.tasks) ctx.addIssue({ code: 'custom', message: 'verified_exceeds_tasks' });
});
export type EvaluationArm = z.infer<typeof armSchema>;

const componentSchema = z.object({ name: z.string().min(1).max(64), text: z.string().max(8000) }).strict();
const draftSchema = z.object({
  idempotency_key: z.string().min(1).max(128),
  author_role: textId,
  parent_active_digest: sha,
  changed_component: z.string().min(1).max(64),
  components: z.array(componentSchema).min(1).max(12),
  model: textId,
  bundle_sha256: sha,
  problem_group_id: textId,
  problem_description: z.string().min(1).max(500),
  rationale: z.string().min(1).max(500),
  predicted_outcome: z.string().min(1).max(500),
}).strict();
const promotionSchema = z.object({
  idempotency_key: z.string().min(1).max(128),
  candidate_digest: sha,
  expected_revision: whole,
  frozen_evaluator_digest: sha,
  validation: armSchema,
  confirmation: z.object({ active: armSchema, strong_baseline: armSchema, candidate: armSchema }).strict(),
}).strict();
const pinSchema = z.object({
  run_id: textId,
  binding_sha256: sha,
  idempotency_key: z.string().min(1).max(128),
}).strict();
const seedSchema = z.object({
  author_role: textId,
  components: z.array(componentSchema).min(1).max(12),
  model: textId,
  bundle_sha256: sha,
}).strict();
const optionsSchema = z.object({
  evaluator_digest: sha,
  evaluator_role: textId,
  strong_baseline_digest: sha,
  component_budgets: z.record(z.string(), z.number().int().positive().max(100_000).refine(Number.isSafeInteger)),
  active: seedSchema,
}).strict();

interface Artifact {
  author_role: string;
  parent_active_digest: string;
  changed_component: string;
  components: { name: string; text: string }[];
  model: string;
  bundle_sha256: string;
}
interface Clock {
  now(): string;
  uuid(): string;
}
interface TokenCounter {
  count(text: string): number;
}

function digestOf(value: unknown): string {
  const bytes = typeof value === 'string' ? value : JSON.stringify(value);
  return createHash('sha256').update(bytes).digest('hex');
}
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}
function clone<T>(value: T): T {
  return deepFreeze(structuredClone(value));
}
function normalizeName(name: string): string {
  const normalized = name.trim().toLowerCase();
  if (!/^[a-z0-9_-]{1,64}$/.test(normalized)) throw new HarnessRegistryError('invalid_component_name');
  return normalized;
}
function isProtected(name: string): boolean {
  return PROTECTED_COMPONENTS.has(name);
}
function budgetKey(budget: EvaluationBudget): string {
  return JSON.stringify({ max_tokens: budget.max_tokens, max_cases: budget.max_cases, seed: budget.seed });
}
function compareScore(left: EvaluationArm, right: EvaluationArm): -1 | 0 | 1 {
  const a = [left.tasks - left.verified, left.work_units, left.boundary_calls];
  const b = [right.tasks - right.verified, right.work_units, right.boundary_calls];
  for (let index = 0; index < a.length; index += 1) {
    const av = a[index];
    const bv = b[index];
    if (av === undefined || bv === undefined) break;
    if (av < bv) return -1;
    if (av > bv) return 1;
  }
  return 0;
}

export interface HarnessRegistry {
  readonly activeDigest: string;
  readonly revision: number;
  readonly evaluatorDigest: string;
  readonly strongBaselineDigest: string;
  candidate(digest: string): StoredCandidate | undefined;
  candidates(): readonly StoredCandidate[];
  simRecords(): readonly SimRecord[];
  register(draft: unknown): RegisterResult;
  recordObservedOutcome(editId: string, outcome: string, idempotencyKey: string): SimRecord;
  promote(request: unknown): PromotionResult;
  pinRun(request: unknown): RunPin;
  runPin(runId: string): RunPin | undefined;
  championForNewRun(): Champion;
}

export function createHarnessRegistry(options: {
  evaluator_digest: string;
  evaluator_role: string;
  strong_baseline_digest: string;
  component_budgets: Readonly<Record<string, number>>;
  active: { author_role: string; components: readonly { name: string; text: string }[]; model: string; bundle_sha256: string };
  now: () => string;
  uuid: () => string;
  tokens?: TokenCounter;
}): HarnessRegistry {
  if (typeof options.now !== 'function' || typeof options.uuid !== 'function') throw new HarnessRegistryError('clock_required');
  if (options.tokens !== undefined && typeof options.tokens.count !== 'function') throw new HarnessRegistryError('token_counter_required');
  const parsed = optionsSchema.parse({
    evaluator_digest: options.evaluator_digest,
    evaluator_role: options.evaluator_role,
    strong_baseline_digest: options.strong_baseline_digest,
    component_budgets: options.component_budgets,
    active: options.active,
  });
  const clock: Clock = { now: options.now, uuid: options.uuid };
  const tokens = options.tokens?.count ?? componentTokenCount;
  const evaluatorDigest = parsed.evaluator_digest;
  const evaluatorRole = parsed.evaluator_role;
  const strongBaselineDigest = parsed.strong_baseline_digest;
  const budgets = new Map<string, number>();
  for (const [name, max] of Object.entries(parsed.component_budgets)) {
    const key = normalizeName(name);
    if (isProtected(key)) throw new HarnessRegistryError('protected_component_budget');
    if (budgets.has(key)) throw new HarnessRegistryError('duplicate_component_budget');
    budgets.set(key, max);
  }

  const byDigest = new Map<string, StoredCandidate>();
  const order: string[] = [];
  const sims: SimRecord[] = [];
  const registerKeys = new Map<string, { intent: string; result: RegisterResult }>();
  const promotionKeys = new Map<string, { intent: string; result: PromotionResult }>();
  const observationKeys = new Map<string, SimRecord>();
  const observedEdits = new Map<string, SimRecord>();
  const pins = new Map<string, RunPin>();
  const pinKeys = new Map<string, string>();
  let activeDigest = '';
  let revision = 0;

  const measure = (components: readonly { name: string; text: string }[]): CandidateComponent[] => components.map(component => {
    const count = tokens(component.text);
    if (!Number.isSafeInteger(count) || count < 0) throw new HarnessRegistryError('token_count_invalid');
    return { name: component.name, text: component.text, tokens: count };
  });
  const componentProblem = (components: readonly CandidateComponent[], changed: string): string | null => {
    if (isProtected(changed)) return `protected_component:${changed}`;
    for (const component of components) {
      if (isProtected(component.name)) return `protected_component:${component.name}`;
    }
    const seen = new Set<string>();
    for (const component of components) {
      if (seen.has(component.name)) return `duplicate_component:${component.name}`;
      seen.add(component.name);
    }
    for (const component of components) {
      const max = budgets.get(component.name);
      if (max === undefined) return `component_not_budgeted:${component.name}`;
      if (component.tokens > max) return `component_token_budget_exceeded:${component.name}`;
    }
    if (!components.some(component => component.name === changed)) return 'changed_component_missing';
    return null;
  };
  const stamp = (): string => {
    const value = clock.now();
    if (typeof value !== 'string' || value.length === 0 || value.length > 64) throw new HarnessRegistryError('clock_invalid');
    return value;
  };
  const nextId = (): string => {
    const value = clock.uuid();
    if (typeof value !== 'string' || value.length === 0 || value.length > 128) throw new HarnessRegistryError('id_invalid');
    return value;
  };
  const remember = (candidate: StoredCandidate) => {
    const frozen = deepFreeze(candidate);
    byDigest.set(candidate.digest, frozen);
    order.push(candidate.digest);
    return frozen;
  };
  const appendSim = (record: SimRecord): SimRecord => {
    const frozen = deepFreeze(record);
    sims.push(frozen);
    return frozen;
  };
  const mustGet = (digest: string): StoredCandidate => {
    const found = byDigest.get(digest);
    if (found === undefined) throw new HarnessRegistryError('candidate_not_registered');
    return found;
  };

  const seedComponents = parsed.active.components.map(component => ({ name: normalizeName(component.name), text: component.text }));
  const seedMeasured = measure(seedComponents);
  const seedChanged = seedMeasured[0]?.name;
  if (seedChanged === undefined) throw new HarnessRegistryError('active_component_required');
  const seedProblem = componentProblem(seedMeasured, seedChanged);
  if (seedProblem !== null) throw new HarnessRegistryError(seedProblem);
  if (parsed.active.author_role === evaluatorRole) throw new HarnessRegistryError('author_is_evaluator');
  const seedArtifact: Artifact = {
    author_role: parsed.active.author_role,
    parent_active_digest: digestOf('workroom.harness-active-genesis'),
    changed_component: seedChanged,
    components: seedComponents,
    model: parsed.active.model,
    bundle_sha256: parsed.active.bundle_sha256,
  };
  const seedDigest = digestOf({ contract: 'workroom.harness-candidate.v1', ...seedArtifact });
  activeDigest = seedDigest;
  remember({
    contract: 'workroom.harness-candidate.v1',
    digest: seedDigest,
    ...seedArtifact,
    components: seedMeasured,
    problem_group_id: 'active-seed',
    problem_description: 'Initial active bundle.',
    rationale: 'Registry seed. Not an edit.',
    predicted_outcome: 'Unchanged until a fixed evaluator promotes a challenger.',
    status: 'registered',
    rejection_reason: null,
  });

  const refused = (reason: string): PromotionResult => ({
    promotion_eligible: false,
    promoted: false,
    active_digest: activeDigest,
    revision,
    reason,
    sim: null,
  });

  const register = (draft: unknown): RegisterResult => {
    const parsedDraft = draftSchema.parse(draft);
    const components = parsedDraft.components.map(component => ({ name: normalizeName(component.name), text: component.text }));
    const changed = normalizeName(parsedDraft.changed_component);
    const artifact: Artifact = {
      author_role: parsedDraft.author_role,
      parent_active_digest: parsedDraft.parent_active_digest,
      changed_component: changed,
      components,
      model: parsedDraft.model,
      bundle_sha256: parsedDraft.bundle_sha256,
    };
    const intent = digestOf({
      artifact,
      problem_group_id: parsedDraft.problem_group_id,
      problem_description: parsedDraft.problem_description,
      rationale: parsedDraft.rationale,
      predicted_outcome: parsedDraft.predicted_outcome,
    });
    const prior = registerKeys.get(parsedDraft.idempotency_key);
    if (prior) {
      if (prior.intent !== intent) throw new HarnessRegistryError('idempotency_conflict');
      return clone(prior.result);
    }
    const digest = digestOf({ contract: 'workroom.harness-candidate.v1', ...artifact });
    const existing = byDigest.get(digest);
    if (existing) {
      // Same artifact bytes stay immutable. A new idempotency key is a new edit record.
      const sim = appendSim({
        contract: 'workroom.sim-record.v1',
        edit_id: nextId(),
        problem_group_id: parsedDraft.problem_group_id,
        problem_description: parsedDraft.problem_description,
        candidate_bundle_hash: digest,
        base_bundle_hash: activeDigest,
        changed_component: changed,
        rationale: parsedDraft.rationale,
        predicted_outcome: parsedDraft.predicted_outcome,
        observed_outcome: null,
        observes_edit_id: null,
        recorded_at: stamp(),
        decision: existing.status === 'rejected' ? 'rejected' : 'registered',
        rejection_reason: existing.rejection_reason,
      });
      const result: RegisterResult = { digest, status: existing.status, reason: existing.rejection_reason, sim };
      registerKeys.set(parsedDraft.idempotency_key, { intent, result });
      return clone(result);
    }
    const measured = measure(components);
    const reason = componentProblem(measured, changed)
      ?? (parsedDraft.author_role === evaluatorRole ? 'author_is_evaluator' : null)
      ?? (artifact.parent_active_digest !== activeDigest ? 'parent_not_active' : null);
    const stored = remember({
      contract: 'workroom.harness-candidate.v1',
      digest,
      ...artifact,
      components: measured,
      problem_group_id: parsedDraft.problem_group_id,
      problem_description: parsedDraft.problem_description,
      rationale: parsedDraft.rationale,
      predicted_outcome: parsedDraft.predicted_outcome,
      status: reason === null ? 'registered' : 'rejected',
      rejection_reason: reason,
    });
    const sim = appendSim({
      contract: 'workroom.sim-record.v1',
      edit_id: nextId(),
      problem_group_id: stored.problem_group_id,
      problem_description: stored.problem_description,
      candidate_bundle_hash: stored.digest,
      base_bundle_hash: activeDigest,
      changed_component: stored.changed_component,
      rationale: stored.rationale,
      predicted_outcome: stored.predicted_outcome,
      observed_outcome: null,
      observes_edit_id: null,
      recorded_at: stamp(),
      decision: stored.status === 'rejected' ? 'rejected' : 'registered',
      rejection_reason: reason,
    });
    const result: RegisterResult = { digest, status: stored.status, reason, sim };
    registerKeys.set(parsedDraft.idempotency_key, { intent, result });
    return clone(result);
  };

  const recordObservedOutcome = (editId: string, outcome: string, idempotencyKey: string): SimRecord => {
    const parsedOutcome = z.string().min(1).max(500).parse(outcome);
    const parsedKey = z.string().min(1).max(128).parse(idempotencyKey);
    const keyed = observationKeys.get(parsedKey);
    if (keyed) {
      if (keyed.observes_edit_id === editId && keyed.observed_outcome === parsedOutcome) return clone(keyed);
      throw new HarnessRegistryError('idempotency_conflict');
    }
    const existing = observedEdits.get(editId);
    if (existing) {
      if (existing.observed_outcome === parsedOutcome) return clone(existing);
      throw new HarnessRegistryError('observed_outcome_conflict');
    }
    const original = sims.find(record => record.edit_id === editId && record.observes_edit_id === null);
    if (original === undefined) throw new HarnessRegistryError('sim_edit_not_found');
    const observed = appendSim({
      contract: 'workroom.sim-record.v1',
      edit_id: nextId(),
      problem_group_id: original.problem_group_id,
      problem_description: original.problem_description,
      candidate_bundle_hash: original.candidate_bundle_hash,
      base_bundle_hash: original.base_bundle_hash,
      changed_component: original.changed_component,
      rationale: original.rationale,
      predicted_outcome: original.predicted_outcome,
      observed_outcome: parsedOutcome,
      observes_edit_id: original.edit_id,
      recorded_at: stamp(),
      decision: 'observed',
      rejection_reason: null,
    });
    observedEdits.set(editId, observed);
    observationKeys.set(parsedKey, observed);
    return clone(observed);
  };

  const assess = (request: z.infer<typeof promotionSchema>, candidate: StoredCandidate, active: StoredCandidate): string | null => {
    const arms = [request.validation, request.confirmation.active, request.confirmation.strong_baseline, request.confirmation.candidate];
    if (arms.some(arm => arm.self_report) || arms.some(arm => arm.author_role === arm.reviewer_role)) return 'self_report';
    if (arms.some(arm => arm.author_role === evaluatorRole)) return 'author_is_evaluator';
    if (arms.some(arm => arm.reviewer_role !== evaluatorRole)) return 'reviewer_not_evaluator';
    if (request.frozen_evaluator_digest !== evaluatorDigest || arms.some(arm => arm.evaluator_digest !== evaluatorDigest)) {
      return 'evaluator_not_frozen';
    }
    if (new Set(arms.map(arm => budgetKey(arm.budget))).size !== 1) return 'budget_mismatch';
    const confirmationInputs = [
      request.confirmation.active.input_digest,
      request.confirmation.strong_baseline.input_digest,
      request.confirmation.candidate.input_digest,
    ];
    if (new Set(confirmationInputs).size !== 1) return 'input_mismatch';
    const sharedInput = confirmationInputs[0];
    if (request.validation.split !== 'validation'
      || request.confirmation.active.split !== 'confirmation'
      || request.confirmation.strong_baseline.split !== 'confirmation'
      || request.confirmation.candidate.split !== 'confirmation'
      || sharedInput === undefined
      || request.validation.input_digest === sharedInput) return 'not_held_out';
    const challenger = request.confirmation.candidate;
    if (request.validation.candidate_digest !== candidate.digest || request.validation.author_role !== candidate.author_role
      || challenger.candidate_digest !== candidate.digest || challenger.author_role !== candidate.author_role
      || request.confirmation.active.candidate_digest !== active.digest || request.confirmation.active.author_role !== active.author_role
      || request.confirmation.strong_baseline.candidate_digest !== strongBaselineDigest) return 'comparison_binding_mismatch';
    if (candidate.parent_active_digest !== active.digest) return 'parent_not_active';
    if (challenger.verified !== challenger.tasks) return 'incomplete_verification';
    const againstStrong = compareScore(challenger, request.confirmation.strong_baseline);
    const againstActive = compareScore(challenger, request.confirmation.active);
    if (againstStrong === 0) return 'tie_with_strong_baseline';
    if (againstStrong > 0) return 'no_gain_over_strong_baseline';
    if (againstActive >= 0) return 'no_gain_over_active';
    return null;
  };

  const promote = (request: unknown): PromotionResult => {
    const parsedRequest = promotionSchema.parse(request);
    const intent = digestOf(parsedRequest);
    const prior = promotionKeys.get(parsedRequest.idempotency_key);
    if (prior) {
      if (prior.intent !== intent) throw new HarnessRegistryError('idempotency_conflict');
      return clone(prior.result);
    }
    const candidate = byDigest.get(parsedRequest.candidate_digest);
    if (candidate === undefined || candidate.status !== 'registered') {
      const result = refused('candidate_not_registered');
      promotionKeys.set(parsedRequest.idempotency_key, { intent, result });
      return clone(result);
    }
    if (candidate.digest === activeDigest) {
      const result = refused('already_active');
      promotionKeys.set(parsedRequest.idempotency_key, { intent, result });
      return clone(result);
    }
    const active = mustGet(activeDigest);
    const problem = assess(parsedRequest, candidate, active);
    if (problem !== null) {
      const staleVersion = parsedRequest.expected_revision !== revision
        && (problem === 'comparison_binding_mismatch' || problem === 'parent_not_active');
      const result = refused(staleVersion ? 'cas_conflict' : problem);
      promotionKeys.set(parsedRequest.idempotency_key, { intent, result });
      return clone(result);
    }
    if (parsedRequest.expected_revision !== revision) {
      const result = refused('cas_conflict');
      promotionKeys.set(parsedRequest.idempotency_key, { intent, result });
      return clone(result);
    }
    const previous = activeDigest;
    activeDigest = candidate.digest;
    revision += 1;
    const sim = appendSim({
      contract: 'workroom.sim-record.v1',
      edit_id: nextId(),
      problem_group_id: candidate.problem_group_id,
      problem_description: candidate.problem_description,
      candidate_bundle_hash: candidate.digest,
      base_bundle_hash: previous,
      changed_component: candidate.changed_component,
      rationale: candidate.rationale,
      predicted_outcome: candidate.predicted_outcome,
      observed_outcome: null,
      observes_edit_id: null,
      recorded_at: stamp(),
      decision: 'promoted',
      rejection_reason: null,
    });
    const result: PromotionResult = {
      promotion_eligible: true,
      promoted: true,
      active_digest: activeDigest,
      revision,
      reason: 'promoted',
      sim,
    };
    promotionKeys.set(parsedRequest.idempotency_key, { intent, result });
    return clone(result);
  };

  const championForNewRun = (): Champion => {
    const current = mustGet(activeDigest);
    return clone({ digest: activeDigest, revision, bundle_sha256: current.bundle_sha256, model: current.model });
  };
  const pinIdentity = (pin: Pick<RunPin, 'run_id' | 'active_digest' | 'revision' | 'bundle_sha256' | 'model' | 'binding_sha256'>) =>
    JSON.stringify({
      run_id: pin.run_id,
      active_digest: pin.active_digest,
      revision: pin.revision,
      bundle_sha256: pin.bundle_sha256,
      model: pin.model,
      binding_sha256: pin.binding_sha256,
    });
  const pinRun = (request: unknown): RunPin => {
    const parsedPin = pinSchema.parse(request);
    const keyedRun = pinKeys.get(parsedPin.idempotency_key);
    if (keyedRun !== undefined && keyedRun !== parsedPin.run_id) throw new HarnessRegistryError('idempotency_conflict');
    const current = mustGet(activeDigest);
    const identity = {
      run_id: parsedPin.run_id,
      active_digest: activeDigest,
      revision,
      bundle_sha256: current.bundle_sha256,
      model: current.model,
      binding_sha256: parsedPin.binding_sha256,
    };
    const stored = pins.get(parsedPin.run_id);
    if (stored) {
      if (pinIdentity(stored) === pinIdentity(identity)) return clone(stored);
      throw new HarnessRegistryError('run_pin_immutable');
    }
    const pin: RunPin = { contract: 'workroom.harness-run-pin.v1', ...identity, recorded_at: stamp() };
    const frozen = deepFreeze(pin);
    pins.set(parsedPin.run_id, frozen);
    pinKeys.set(parsedPin.idempotency_key, parsedPin.run_id);
    return clone(frozen);
  };

  return {
    get activeDigest() { return activeDigest; },
    get revision() { return revision; },
    evaluatorDigest,
    strongBaselineDigest,
    candidate(digest: string) {
      const found = byDigest.get(digest);
      return found === undefined ? undefined : clone(found);
    },
    candidates() { return order.flatMap(digest => { const found = byDigest.get(digest); return found === undefined ? [] : [clone(found)]; }); },
    simRecords() { return sims.map(record => clone(record)); },
    register,
    recordObservedOutcome,
    promote,
    pinRun,
    runPin(runId: string) {
      const found = pins.get(runId);
      return found === undefined ? undefined : clone(found);
    },
    championForNewRun,
  };
}
