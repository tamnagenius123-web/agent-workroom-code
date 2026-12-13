import assert from 'node:assert/strict';
import test from 'node:test';
import rosterJson from '../config/models.openrouter.json' with { type: 'json' };
import { rosterCapMicros, type Roster } from '../src/or-harness/client.ts';
import { budgetCapUsdMicros } from '../src/server/dispatch-wire.ts';

const roster = rosterJson as unknown as Roster;

// Owner decision OWNER-OR-CAP-20-PROJECT-20261213 and AGENTS.md §2: real
// OpenRouter calls share one US$20 project-total pool. On this worker the pool is
// the bundled roster's single project entry, which every caller of
// budgetCapUsdMicros (G1 run supervisor, dispatch, decision shadow) falls back to.
test('bundled roster holds a single US$20 project-total pool', () => {
  assert.deepEqual(Object.keys(roster.project_defaults), ['test']);
  assert.equal(rosterCapMicros(roster.project_defaults, 'test'), 20_000_000);
});

test('worker cap without an env override is the US$20 project pool', () => {
  assert.equal(budgetCapUsdMicros({}), 20_000_000);
  assert.equal(budgetCapUsdMicros({ BUDGET_CAP_USD_MICROS: '' }), 20_000_000);
});
