import { z } from 'zod';
import { harnessAdmissionSchema, harnessProposalSchema, HarnessHold, type HarnessAdmission, type HarnessProposal } from './harness-contract.ts';
import type { NativeTask } from './native-contract.ts';

/**
 * Observation vocabulary for the rule controller.
 * Unify with scripts/orch/failure-class.ts when that module lands.
 * This unit does not create or import that file.
 */
export const LOCAL_FAILURE_CLASSES = [
  'knowledge_gap',
  'missing_tool',
  'wrong_representation',
  'insufficient_compute',
  'bad_procedure',
  'invalid_evidence',
  'ambiguous_goal',
] as const;
export type LocalFailureClass = (typeof LOCAL_FAILURE_CLASSES)[number];

/** Same class at least twice. One failure, or two different classes, does not switch. */
export const REPEATED_FAILURE_THRESHOLD = 2;

const sha = z.string().regex(/^[a-f0-9]{64}$/);
const failureSchema = z.object({
  class: z.enum(LOCAL_FAILURE_CLASSES),
  count: z.number().int().nonnegative().refine(Number.isSafeInteger),
}).strict();
const observationSchema = z.object({
  task_id: z.string().min(1).max(128),
  difficulty: z.enum(['easy', 'hard']),
  schema_mismatch: z.boolean(),
  failures: z.array(failureSchema).max(20),
  current_model: z.string().min(1).max(128).optional(),
  current_bundle_sha256: sha.optional(),
  requested_fan_out: z.number().int().nonnegative().max(20),
}).strict();
export type HarnessObservation = z.infer<typeof observationSchema>;

type HoldCode =
  | 'schema_mismatch'
  | 'no_admitted_alternative'
  | 'harness_memory_scope_mismatch'
  | 'harness_context_exceeds_bound'
  | 'harness_task_binding_mismatch'
  | 'harness_proposal_not_admitted';

interface FanOut {
  fan_out: 0;
  requested_fan_out: number;
  fan_out_suppressed: boolean;
}

export interface ControllerProposal extends FanOut {
  disposition: 'propose';
  proposal: HarnessProposal;
  switched: 'none' | 'model' | 'bundle';
  rationale: string;
}
export interface ControllerHold extends FanOut {
  disposition: 'hold';
  code: HoldCode;
  rationale: string;
}
export type ControllerDecision = ControllerProposal | ControllerHold;

function hold(code: HoldCode, requested: number, rationale: string = code): ControllerHold {
  return {
    disposition: 'hold',
    code,
    rationale,
    fan_out: 0,
    requested_fan_out: requested,
    fan_out_suppressed: requested > 0,
  };
}

function repeatedClass(failures: readonly { class: LocalFailureClass; count: number }[]): LocalFailureClass | null {
  const hits = failures.filter(failure => failure.count >= REPEATED_FAILURE_THRESHOLD);
  hits.sort((left, right) => right.count - left.count || left.class.localeCompare(right.class));
  return hits[0]?.class ?? null;
}

/**
 * Baseline rules only. Learned value-of-information, routers and fan-out policies
 * are out of scope. A proposal is always a single admitted model and bundle.
 */
export function decideHarnessControl(observation: unknown, admission: unknown, memory: unknown): ControllerDecision {
  const observed = observationSchema.parse(observation);
  const admitted = harnessAdmissionSchema.parse(admission);
  const requested = observed.requested_fan_out;
  if (observed.schema_mismatch) return hold('schema_mismatch', requested);
  if (observed.task_id !== admitted.task_id) return hold('harness_task_binding_mismatch', requested);

  const models = admitted.models;
  const bundles = admitted.bundles;
  const firstModel = models[0];
  const firstBundle = bundles[0];
  if (firstModel === undefined || firstBundle === undefined) return hold('harness_proposal_not_admitted', requested);
  const currentModel = observed.current_model !== undefined && models.includes(observed.current_model)
    ? observed.current_model
    : firstModel;
  const namedBundle = observed.current_bundle_sha256 === undefined
    ? undefined
    : bundles.find(bundle => bundle.bundle_sha256 === observed.current_bundle_sha256);
  const currentBundle = namedBundle ?? firstBundle;

  let model = currentModel;
  let bundle = currentBundle;
  let switched: 'none' | 'model' | 'bundle' = 'none';
  const failure = repeatedClass(observed.failures);
  if (failure !== null) {
    const alternateModel = models.find(candidate => candidate !== model);
    const alternateBundle = bundles.find(candidate => candidate.bundle_sha256 !== bundle.bundle_sha256);
    if (alternateModel !== undefined) {
      model = alternateModel;
      switched = 'model';
    } else if (alternateBundle !== undefined) {
      bundle = alternateBundle;
      switched = 'bundle';
    } else {
      return hold('no_admitted_alternative', requested, `no_admitted_alternative:${failure}`);
    }
  }

  const proposal = harnessProposalSchema.parse({ bundle_sha256: bundle.bundle_sha256, model, memory });
  if (proposal.memory.task_family !== admitted.task_family
    || (proposal.memory.visibility === 'project' && proposal.memory.project !== admitted.project)
    || (proposal.memory.visibility === 'shared' && !admitted.allow_shared_memory)) {
    return hold('harness_memory_scope_mismatch', requested);
  }
  if (Buffer.byteLength(JSON.stringify(proposal.memory), 'utf8') > admitted.max_context_bytes) {
    return hold('harness_context_exceeds_bound', requested);
  }
  if (!models.includes(proposal.model) || !bundles.some(item => item.bundle_sha256 === proposal.bundle_sha256)) {
    return hold('harness_proposal_not_admitted', requested);
  }

  const rationale = failure !== null && switched !== 'none'
    ? `repeated_failure_switch_${switched}:${failure}`
    : observed.difficulty === 'easy'
      ? 'easy_task_no_fan_out'
      : 'baseline_single_path';
  return {
    disposition: 'propose',
    proposal,
    switched,
    rationale,
    fan_out: 0,
    requested_fan_out: requested,
    fan_out_suppressed: requested > 0,
  };
}

/** Selector for createApprovedHarnessHook. A hold becomes HarnessHold before a binding exists. */
export function controlSelect(observation: unknown, memory: unknown) {
  return async (task: NativeTask, admission: HarnessAdmission, signal?: AbortSignal): Promise<HarnessProposal> => {
    signal?.throwIfAborted();
    const decision = decideHarnessControl(observation, admission, memory);
    if (decision.disposition === 'hold') throw new HarnessHold(decision.code);
    if (task.id !== admission.task_id) throw new HarnessHold('harness_task_binding_mismatch');
    return decision.proposal;
  };
}
