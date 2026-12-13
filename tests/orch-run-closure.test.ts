// Guard for OWNER-D1-AUTHORITY-20261213: D1 is the single run-state authority, the driver
// journal is a recovery log, and the session ledger is parked. The orchestrator entrypoint's
// import closure must not reach a second run-state authority.
//
// Primary evidence is esbuild's own metafile; the regex walker is a secondary check.
// Walker choice: scripts/test-select.mjs runs its selection at module top level and exports
// nothing, so it is not reusable. This is a small regex walker over import/export-from/dynamic
// import specifiers. It deliberately follows type-only imports too (stricter than test-select):
// a type edge to a forbidden module is still a coupling the decision forbids.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, statSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { build } from 'esbuild';
import { dirname, join, relative, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const SPEC = /(?:import|export)\s[^'"]*?from\s*['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)|^\s*import\s*['"]([^'"]+)['"]/gm;

// NodeNext-style resolution: ./x.js may mean ./x.ts or ./x.mts; ./x.mjs may mean ./x.mts.
// Any relative specifier that does not resolve to an existing file throws, so no edge is skipped silently.
function resolveRelative(from: string, spec: string): string {
  const base = resolve(dirname(from), spec);
  const candidates = [base];
  if (/\.js$/.test(base)) candidates.push(base.replace(/\.js$/, '.ts'), base.replace(/\.js$/, '.mts'));
  if (/\.mjs$/.test(base)) candidates.push(base.replace(/\.mjs$/, '.mts'));
  if (!/\.[a-z]+$/.test(base)) candidates.push(base + '.ts', base + '.mts', join(base, 'index.ts'));
  const hit = candidates.find((c) => existsSync(c) && statSync(c).isFile());
  if (!hit) throw new Error(`unresolved relative import ${spec} from ${from}`);
  if (/\.json$/.test(hit)) return hit; // data leaf (src/or-harness/client.ts imports config/models.openrouter.json)
  if (!/\.m?ts$/.test(hit)) throw new Error(`relative import ${spec} from ${from} resolves to non-TypeScript file ${hit}; extend the walker deliberately`);
  return hit;
}

function importClosure(entry: string): Set<string> {
  const seen = new Set<string>();
  const stack = [resolve(entry)];
  while (stack.length) {
    const file = stack.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    if (file.endsWith('.json')) continue;
    const src = readFileSync(file, 'utf8');
    for (const m of src.matchAll(SPEC)) {
      const spec = m[1] ?? m[2] ?? m[3];
      if (!spec || !spec.startsWith('.')) continue;
      stack.push(resolveRelative(file, spec));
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

// Primary check: let esbuild compute the real bundle inputs for the entrypoint (same options as
// scripts/build.mjs for this entry). Needs no dist and never skips.
test('esbuild bundle inputs for run.mts exclude the parked modules and include the driver', async () => {
  const result = await build({
    absWorkingDir: root, entryPoints: ['scripts/orch/run.mts'], bundle: true, write: false, metafile: true,
    outfile: 'out.mjs', platform: 'node', target: 'es2023', format: 'esm', logLevel: 'silent',
  });
  const inputs = Object.keys(result.metafile.inputs).filter((f) => !f.includes('node_modules'));
  for (const f of [...FORBIDDEN, ...DORMANT]) assert.ok(!inputs.includes(f), `bundle inputs must not include ${f}`);
  for (const f of ['scripts/orch/driver.ts', 'scripts/orch/journal-lock.ts']) assert.ok(inputs.includes(f), `bundle inputs must include ${f}`);
  assert.deepEqual(inputs.sort(), rel(importClosure(join(root, 'scripts/orch/run.mts'))), 'walker and esbuild agree');
});

test('walker resolves .js specifiers to .ts and throws on unresolved relative imports', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orch-closure-'));
  try {
    writeFileSync(join(dir, 'ledger.ts'), 'export const x = 1;\n');
    writeFileSync(join(dir, 'a.ts'), "import { x } from './ledger.js';\nexport const y = x;\n");
    assert.ok(rel(importClosure(join(dir, 'a.ts')), dir).includes('ledger.ts'));
    writeFileSync(join(dir, 'c.ts'), "import './missing.ts';\n");
    assert.throws(() => importClosure(join(dir, 'c.ts')), /unresolved relative import/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
