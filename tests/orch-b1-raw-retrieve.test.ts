import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { rawRetrieve, type RawHit, type RawMessage } from '../src/mem/raw-retrieve.ts';

// ORCH-B1 (owner t995u). Ref RAW-RAG (arXiv 2610.30755): retrieve raw transcript
// evidence, do not rewrite it. Lexical BM25, recency only as a tie-break. No D1.
const msg = (id: string, ts: number | string, text: string): RawMessage => ({ id, ts, text });

test('higher term frequency beats a newer single mention; non-matches are dropped', () => {
  const messages = [
    msg('m1', 100, 'alpha beta'),
    msg('m2', 1, 'alpha alpha'),
    msg('m3', 50, 'gamma delta'),
  ];
  const result = rawRetrieve(messages, 'alpha', 5);
  assert.deepEqual(result.evidence, ['m2', 'm1']);
  assert.deepEqual(result.hits.map(hit => hit.id), result.evidence);
  assert.equal(result.k, 5);
  assert.ok(result.hits[0]!.score > result.hits[1]!.score);
  assert.equal(result.evidence.includes('m3'), false);
});

test('recency breaks an exact score tie and does not outrank a better lexical hit', () => {
  const tied = [msg('old', 1, 'alpha beta'), msg('new', 100, 'alpha beta')];
  assert.deepEqual(rawRetrieve(tied, 'alpha', 2).evidence, ['new', 'old']);
  const lexical = [
    msg('recent-weak', 1_000, 'alpha other'),
    msg('older-strong', 1, 'alpha alpha alpha'),
  ];
  assert.equal(rawRetrieve(lexical, 'alpha', 1).evidence[0], 'older-strong');
});

test('top-k truncates; empty, punctuation, empty corpus, and non-positive k return no evidence', () => {
  const messages = [msg('a', 1, 'zebra'), msg('b', 2, 'zebra yak'), msg('c', 3, 'yak')];
  const top = rawRetrieve(messages, 'zebra', 1);
  assert.equal(top.k, 1);
  assert.equal(top.evidence.length, 1);
  assert.equal(top.hits.length, 1);
  assert.equal(top.hits[0]!.id, top.evidence[0]);
  assert.ok(top.evidence[0] === 'a' || top.evidence[0] === 'b');
  assert.ok(top.hits[0]!.score > 0);
  assert.deepEqual(rawRetrieve(messages, 'zebra', 10).evidence.length, 2);
  assert.deepEqual(rawRetrieve(messages, '   ', 3), { k: 3, evidence: [], hits: [] });
  assert.deepEqual(rawRetrieve(messages, '!!!', 3), { k: 3, evidence: [], hits: [] });
  assert.deepEqual(rawRetrieve([], 'zebra', 3), { k: 3, evidence: [], hits: [] });
  assert.deepEqual(rawRetrieve(messages, 'zebra', 0), { k: 0, evidence: [], hits: [] });
  assert.deepEqual(rawRetrieve(messages, 'zebra', -3), { k: 0, evidence: [], hits: [] });
});

test('case and punctuation fold to the same term', () => {
  const messages = [msg('c1', 1, 'OpenRouter.')];
  assert.deepEqual(rawRetrieve(messages, 'openrouter', 1).evidence, ['c1']);
});

test('diacritic fold: query cafe matches a message that contains only café', () => {
  const messages = [msg('menu', 1, 'cafeteria'), msg('shop', 2, 'café')];
  assert.deepEqual(rawRetrieve(messages, 'cafe', 5).evidence, ['shop']);
});

test('matching is whole-token, including unicode words', () => {
  const messages = [msg('whole', 1, 'alphabet'), msg('term', 2, 'alpha'), msg('ko', 3, '보안 게이트는 뒤로')];
  assert.deepEqual(rawRetrieve(messages, 'alpha', 5).evidence, ['term']);
  assert.deepEqual(rawRetrieve(messages, '보안', 1).evidence, ['ko']);
});

test('a shorter document outranks a padded one for the same single term', () => {
  const messages = [
    msg('short', 1, 'zebra'),
    msg('long', 2, `zebra ${Array.from({ length: 40 }, (_, i) => `w${i}`).join(' ')}`),
  ];
  assert.equal(rawRetrieve(messages, 'zebra', 1).evidence[0], 'short');
});

test('a rare term outranks repetition of a term that is in nearly every message', () => {
  const messages = [
    msg('stuffed', 100, 'the the the the zebra'),
    msg('bare', 1, 'zebra'),
    msg('t1', 2, 'the the'),
    msg('t2', 3, 'the yak'),
    msg('t3', 4, 'the other'),
  ];
  assert.equal(rawRetrieve(messages, 'the zebra', 1).evidence[0], 'bare');
});

test('ISO timestamps break ties by recency', () => {
  const messages = [
    msg('early', '2026-10-01T00:00:00.000Z', 'alpha'),
    msg('late', '2026-10-28T00:00:00.000Z', 'alpha'),
  ];
  assert.deepEqual(rawRetrieve(messages, 'alpha', 2).evidence, ['late', 'early']);
});

test('input is not mutated; equal score and time order by id', () => {
  const messages = [msg('b', 2, 'alpha beta'), msg('a', 2, 'alpha beta')];
  const snapshot = structuredClone(messages);
  const forward = rawRetrieve(messages, 'alpha', 5);
  const backward = rawRetrieve([...messages].reverse(), 'alpha', 5);
  assert.deepEqual(messages, snapshot);
  assert.deepEqual(forward, backward);
  assert.deepEqual(forward.evidence, ['a', 'b']);
});

test('K1 saturation: fifty repetitions do not outrank one mention by more than K1+1', () => {
  const once = ['zebra', ...Array.from({ length: 49 }, (_, i) => `w${i}`)].join(' ');
  const saturated = Array.from({ length: 50 }, () => 'zebra').join(' ');
  const messages = [msg('saturated', 1, saturated), msg('once', 1, once)];
  const result = rawRetrieve(messages, 'zebra', 5);
  assert.deepEqual(result.evidence, ['saturated', 'once']);
  const ratio = result.hits[0]!.score / result.hits[1]!.score;
  const k1 = 1.2;
  const ceiling = k1 + 1;
  assert.ok(ratio > 1);
  assert.ok(ratio <= ceiling + 1e-12, `tf 50 outranks tf 1 by ${ratio}, above the K1=${k1} ceiling ${ceiling}`);
});

test('k=Infinity returns every lexical match', () => {
  const messages = [msg('a', 1, 'zebra'), msg('b', 2, 'zebra yak'), msg('c', 3, 'yak')];
  const result = rawRetrieve(messages, 'zebra', Number.POSITIVE_INFINITY);
  assert.deepEqual(result.evidence, ['a', 'b']);
  assert.deepEqual(result.hits.map(hit => hit.id), ['a', 'b']);
});

test('k larger than the corpus returns every lexical match', () => {
  const messages = [msg('a', 1, 'zebra'), msg('b', 2, 'zebra yak'), msg('c', 3, 'yak')];
  const result = rawRetrieve(messages, 'zebra', messages.length + 100);
  assert.deepEqual(result.evidence, ['a', 'b']);
  assert.deepEqual(result.hits.map(hit => hit.id), ['a', 'b']);
});

type Rerank = (messages: readonly RawMessage[], query: string, hits: readonly RawHit[]) => RawHit[];
type QueryCase = { id: string; query: string; expected: string[] };
type RecallBaseline = { 'recall@5': number; 'recall@10': number };

function readJson(relativePath: string): unknown {
  const path = fileURLToPath(new URL(relativePath, import.meta.url));
  return JSON.parse(readFileSync(path, 'utf8')) as unknown;
}

async function requireRerank(): Promise<Rerank> {
  const mod = await import('../src/mem/raw-retrieve.ts') as unknown as Record<string, unknown>;
  const candidate = mod['rerank'];
  assert.equal(typeof candidate, 'function', 'raw-retrieve must export rerank(messages, query, hits)');
  return candidate as Rerank;
}

test('rerank puts full coverage ahead of the newer term-spam message that raw BM25 ranks first', async () => {
  const messages = [
    msg('repeat-quota', 50, 'quota quota quota quota quota quota quota quota'),
    msg('cover-all', 1, 'quota ledger nightly'),
    ...Array.from({ length: 12 }, (_, i) => msg(`fill-${i}`, 10 + i, 'ledger nightly status')),
  ];
  const query = 'quota ledger nightly';
  const bm25 = rawRetrieve(messages, query, messages.length);
  const before = bm25.evidence.slice();
  assert.equal(before[0], 'repeat-quota');
  assert.ok(before.includes('cover-all'));
  const rerank = await requireRerank();
  const after = rerank(messages, query, bm25.hits).map(hit => hit.id);
  assert.equal(after[0], 'cover-all');
  assert.notDeepEqual(after, before);
  assert.deepEqual([...after].sort(), [...before].sort());
});

function recallAt(ids: readonly string[], expected: readonly string[], k: number): number {
  const top = new Set(ids.slice(0, k));
  let hit = 0;
  for (const id of expected) if (top.has(id)) hit += 1;
  return hit / expected.length;
}

test('recall@5 and recall@10 on the fixed query set meet the stored baseline', async () => {
  const messages = readJson('./fixtures/orch-b1/room-messages.json') as RawMessage[];
  const queries = readJson('./fixtures/orch-b1/queries.json') as QueryCase[];
  const baseline = readJson('../reports/orch-b1-recall-baseline.json') as RecallBaseline;
  assert.ok(messages.length >= 40);
  assert.ok(queries.length >= 12);
  const ids = new Set(messages.map(message => message.id));
  assert.equal(ids.size, messages.length);
  for (const message of messages) assert.equal('summary' in message, false);
  for (const query of queries) {
    assert.equal(typeof query.query, 'string');
    assert.ok(query.expected.length > 0);
    for (const id of query.expected) assert.ok(ids.has(id), id);
  }
  for (const key of ['recall@5', 'recall@10'] as const) {
    assert.equal(typeof baseline[key], 'number');
    assert.ok(baseline[key] > 0 && baseline[key] <= 1);
  }

  const mod = await import('../src/mem/raw-retrieve.ts') as unknown as Record<string, unknown>;
  const rerank = typeof mod['rerank'] === 'function' ? mod['rerank'] as Rerank : undefined;
  let recall5 = 0;
  let recall10 = 0;
  for (const query of queries) {
    const bm25 = rawRetrieve(messages, query.query, messages.length);
    const hits = rerank ? rerank(messages, query.query, bm25.hits) : bm25.hits;
    const ranked = hits.map(hit => hit.id);
    recall5 += recallAt(ranked, query.expected, 5);
    recall10 += recallAt(ranked, query.expected, 10);
  }
  recall5 /= queries.length;
  recall10 /= queries.length;
  console.log(`orch-b1 recall@5=${recall5.toFixed(4)} recall@10=${recall10.toFixed(4)}`);
  assert.ok(recall5 >= baseline['recall@5'], `recall@5 ${recall5} is below the stored baseline ${baseline['recall@5']}`);
  assert.ok(recall10 >= baseline['recall@10'], `recall@10 ${recall10} is below the stored baseline ${baseline['recall@10']}`);
});
