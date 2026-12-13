import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { digest, runDriver, type DriverIO, type DriverJournal, type Envelope } from '../scripts/orch/driver.ts';
import { createApprovedHarnessHook, harnessAdmissionSchema, validateHarnessBytes, HarnessHold, type HarnessAdmission, type HarnessProposal } from '../scripts/orch/harness-contract.ts';
import { nativeTaskDigest, type NativeTask } from '../scripts/orch/native-contract.ts';
import { controlSelect, decideHarnessControl, LOCAL_FAILURE_CLASSES, type ControllerDecision } from '../scripts/orch/harness-controller.ts';
import { FAILURE_CLASSES } from '../scripts/orch/failure-class.ts';
import { componentTokenCount, createHarnessRegistry, type EvaluationArm, type HarnessRegistry } from '../scripts/orch/harness-registry.ts';

const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const ENDPOINT = digest('https://harness.synthetic.invalid');
const CLOCK = 1_700_000_000_000;
const ok = (data: unknown): Envelope => ({ ok: true, data });

function admission(overrides: Partial<HarnessAdmission> = {}): HarnessAdmission {
  return {
    contract: 'workroom.harness-admission.v1',
    approval_ref: 'synthetic-owner-contract',
    principal_id: 'agent:test',
    task_id: 'harness-task',
    task_spec_sha256: sha('task-spec'),
    project: 'workroom',
    task_family: 'graph',
    bundles: [
      { bundle_sha256: sha('bundle-a'), interpreter_sha256: sha('interpreter'), tool_catalog_sha256: sha('tools') },
      { bundle_sha256: sha('bundle-b'), interpreter_sha256: sha('interpreter'), tool_catalog_sha256: sha('tools') },
    ],
    models: ['model-a', 'model-b'],
    max_tokens: 128,
    max_context_bytes: 3000,
    allow_shared_memory: false,
    ...overrides,
  };
}

function memory(items: unknown[] = [{ procedure: 'check schema', authority: 'reference_data' }]) {
  return {
    project: 'workroom',
    task_family: 'graph',
    visibility: 'project' as const,
    retrieval_receipt_sha256: sha('retrieval'),
    items,
  };
}

function observation(overrides: Record<string, unknown> = {}) {
  return {
    task_id: 'harness-task',
    difficulty: 'hard',
    schema_mismatch: false,
    failures: [],
    current_model: 'model-a',
    current_bundle_sha256: sha('bundle-a'),
    requested_fan_out: 0,
    ...overrides,
  };
}

function proposed(decision: ControllerDecision): HarnessProposal {
  assert.equal(decision.disposition, 'propose');
  if (decision.disposition !== 'propose') throw new Error('expected a proposal');
  return decision.proposal;
}

function fixture() {
  let journal: DriverJournal | null = null;
  let serial = 0;
  let starts = 0;
  let currentSubmission: Record<string, unknown> | null = null;
  const prompts: string[] = [];
  const task = {
    id: 'harness-task', room_id: 'room_main', goal: 'Use the verified procedure', owner_id: null,
    dependencies: [], input_versions: [], done_conditions: ['Return a checked result'], state: 'in_progress', version: 1,
    current_submission_id: null as string | null,
  };
  const bundle = () => ({
    task: structuredClone(task),
    lease: { task_id: task.id, holder_id: 'agent:test', lease_epoch: 1, expires_at_ms: CLOCK + 60_000 },
    server_time_ms: CLOCK, lease_active: true, submission: currentSubmission,
  });
  const payload = { sections: {}, pin_table: [] };
  const context = {
    ...payload, used_chars: 0, manifest: {
      version: 1, room: 'room_main', payload_sha256: digest(JSON.stringify(payload)),
      payload_utf8_bytes: Buffer.byteLength(JSON.stringify(payload)),
    },
  };
  for (let i = 0; i < 5; i++) context.used_chars = JSON.stringify(context).length;
  const io: DriverIO = {
    uuid: () => `harness-${++serial}`,
    now: () => CLOCK,
    load: async () => structuredClone(journal),
    save: async value => { journal = structuredClone(value); },
    mcp: async name => {
      if (name === 'workroom_task_claim_next') return ok(bundle());
      if (name === 'workroom_context_pack') return ok(context);
      throw new Error(`unexpected MCP ${name}`);
    },
    rest: async (method, path, raw) => {
      if (path === '/api/v1/me') return ok({ principal_id: 'agent:test', room_id: 'room_main', can_post: true });
      if (path === '/v1/intent') return ok({ v: 1 });
      if (path.endsWith('/renew')) { task.version++; return ok(bundle()); }
      if (method === 'GET' && path.endsWith('/tasks/harness-task')) return ok(bundle());
      if (path.endsWith('/execution-runs')) {
        starts++;
        const body = raw as { prompt: string; run_id: string; attempt_id: string };
        prompts.push(body.prompt);
        return ok({
          state: 'settled', disposition: 'PASS', artifact_id: 'harness-artifact',
          run_id: body.run_id, attempt_id: body.attempt_id, generation_id: 'synthetic-generation',
        });
      }
      if (path.includes('/messages/harness-artifact/history')) return ok({
        message_id: 'harness-artifact', revisions: [
          { version: 1, room_id: 'room_main', actor_id: 'agent:test', text: 'checked synthetic result' },
        ],
      });
      if (path.endsWith('/submit')) {
        const body = raw as { artifact_message_id: string; artifact_revision: number; lease_epoch: number };
        currentSubmission = {
          id: 'submission-1', task_id: task.id, actor_id: 'agent:test',
          lease_epoch: body.lease_epoch, artifact_message_id: body.artifact_message_id,
          artifact_revision: body.artifact_revision, disposition: 'review',
        };
        task.current_submission_id = 'submission-1';
        task.state = 'review';
        return ok({ submitted: currentSubmission });
      }
      throw new Error(`unexpected REST ${method} ${path}`);
    },
  };
  return {
    io, task, prompts,
    get starts() { return starts; },
    get journal() { return journal; },
  };
}

function driverAdmission(task: NativeTask, models: string[] = ['model-a', 'model-b']): HarnessAdmission {
  return admission({
    task_id: task.id,
    task_spec_sha256: nativeTaskDigest(task),
    models,
  });
}

test('controller proposals stay inside the parsed admission', () => {
  const admitted = admission();
  const parsed = harnessAdmissionSchema.parse(admitted);
  const outside = decideHarnessControl(observation({ current_model: 'not-admitted', current_bundle_sha256: sha('not-a-bundle') }), admitted, memory());
  const proposal = proposed(outside);
  assert.equal(parsed.models.includes(proposal.model), true);
  assert.equal(parsed.bundles.some(bundle => bundle.bundle_sha256 === proposal.bundle_sha256), true);
  assert.equal(proposal.model, 'model-a');
  assert.equal(proposal.bundle_sha256, sha('bundle-a'));
  assert.throws(() => decideHarnessControl(observation(), { ...admitted, models: ['model-a', 'model-a'] }, memory()));
});

test('repeated failure of one class switches model or bundle inside admission', () => {
  const stayed = decideHarnessControl(observation({
    failures: [{ class: 'bad_procedure', count: 1 }, { class: 'knowledge_gap', count: 1 }],
  }), admission(), memory());
  assert.equal(proposed(stayed).model, 'model-a');
  assert.equal(stayed.disposition === 'propose' && stayed.switched, 'none');

  const switched = decideHarnessControl(observation({
    failures: [{ class: 'knowledge_gap', count: 2 }, { class: 'bad_procedure', count: 3 }],
  }), admission(), memory());
  const proposal = proposed(switched);
  assert.equal(proposal.model, 'model-b');
  assert.equal(proposal.bundle_sha256, sha('bundle-a'));
  assert.equal(switched.disposition === 'propose' && switched.switched, 'model');
  assert.equal(switched.disposition === 'propose' && switched.rationale, 'repeated_failure_switch_model:bad_procedure');
  assert.equal(harnessAdmissionSchema.parse(admission()).models.includes(proposal.model), true);

  const bundleSwitch = decideHarnessControl(observation({
    failures: [{ class: 'insufficient_compute', count: 2 }],
  }), admission({ models: ['model-a'] }), memory());
  assert.equal(proposed(bundleSwitch).model, 'model-a');
  assert.equal(proposed(bundleSwitch).bundle_sha256, sha('bundle-b'));
  assert.equal(bundleSwitch.disposition === 'propose' && bundleSwitch.switched, 'bundle');

  const only = admission({
    models: ['model-a'],
    bundles: [{ bundle_sha256: sha('bundle-a'), interpreter_sha256: sha('interpreter'), tool_catalog_sha256: sha('tools') }],
  });
  const held = decideHarnessControl(observation({ failures: [{ class: 'bad_procedure', count: 2 }] }), only, memory());
  assert.equal(held.disposition, 'hold');
  assert.equal(held.disposition === 'hold' && held.code, 'no_admitted_alternative');
  assert.equal(held.fan_out, 0);
});

test('schema mismatch holds and an easy task does not fan out', () => {
  const held = decideHarnessControl(observation({
    difficulty: 'easy',
    schema_mismatch: true,
    requested_fan_out: 5,
    failures: [{ class: 'bad_procedure', count: 4 }],
  }), admission(), memory());
  assert.equal(held.disposition, 'hold');
  assert.equal(held.disposition === 'hold' && held.code, 'schema_mismatch');
  assert.equal(held.fan_out, 0);
  assert.equal('proposal' in held, false);

  const easy = decideHarnessControl(observation({ difficulty: 'easy', requested_fan_out: 4 }), admission(), memory());
  assert.equal(easy.fan_out, 0);
  assert.equal(easy.disposition === 'propose' && easy.fan_out_suppressed, true);
  assert.equal(easy.disposition === 'propose' && easy.rationale, 'easy_task_no_fan_out');
  assert.equal(proposed(easy).model, 'model-a');

  const easySwitch = decideHarnessControl(observation({
    difficulty: 'easy',
    requested_fan_out: 4,
    failures: [{ class: 'missing_tool', count: 2 }],
  }), admission(), memory());
  assert.equal(easySwitch.fan_out, 0);
  assert.equal(proposed(easySwitch).model, 'model-b');
  assert.equal(easySwitch.disposition === 'propose' && easySwitch.switched, 'model');
});

test('oversized retrieved context is held before a proposal is returned', () => {
  const held = decideHarnessControl(observation(), admission({ max_context_bytes: 180 }), memory(['x'.repeat(80)]));
  assert.equal(held.disposition, 'hold');
  assert.equal(held.disposition === 'hold' && held.code, 'harness_context_exceeds_bound');
});

test('schema mismatch and out-of-admission proposals hold before execution dispatch', async () => {
  const mismatched = fixture();
  const admitted = driverAdmission(mismatched.task);
  const mismatchHook = createApprovedHarnessHook(
    async () => admitted,
    controlSelect(observation({ schema_mismatch: true, failures: [{ class: 'bad_procedure', count: 4 }], requested_fan_out: 5 }), memory()),
  );
  const mismatch = await runDriver({ execute: true, endpoint_sha256: ENDPOINT }, { ...mismatched.io, harness: mismatchHook });
  assert.equal(mismatch.disposition, 'HOLD');
  assert.equal(mismatch.reason, 'schema_mismatch');
  assert.equal(mismatched.starts, 0);

  const outside = fixture();
  const outsideAdmission = driverAdmission(outside.task);
  const parsed = harnessAdmissionSchema.parse(outsideAdmission);
  const good = proposed(decideHarnessControl(observation(), outsideAdmission, memory()));
  assert.equal(parsed.models.includes('not-admitted'), false);
  const outsideHook = createApprovedHarnessHook(async () => outsideAdmission, async () => ({ ...good, model: 'not-admitted' }));
  const rejected = await runDriver({ execute: true, endpoint_sha256: ENDPOINT }, { ...outside.io, harness: outsideHook });
  assert.equal(rejected.disposition, 'HOLD');
  assert.equal(rejected.reason, 'harness_proposal_not_admitted');
  assert.equal(outside.starts, 0);
});

test('repeated-failure switch is the proposal the approved hook pins', async () => {
  const f = fixture();
  const admitted = driverAdmission(f.task);
  const harness = createApprovedHarnessHook(
    async () => admitted,
    controlSelect(observation({ failures: [{ class: 'bad_procedure', count: 2 }] }), memory()),
  );
  const result = await runDriver({ execute: true, endpoint_sha256: ENDPOINT }, { ...f.io, harness });
  assert.equal(result.disposition, 'AWAITING_REVIEW');
  assert.equal(f.starts, 1);
  const attempt = f.journal?.attempts[0];
  assert.ok(attempt);
  assert.equal(attempt.envelope?.model, 'model-b');
  assert.equal(validateHarnessBytes(attempt.harness_binding).bundle_sha256, sha('bundle-a'));
});

test('a control hold thrown by the selector is a HarnessHold', async () => {
  const task: NativeTask = {
    id: 'harness-task', goal: 'Use the verified procedure', owner_id: null,
    dependencies: [], input_versions: [], done_conditions: ['Return a checked result'],
  };
  const admitted = admission({ task_id: task.id, task_spec_sha256: nativeTaskDigest(task) });
  const harness = createApprovedHarnessHook(
    async () => admitted,
    controlSelect(observation({ schema_mismatch: true }), memory()),
  );
  await assert.rejects(harness.prepare(task, 'agent:test'), (error: unknown) => {
    assert.ok(error instanceof HarnessHold);
    assert.equal(error.code, 'schema_mismatch');
    return true;
  });
});

interface Campaign {
  registry: HarnessRegistry;
  activeDigest: string;
  candidateDigest: string;
  confirmationBudget: EvaluationArm['budget'];
  confirmationInput: string;
  validationInput: string;
}

function registryClock() {
  let tick = 0;
  let n = 0;
  return { now: () => `T${tick++}`, uuid: () => `id-${++n}` };
}

function openRegistry(tokens?: { count(text: string): number }) {
  const clock = registryClock();
  const registry = createHarnessRegistry({
    evaluator_digest: sha('evaluator-v1'),
    evaluator_role: 'independent_evaluator',
    strong_baseline_digest: sha('strong-dijkstra'),
    component_budgets: { prompt: 16, procedure: 16, lesson: 8 },
    active: {
      author_role: 'baseline_maintainer',
      components: [
        { name: 'prompt', text: 'base prompt' },
        { name: 'procedure', text: 'base procedure' },
      ],
      model: 'model-a',
      bundle_sha256: sha('bundle-a'),
    },
    now: clock.now,
    uuid: clock.uuid,
    ...(tokens ? { tokens } : {}),
  });
  return registry;
}

function candidateDraft(registry: HarnessRegistry, text = 'tuned prompt', key = 'register-candidate-1') {
  return {
    idempotency_key: key,
    author_role: 'candidate_author',
    parent_active_digest: registry.activeDigest,
    changed_component: 'prompt',
    components: [
      { name: 'prompt', text },
      { name: 'procedure', text: 'base procedure' },
    ],
    model: 'model-b',
    bundle_sha256: sha('bundle-b'),
    problem_group_id: 'repeated-bad-procedure',
    problem_description: 'The same procedure fails twice on this family.',
    rationale: 'Swap the prompt component within the admitted surface.',
    predicted_outcome: 'Fewer work units on held-out confirmation.',
  };
}

function campaign(): Campaign {
  const registry = openRegistry({ count: text => text.length });
  const activeDigest = registry.activeDigest;
  const registered = registry.register(candidateDraft(registry));
  assert.equal(registered.status, 'registered');
  assert.equal(registered.reason, null);
  return {
    registry,
    activeDigest,
    candidateDigest: registered.digest,
    confirmationBudget: { max_tokens: 128, max_cases: 4, seed: 20261125 },
    confirmationInput: sha('confirmation-corpus'),
    validationInput: sha('validation-corpus'),
  };
}

function arm(campaignRun: Campaign, overrides: Partial<EvaluationArm> & Pick<EvaluationArm, 'split' | 'candidate_digest' | 'author_role' | 'input_digest'>): EvaluationArm {
  return {
    evaluator_digest: sha('evaluator-v1'),
    reviewer_role: 'independent_evaluator',
    self_report: false,
    budget: campaignRun.confirmationBudget,
    verified: 4,
    tasks: 4,
    work_units: 40,
    boundary_calls: 2,
    ...overrides,
  };
}

function promotionRequest(campaignRun: Campaign, candidateWork: number, overrides: Record<string, unknown> = {}) {
  const active = arm(campaignRun, {
    split: 'confirmation', candidate_digest: campaignRun.activeDigest, author_role: 'baseline_maintainer',
    input_digest: campaignRun.confirmationInput, work_units: 100,
  });
  const strong = arm(campaignRun, {
    split: 'confirmation', candidate_digest: sha('strong-dijkstra'), author_role: 'baseline_maintainer',
    input_digest: campaignRun.confirmationInput, work_units: 40,
  });
  const candidate = arm(campaignRun, {
    split: 'confirmation', candidate_digest: campaignRun.candidateDigest, author_role: 'candidate_author',
    input_digest: campaignRun.confirmationInput, work_units: candidateWork,
  });
  const validation = arm(campaignRun, {
    split: 'validation', candidate_digest: campaignRun.candidateDigest, author_role: 'candidate_author',
    input_digest: campaignRun.validationInput, work_units: candidateWork,
  });
  return {
    idempotency_key: 'promote-candidate-1',
    candidate_digest: campaignRun.candidateDigest,
    expected_revision: 0,
    frozen_evaluator_digest: sha('evaluator-v1'),
    validation,
    confirmation: { active, strong_baseline: strong, candidate },
    ...overrides,
  };
}

test('self-report and author-owned review never activate a candidate', () => {
  const selfReport = campaign();
  const before = selfReport.registry.championForNewRun();
  const reported = selfReport.registry.promote(promotionRequest(selfReport, 10, {
    confirmation: {
      active: arm(selfReport, {
        split: 'confirmation', candidate_digest: selfReport.activeDigest, author_role: 'baseline_maintainer',
        input_digest: selfReport.confirmationInput, work_units: 100,
      }),
      strong_baseline: arm(selfReport, {
        split: 'confirmation', candidate_digest: sha('strong-dijkstra'), author_role: 'baseline_maintainer',
        input_digest: selfReport.confirmationInput, work_units: 40,
      }),
      candidate: arm(selfReport, {
        split: 'confirmation', candidate_digest: selfReport.candidateDigest, author_role: 'candidate_author',
        input_digest: selfReport.confirmationInput, work_units: 10, self_report: true,
      }),
    },
  }));
  assert.equal(reported.promotion_eligible, false);
  assert.equal(reported.promoted, false);
  assert.equal(reported.reason, 'self_report');
  assert.deepEqual(selfReport.registry.championForNewRun(), before);

  const sameReviewer = campaign();
  const reviewed = sameReviewer.registry.promote(promotionRequest(sameReviewer, 10, {
    confirmation: {
      active: arm(sameReviewer, {
        split: 'confirmation', candidate_digest: sameReviewer.activeDigest, author_role: 'baseline_maintainer',
        input_digest: sameReviewer.confirmationInput, work_units: 100,
      }),
      strong_baseline: arm(sameReviewer, {
        split: 'confirmation', candidate_digest: sha('strong-dijkstra'), author_role: 'baseline_maintainer',
        input_digest: sameReviewer.confirmationInput, work_units: 40,
      }),
      candidate: arm(sameReviewer, {
        split: 'confirmation', candidate_digest: sameReviewer.candidateDigest, author_role: 'candidate_author',
        input_digest: sameReviewer.confirmationInput, work_units: 10, reviewer_role: 'candidate_author',
      }),
    },
  }));
  assert.equal(reviewed.promotion_eligible, false);
  assert.equal(reviewed.reason, 'self_report');
  assert.equal(sameReviewer.registry.activeDigest, sameReviewer.activeDigest);

  const authored = openRegistry({ count: text => text.length });
  const rejected = authored.register({ ...candidateDraft(authored), author_role: 'independent_evaluator', idempotency_key: 'register-evaluator-author' });
  assert.equal(rejected.status, 'rejected');
  assert.equal(rejected.reason, 'author_is_evaluator');
  assert.equal(authored.activeDigest === rejected.digest, false);
});

test('promotion requires a frozen evaluator, the same budget and held-out inputs, and a strict win', () => {
  const cases = [
    { name: 'evaluator', mutate: (request: ReturnType<typeof promotionRequest>) => { request.confirmation.candidate.evaluator_digest = sha('other-evaluator'); } },
    { name: 'budget', mutate: (request: ReturnType<typeof promotionRequest>) => { request.confirmation.candidate.budget = { max_tokens: 64, max_cases: 4, seed: 20261125 }; } },
    { name: 'inputs', mutate: (request: ReturnType<typeof promotionRequest>) => { request.confirmation.candidate.input_digest = sha('other-corpus'); } },
    { name: 'heldout', mutate: (request: ReturnType<typeof promotionRequest>) => { request.validation.input_digest = request.confirmation.candidate.input_digest; } },
    { name: 'incomplete', mutate: (request: ReturnType<typeof promotionRequest>) => { request.confirmation.candidate.verified = 3; } },
  ] as const;
  const reasons: Record<(typeof cases)[number]['name'], string> = {
    evaluator: 'evaluator_not_frozen',
    budget: 'budget_mismatch',
    inputs: 'input_mismatch',
    heldout: 'not_held_out',
    incomplete: 'incomplete_verification',
  };
  for (const item of cases) {
    const run = campaign();
    const before = run.registry.championForNewRun();
    const request = promotionRequest(run, 10);
    item.mutate(request);
    const result = run.registry.promote(request);
    assert.equal(result.promotion_eligible, false, item.name);
    assert.equal(result.promoted, false, item.name);
    assert.equal(result.reason, reasons[item.name], item.name);
    assert.deepEqual(run.registry.championForNewRun(), before, item.name);
  }

  const tied = campaign();
  const tieBefore = tied.registry.championForNewRun();
  const tie = tied.registry.promote(promotionRequest(tied, 40));
  assert.equal(tie.promotion_eligible, false);
  assert.equal(tie.promoted, false);
  assert.equal(tie.reason, 'tie_with_strong_baseline');
  assert.deepEqual(tied.registry.championForNewRun(), tieBefore);

  const lost = campaign();
  const loss = lost.registry.promote(promotionRequest(lost, 50));
  assert.equal(loss.promotion_eligible, false);
  assert.equal(loss.reason, 'no_gain_over_strong_baseline');
  assert.equal(lost.registry.revision, 0);
});

test('a strict held-out win promotes once and a stale revision does not', () => {
  const run = campaign();
  const stale = run.registry.promote(promotionRequest(run, 10, { expected_revision: 4, idempotency_key: 'promote-stale' }));
  assert.equal(stale.promotion_eligible, false);
  assert.equal(stale.promoted, false);
  assert.equal(stale.reason, 'cas_conflict');
  assert.equal(run.registry.revision, 0);
  assert.equal(run.registry.activeDigest, run.activeDigest);

  const promoted = run.registry.promote(promotionRequest(run, 10));
  assert.equal(promoted.promotion_eligible, true);
  assert.equal(promoted.promoted, true);
  assert.equal(promoted.reason, 'promoted');
  assert.equal(promoted.revision, 1);
  assert.equal(run.registry.activeDigest, run.candidateDigest);
  assert.equal(run.registry.championForNewRun().model, 'model-b');
  assert.equal(run.registry.championForNewRun().bundle_sha256, sha('bundle-b'));
  const replay = run.registry.promote(promotionRequest(run, 10));
  assert.equal(replay.promoted, true);
  assert.equal(run.registry.revision, 1);
  assert.equal(run.registry.simRecords().filter(record => record.decision === 'promoted').length, 1);

  const rival = run.registry.register({
    ...candidateDraft(run.registry, 'rival prompt', 'register-rival'),
    parent_active_digest: run.activeDigest,
  });
  assert.equal(rival.status, 'rejected');
  assert.equal(rival.reason, 'parent_not_active');
  const rivalPromotion = run.registry.promote({
    ...promotionRequest(run, 5),
    idempotency_key: 'promote-rival',
    candidate_digest: rival.digest,
    expected_revision: 0,
  });
  assert.equal(rivalPromotion.promoted, false);
  assert.equal(run.registry.activeDigest, run.candidateDigest);
  assert.equal(run.registry.revision, 1);
});

test('two registered challengers keep the first champion when the second revision is stale', () => {
  const registry = openRegistry({ count: text => text.length });
  const first = registry.register(candidateDraft(registry, 'first prompt', 'register-first'));
  const second = registry.register(candidateDraft(registry, 'second prompt', 'register-second'));
  assert.equal(first.status, 'registered');
  assert.equal(second.status, 'registered');
  const local: Campaign = {
    registry,
    activeDigest: registry.activeDigest,
    candidateDigest: first.digest,
    confirmationBudget: { max_tokens: 128, max_cases: 4, seed: 20261125 },
    confirmationInput: sha('confirmation-corpus'),
    validationInput: sha('validation-corpus'),
  };
  const winner = registry.promote(promotionRequest(local, 10, { idempotency_key: 'promote-first' }));
  assert.equal(winner.promoted, true);
  const loserRequest = promotionRequest({ ...local, candidateDigest: second.digest }, 5, {
    idempotency_key: 'promote-second',
    candidate_digest: second.digest,
    expected_revision: 0,
  });
  const loser = registry.promote(loserRequest);
  assert.equal(loser.promoted, false);
  assert.equal(loser.promotion_eligible, false);
  assert.equal(loser.reason, 'cas_conflict');
  assert.equal(registry.activeDigest, first.digest);
  assert.equal(registry.revision, 1);
});

test('evaluator, rubric and fixture components are rejected and kept immutable', () => {
  for (const name of ['evaluator', 'rubric', 'fixtures', 'Evaluator']) {
    const registry = openRegistry({ count: text => text.length });
    const rejected = registry.register({
      ...candidateDraft(registry, 'tuned prompt', `register-${name}`),
      changed_component: name === 'Evaluator' ? 'prompt' : name,
      components: [
        { name: 'prompt', text: 'tuned prompt' },
        { name, text: 'grade yourself' },
      ],
    });
    assert.equal(rejected.status, 'rejected', name);
    assert.equal(rejected.reason, `protected_component:${name.toLowerCase()}`, name);
    const stored = registry.candidate(rejected.digest);
    assert.ok(stored);
    const protectedComponent = stored.components.find(component => component.name === name.toLowerCase());
    assert.ok(protectedComponent);
    assert.equal(protectedComponent.text, 'grade yourself');
    assert.throws(() => { protectedComponent.text = 'rewritten'; }, TypeError);
    assert.equal(registry.candidate(rejected.digest)?.components.find(component => component.name === name.toLowerCase())?.text, 'grade yourself');
    const retry = registry.register({
      ...candidateDraft(registry, 'tuned prompt', `register-${name}-again`),
      changed_component: name === 'Evaluator' ? 'prompt' : name,
      components: [
        { name: 'prompt', text: 'tuned prompt' },
        { name, text: 'grade yourself' },
      ],
      rationale: 'The protected component is still not editable.',
    });
    assert.equal(retry.status, 'rejected', name);
    assert.equal(retry.digest, rejected.digest, name);
    assert.notEqual(retry.sim.edit_id, rejected.sim.edit_id, name);
    assert.equal(registry.candidate(rejected.digest)?.components.find(component => component.name === name.toLowerCase())?.text, 'grade yourself');
    assert.equal(registry.candidates().filter(candidate => candidate.digest === rejected.digest).length, 1, name);
    assert.equal(registry.activeDigest === rejected.digest, false);
  }
});

test('per-component token budgets reject prompt bloat and retain the candidate', () => {
  assert.equal(componentTokenCount(''), 0);
  assert.equal(componentTokenCount('abcd'), 1);
  assert.equal(componentTokenCount('abcde'), 2);

  const registry = createHarnessRegistry({
    evaluator_digest: sha('evaluator-v1'),
    evaluator_role: 'independent_evaluator',
    strong_baseline_digest: sha('strong-dijkstra'),
    component_budgets: { prompt: 1, procedure: 4 },
    active: {
      author_role: 'baseline_maintainer',
      components: [
        { name: 'prompt', text: 'abcd' },
        { name: 'procedure', text: 'base' },
      ],
      model: 'model-a',
      bundle_sha256: sha('bundle-a'),
    },
    now: () => 'T0',
    uuid: () => 'id-1',
  });
  const rejected = registry.register({
    ...candidateDraft(registry, 'abcde', 'register-over'),
    components: [
      { name: 'prompt', text: 'abcde' },
      { name: 'procedure', text: 'base' },
    ],
  });
  assert.equal(rejected.status, 'rejected');
  assert.equal(rejected.reason, 'component_token_budget_exceeded:prompt');
  assert.equal(registry.candidate(rejected.digest)?.components.find(component => component.name === 'prompt')?.text, 'abcde');
  assert.equal(registry.candidates().some(candidate => candidate.digest === rejected.digest && candidate.status === 'rejected'), true);

  const duplicate = registry.register({
    ...candidateDraft(registry, 'abcd', 'register-duplicate'),
    components: [
      { name: 'prompt', text: 'abcd' },
      { name: 'prompt', text: 'abcd' },
    ],
  });
  assert.equal(duplicate.status, 'rejected');
  assert.equal(duplicate.reason, 'duplicate_component:prompt');
  assert.throws(() => createHarnessRegistry({
    evaluator_digest: sha('evaluator-v1'),
    evaluator_role: 'independent_evaluator',
    strong_baseline_digest: sha('strong-dijkstra'),
    component_budgets: { prompt: 4, evaluator: 4 },
    active: {
      author_role: 'baseline_maintainer',
      components: [{ name: 'prompt', text: 'abcd' }],
      model: 'model-a',
      bundle_sha256: sha('bundle-a'),
    },
    now: () => 'T0',
    uuid: () => 'id-1',
  }), /protected_component_budget/);
});

test('each edit writes a SIM record and the observed outcome lands later', () => {
  const registry = openRegistry({ count: text => text.length });
  const activeDigest = registry.activeDigest;
  const registered = registry.register(candidateDraft(registry));
  const sim = registered.sim;
  assert.equal(sim.problem_group_id, 'repeated-bad-procedure');
  assert.equal(sim.base_bundle_hash, activeDigest);
  assert.equal(sim.candidate_bundle_hash, registered.digest);
  assert.equal(sim.changed_component, 'prompt');
  assert.equal(sim.rationale, 'Swap the prompt component within the admitted surface.');
  assert.equal(sim.predicted_outcome, 'Fewer work units on held-out confirmation.');
  assert.equal(sim.observed_outcome, null);
  assert.equal(sim.recorded_at, 'T0');
  assert.equal(sim.edit_id, 'id-1');
  assert.equal(sim.decision, 'registered');

  const replay = registry.register(candidateDraft(registry));
  assert.equal(replay.sim.edit_id, sim.edit_id);
  assert.equal(registry.simRecords().length, 1);
  assert.throws(() => registry.register({ ...candidateDraft(registry), rationale: 'a different intent' }), /idempotency_conflict/);
  assert.equal(registry.simRecords().length, 1);

  const observed = registry.recordObservedOutcome(sim.edit_id, 'held-out work units fell', 'observe-1');
  assert.equal(registry.simRecords()[0]?.observed_outcome, null);
  assert.equal(observed.observed_outcome, 'held-out work units fell');
  assert.equal(observed.observes_edit_id, sim.edit_id);
  assert.equal(observed.problem_group_id, sim.problem_group_id);
  assert.equal(observed.base_bundle_hash, sim.base_bundle_hash);
  assert.equal(observed.candidate_bundle_hash, sim.candidate_bundle_hash);
  assert.equal(observed.changed_component, sim.changed_component);
  assert.equal(observed.recorded_at, 'T1');
  assert.equal(observed.edit_id, 'id-2');
  const again = registry.recordObservedOutcome(sim.edit_id, 'held-out work units fell', 'observe-1');
  assert.equal(again.edit_id, observed.edit_id);
  assert.equal(registry.simRecords().length, 2);
  assert.throws(() => registry.recordObservedOutcome(sim.edit_id, 'a conflicting story', 'observe-2'), /observed_outcome_conflict/);
  assert.equal(registry.simRecords().length, 2);
  assert.equal(registry.candidate(registered.digest)?.components.find(component => component.name === 'prompt')?.text, 'tuned prompt');
  const secondEdit = registry.register({
    ...candidateDraft(registry),
    idempotency_key: 'register-candidate-2',
    rationale: 'Record the same bytes under a new edit.',
  });
  assert.equal(secondEdit.digest, registered.digest);
  assert.equal(secondEdit.status, 'registered');
  assert.notEqual(secondEdit.sim.edit_id, sim.edit_id);
  assert.equal(secondEdit.sim.rationale, 'Record the same bytes under a new edit.');
  assert.equal(registry.candidate(registered.digest)?.rationale, 'Swap the prompt component within the admitted surface.');
  assert.equal(registry.candidates().filter(candidate => candidate.digest === registered.digest).length, 1);
});

test('promotion leaves existing run pins unchanged and future runs take the new champion', () => {
  const run = campaign();
  const pin = run.registry.pinRun({ run_id: 'run-old', binding_sha256: sha('binding-old'), idempotency_key: 'pin-old' });
  assert.equal(pin.active_digest, run.activeDigest);
  assert.equal(pin.model, 'model-a');
  assert.equal(pin.revision, 0);
  assert.equal(pin.recorded_at, 'T1');
  const promoted = run.registry.promote(promotionRequest(run, 10));
  assert.equal(promoted.promoted, true);
  assert.equal(promoted.sim?.decision, 'promoted');
  assert.equal(promoted.sim?.observed_outcome, null);
  assert.equal(promoted.sim?.base_bundle_hash, run.activeDigest);
  assert.equal(promoted.sim?.candidate_bundle_hash, run.candidateDigest);
  assert.equal(run.registry.runPin('run-old')?.active_digest, run.activeDigest);
  assert.equal(run.registry.runPin('run-old')?.model, 'model-a');
  assert.equal(run.registry.runPin('run-old')?.bundle_sha256, sha('bundle-a'));
  assert.throws(() => run.registry.pinRun({
    run_id: 'run-old', binding_sha256: sha('binding-new'), idempotency_key: 'pin-old-again',
  }), /run_pin_immutable/);
  assert.equal(run.registry.runPin('run-old')?.model, 'model-a');
  const future = run.registry.pinRun({ run_id: 'run-new', binding_sha256: sha('binding-new'), idempotency_key: 'pin-new' });
  assert.equal(future.model, 'model-b');
  assert.equal(future.active_digest, run.candidateDigest);
  assert.equal(future.revision, 1);

  const admitted = admission();
  const next = decideHarnessControl(observation({
    difficulty: 'easy',
    requested_fan_out: 3,
    current_model: run.registry.championForNewRun().model,
    current_bundle_sha256: run.registry.championForNewRun().bundle_sha256,
  }), admitted, memory());
  assert.equal(next.fan_out, 0);
  assert.equal(proposed(next).model, 'model-b');
  const resume = decideHarnessControl(observation({
    difficulty: 'easy',
    current_model: run.registry.runPin('run-old')?.model,
    current_bundle_sha256: run.registry.runPin('run-old')?.bundle_sha256,
  }), admitted, memory());
  assert.equal(proposed(resume).model, 'model-a');
  assert.equal(proposed(resume).bundle_sha256, sha('bundle-a'));
});

test('controller and registry modules stay offline', () => {
  for (const file of ['scripts/orch/harness-controller.ts', 'scripts/orch/harness-registry.ts']) {
    const source = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
    assert.equal(source.includes('Date.now'), false, file);
    assert.equal(source.includes('randomUUID'), false, file);
    assert.equal(source.includes('fetch('), false, file);
  }
});

test('controller failure taxonomy is the failure-class taxonomy, not a copy', () => {
  assert.strictEqual(LOCAL_FAILURE_CLASSES, FAILURE_CLASSES);
});
