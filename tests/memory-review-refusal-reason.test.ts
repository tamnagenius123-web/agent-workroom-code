import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Miniflare } from 'miniflare';
import { migrate } from '../scripts/local-harness.ts';
import { cloneD1, D1_TEMPLATE_NAME } from '../scripts/d1-template.ts';
import { Fault } from '../src/server/contracts.ts';
import { proposeItem, proposeSupersede, type ProposeItemInput } from '../src/server/memory-items.ts';
import { edgeContentDigest, itemContentDigest, reviewEdge, reviewItem } from '../src/server/memory-review.ts';
import type { Database } from '../src/server/db.ts';

// REVIEW-REFUSAL-REASON: a refused memory review names its cause to the caller
// (not a listed reviewer / own proposal / no longer pending). Nothing is stored
// in any of these cases; only the message changes. Same start shape as
// tests/ocgw-review.test.ts.
async function start(): Promise<{ db: Database; close: () => Promise<void> }> {
  const d1 = await cloneD1(20);
  const mf = new Miniflare({
    modules: true,
    script: 'export default { async fetch() { return new Response(null, { status: 204 }); } }',
    compatibilityDate: '2026-07-28',
    d1Databases: { DB: D1_TEMPLATE_NAME }, d1Persist: d1.dir,
    cf: false,
  } as ConstructorParameters<typeof Miniflare>[0]);
  await mf.ready;
  const db = await mf.getD1Database('DB') as Database;
  await migrate(db, 20);
  await db.batch([
    db.prepare("INSERT INTO rooms(id) VALUES ('room_main')"),
    db.prepare("INSERT INTO principals(id) VALUES ('agent:grok')"),
    db.prepare("INSERT INTO principals(id) VALUES ('agent:dots')"),
    db.prepare("INSERT INTO principals(id) VALUES ('agent:muse')"),
    db.prepare("INSERT INTO messages(id,room_id,actor_id,text,format,created_at) VALUES ('msg-1','room_main','agent:grok','source text','text','2026-10-01T00:00:00.000Z')"),
  ]);
  return { db, close: () => mf.dispose().then(d1.cleanup) };
}

const T0 = '2026-10-01T00:00:00.000Z';
const T1 = '2026-10-20T00:00:00.000Z';

const NOT_LISTED = 'Review was not stored: you are not a listed memory reviewer.';
const OWN_PROPOSAL = 'Review was not stored: you proposed this target, and a proposer cannot review it.';
const NOT_PENDING = 'Review was not stored: the target is no longer pending.';
const DIGEST_ITEM = 'Content digest does not match the item.';

function input(over: Partial<ProposeItemInput> = {}): ProposeItemInput {
  return {
    room_id: 'room_main', kind: 'fact', tier: 1, title: 'A fact', body: 'The room agreed on the record.',
    source_message_id: 'msg-1', valid_from: T0, ...over,
  };
}

async function allow(db: Database, principalId: string): Promise<void> {
  await db.prepare('INSERT INTO memory_reviewers(principal_id, added_at) VALUES (?, ?)').bind(principalId, '2026-10-22T00:00:00.000Z').all();
}

function fault(message: string) {
  return (err: unknown) => err instanceof Fault && err.code === 'INVALID_INPUT' && err.message === message;
}

async function reviews(db: Database): Promise<number> {
  return (await db.prepare('SELECT count(*) n FROM memory_reviews').first<{ n: number }>())!.n;
}

test('an unlisted reviewer is told it is not listed, and nothing is stored', async () => {
  const { db, close } = await start();
  try {
    await allow(db, 'agent:dots');
    const item = await proposeItem(db, 'agent:grok', input());
    await assert.rejects(async () => reviewItem(db, 'agent:muse', item.id, 'approve', 'Not on the list.', await itemContentDigest(item)), fault(NOT_LISTED));
    const other = await proposeItem(db, 'agent:grok', input({ title: 'Next', body: 'Successor.', valid_from: T1 }));
    const edge = await proposeSupersede(db, 'agent:grok', item.id, other.id);
    await assert.rejects(async () => reviewEdge(db, 'agent:muse', edge.id, 'approve', 'Not on the list.', await edgeContentDigest(edge)), fault(NOT_LISTED));
    assert.equal(await reviews(db), 0);
    assert.equal((await db.prepare('SELECT review_state FROM memory_items WHERE id=?').bind(item.id).first<{ review_state: string }>())!.review_state, 'pending');
  } finally { await close(); }
});

test('an unlisted proposer is told it is not listed first', async () => {
  const { db, close } = await start();
  try {
    const item = await proposeItem(db, 'agent:grok', input());
    await assert.rejects(async () => reviewItem(db, 'agent:grok', item.id, 'approve', 'Mine.', await itemContentDigest(item)), fault(NOT_LISTED));
    assert.equal(await reviews(db), 0);
  } finally { await close(); }
});

test('a listed proposer is told it cannot review its own proposal', async () => {
  const { db, close } = await start();
  try {
    await allow(db, 'agent:grok');
    const item = await proposeItem(db, 'agent:grok', input());
    await assert.rejects(async () => reviewItem(db, 'agent:grok', item.id, 'approve', 'I wrote it.', await itemContentDigest(item)), fault(OWN_PROPOSAL));
    const other = await proposeItem(db, 'agent:dots', input({ title: 'Next', body: 'Successor.', valid_from: T1 }));
    const edge = await proposeSupersede(db, 'agent:grok', item.id, other.id);
    await assert.rejects(async () => reviewEdge(db, 'agent:grok', edge.id, 'approve', 'I wrote it.', await edgeContentDigest(edge)), fault(OWN_PROPOSAL));
    assert.equal(await reviews(db), 0);
  } finally { await close(); }
});

test('a second review is told the target is no longer pending', async () => {
  const { db, close } = await start();
  try {
    await allow(db, 'agent:dots');
    await allow(db, 'agent:muse');
    const item = await proposeItem(db, 'agent:grok', input());
    const digest = await itemContentDigest(item);
    await reviewItem(db, 'agent:dots', item.id, 'approve', 'Once.', digest);
    await assert.rejects(async () => reviewItem(db, 'agent:muse', item.id, 'reject', 'Again.', digest), fault(NOT_PENDING));
    const newer = await proposeItem(db, 'agent:grok', input({ title: 'New', body: 'Successor.', valid_from: T1 }));
    const edge = await proposeSupersede(db, 'agent:grok', item.id, newer.id);
    const edgeDigest = await edgeContentDigest(edge);
    await reviewEdge(db, 'agent:dots', edge.id, 'reject', 'Not yet.', edgeDigest);
    await assert.rejects(async () => reviewEdge(db, 'agent:muse', edge.id, 'approve', 'Too late.', edgeDigest), fault(NOT_PENDING));
    assert.equal(await reviews(db), 2);
  } finally { await close(); }
});

test('a wrong digest keeps its own message ahead of the reviewer checks', async () => {
  const { db, close } = await start();
  try {
    const item = await proposeItem(db, 'agent:grok', input());
    const wrong = await itemContentDigest({ ...item, body: 'A different body.' });
    await assert.rejects(async () => reviewItem(db, 'agent:muse', item.id, 'approve', 'Stale read.', wrong), fault(DIGEST_ITEM));
    assert.equal(await reviews(db), 0);
  } finally { await close(); }
});
