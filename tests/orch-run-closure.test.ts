// Guard for OWNER-D1-AUTHORITY-20261213: D1 is the single run-state authority, the driver
// journal is a recovery log, and the session ledger is parked. The orchestrator entrypoint's
// import closure must not reach a second run-state authority.
//
// Walker choice: scripts/test-select.mjs runs its selection at module top level and exports
// nothing, so it is not reusable. This is a small regex walker over import/export-from/dynamic
// import specifiers. It deliberately follows type-only imports too (stricter than test-select):
// a type edge to a forbidden module is still a coupling the decision forbids.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const SPEC = /(?:import|export)\s[^'"]*?from\s*['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)|^\s*import\s*['"]([^'"]+)['"]/gm;

function importClosure(entry: string): Set<string> {
  const seen = new Set<string>();
  const stack = [resolve(entry)];
  while (stack.length) {
    const file = stack.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    const src = readFileSync(file, 'utf8');
    for (const m of src.matchAll(SPEC)) {
      const spec = m[1] ?? m[2] ?? m[3];
      if (!spec || !spec.startsWith('.')) continue;
      const target = resolve(dirname(file), spec);
      if (!/\.m?ts$/.test(target)) continue;
      if (!existsSync(target)) throw new Error(`unresolved relative import ${spec} from ${file}`);
      stack.push(target);
    }
  }
  return seen;
}
const rel = (s: Set<string>, base = root) => [...s].map((f) => relative(base, f)).sort();

const FORBIDDEN = ['scripts/orch/session-ledger.ts', 'scripts/orch/session-store.ts', 'scripts/orch/coordinator.ts'];
const DORMANT = ['scripts/orch/harness-controller.ts', 'scripts/orch/harness-registry.ts'];

test('run.mts closure excludes the parked session ledger/store and coordinator', () => {
  const closure = rel(importClosure(join(root, 'scripts/orch/run.mts')));
  console.log('closure:', closure.join(', '));
  for (const f of FORBIDDEN) assert.ok(!closure.includes(f), `run.mts closure must not reach ${f}`);
  for (const f of DORMANT) assert.ok(!closure.includes(f), `dormant ${f} must stay outside the closure`);
});

test('positive control: run.mts closure includes the driver and journal lock', () => {
  const closure = rel(importClosure(join(root, 'scripts/orch/run.mts')));
  for (const f of ['scripts/orch/run.mts', 'scripts/orch/driver.ts', 'scripts/orch/journal-lock.ts']) {
    assert.ok(closure.includes(f), `closure must include ${f}`);
  }
});

test('negative control: the walker detects a forbidden edge, including a transitive one', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orch-closure-'));
  try {
    mkdirSync(join(dir, 'scripts/orch'), { recursive: true });
    writeFileSync(join(dir, 'scripts/orch/session-ledger.ts'), 'export const x = 1;\n');
    writeFileSync(join(dir, 'scripts/orch/b.ts'), "import { x } from './session-ledger.ts';\nexport const y = x;\n");
    writeFileSync(join(dir, 'scripts/orch/a.ts'), "import { y } from './b.ts';\nexport const z = y;\n");
    const closure = rel(importClosure(join(dir, 'scripts/orch/a.ts')), dir);
    assert.ok(closure.includes('scripts/orch/session-ledger.ts'));
    assert.ok(FORBIDDEN.some((f) => closure.includes(f)), 'forbidden-edge check would fire on this fixture');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

const bundle = join(root, 'dist/workroom-orchestrator.mjs');
test('built orchestrator bundle carries no session ledger/store identifiers',
  { skip: existsSync(bundle) ? false : 'dist/workroom-orchestrator.mjs not built (run npm run build); bundle check skipped' },
  () => {
    const text = readFileSync(bundle, 'utf8');
    for (const id of ['SessionHold', 'createMemorySessionStore', 'assertPinsIntact']) {
      assert.ok(!text.includes(id), `bundle must not contain ${id}`);
    }
  });
