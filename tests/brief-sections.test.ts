import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Miniflare } from 'miniflare';
import { cloneD1, D1_TEMPLATE_NAME } from '../scripts/d1-template.ts';
import { Fault } from '../src/server/contracts.ts';
import type { Database } from '../src/server/db.ts';
import { Workroom } from '../src/server/domain.ts';
import { NO_ANSWER, OWNER_WORDS_LIMIT, type CouncilSection, type OwnerWords, type ReceiptSection } from '../src/server/brief-sections.ts';
import { proposeItem, proposeSupersede, type MemoryItem, type ProposeItemInput } from '../src/server/memory-items.ts';
import { edgeContentDigest, itemContentDigest, reviewEdge, reviewItem } from '../src/server/memory-review.ts';
import { DROP_ORDER, fitBrief, roomBrief, type BriefDraft } from '../src/server/room-brief.ts';

// WAKE-ORDER + CAP-REAL. Full schema (through 0084) so council, receipt and credential tables exist.
const ROOM = 'room_main';
const OTHER = 'room_other';
const OWNER = 'user:minsung';
const AT = '2026-12-19T00:00:00.000Z';

async function start(): Promise<{ db: Database; close: () => Promise<void> }> {
  const d1 = await cloneD1(84);
  const mf = new Miniflare({
    modules: true,
    script: 'export default { async fetch() { return new Response(null, { status: 204 }); } }',
    compatibilityDate: '2026-07-28',
    d1Databases: { DB: D1_TEMPLATE_NAME }, d1Persist: d1.dir,
    cf: false,
  } as ConstructorParameters<typeof Miniflare>[0]);
  await mf.ready;
  const db = await mf.getD1Database('DB') as Database;
  const agents = ['agent:muse', 'agent:dots', 'agent:grok'];
  await db.batch([
    db.prepare('INSERT INTO rooms(id) VALUES (?)').bind(ROOM),
    db.prepare('INSERT INTO rooms(id) VALUES (?)').bind(OTHER),
    db.prepare('INSERT OR IGNORE INTO principals(id) VALUES (?)').bind(OWNER),
    ...agents.map(id => db.prepare('INSERT OR IGNORE INTO principals(id) VALUES (?)').bind(id)),
    ...agents.map(id => db.prepare('INSERT INTO memberships(principal_id,room_id,active,can_post) VALUES (?,?,1,1)').bind(id, ROOM)),
    ...agents.map(id => db.prepare("INSERT OR IGNORE INTO principal_roles(principal_id,kind) VALUES (?,'agent')").bind(id)),
    db.prepare('INSERT INTO memberships(principal_id,room_id,active,can_post) VALUES (?,?,1,1)').bind(OWNER, ROOM),
    db.prepare("INSERT OR IGNORE INTO principal_roles(principal_id,kind) VALUES (?,'user')").bind(OWNER),
    db.prepare("INSERT OR IGNORE INTO memory_reviewers(principal_id, added_at) VALUES ('agent:dots', '2026-10-22T00:00:00.000Z')"),
  ]);
  return { db, close: () => mf.dispose().then(d1.cleanup) };
}

async function say(db: Database, id: string, actor: string, text: string, createdAt: string, room = ROOM): Promise<void> {
  await db.prepare('INSERT INTO messages(id,room_id,actor_id,text,format,created_at) VALUES (?,?,?,?,?,?)')
    .bind(id, room, actor, text, 'text', createdAt).all();
}

async function council(db: Database, row: { id: string; agenda: string; stage: string; actor: string; payload: unknown; at: number; room?: string }): Promise<void> {
  await db.prepare(`INSERT INTO council_records(id,room_id,agenda_id,stage,record_id,corrects,owner_principal_id,actor_id,request_json,payload_json,idempotency_key,recorded_at)
    VALUES (?,?,?,?,NULL,NULL,?,?,'{}',?,?,?)`).bind(row.id, row.room ?? ROOM, row.agenda, row.stage, row.actor, row.actor,
    JSON.stringify(row.payload), `key-${row.id}`, row.at).all();
}

async function receipt(db: Database, id: string, disposition: 'PASS' | 'HOLD', observation: Record<string, unknown>, at: number, room = ROOM): Promise<void> {
  await db.prepare(`INSERT INTO verifier_receipts(id,room_id,principal_id,disposition,observation_json,result_json,idempotency_key,recorded_at)
    VALUES (?,?,'agent:dots',?,?,'{}',?,?)`).bind(id, room, disposition, JSON.stringify(observation), `key-${id}`, at).all();
}

function input(over: Partial<ProposeItemInput>): ProposeItemInput {
  return { room_id: ROOM, kind: 'decision', tier: 2, title: 'A decision', body: 'Body.', source_message_id: 'msg-src', valid_from: '2026-10-01T00:00:00.000Z', ...over };
}

async function keep(db: Database, over: Partial<ProposeItemInput>): Promise<MemoryItem> {
  const item = await proposeItem(db, 'agent:grok', input(over));
  await reviewItem(db, 'agent:dots', item.id, 'approve', 'Recorded.', await itemContentDigest(item));
  return item;
}

test('owner_words: the newest owner messages in this room, verbatim and newest first, never other actors or rooms', async () => {
  const { db, close } = await start();
  try {
    const long = '조판은 우리가 맡는다. ' + 'x'.repeat(400) + ' 끝.';
    await say(db, 'o-1', OWNER, 'first owner line', '2026-12-18T01:00:00.000Z');
    await say(db, 'a-1', 'agent:muse', 'AGENT_LINE stays out', '2026-12-18T02:00:00.000Z');
    await say(db, 'o-2', OWNER, 'second owner line', '2026-12-18T03:00:00.000Z');
    await say(db, 'o-3', OWNER, long, '2026-12-18T04:00:00.000Z');
    await say(db, 'o-4', OWNER, 'newest owner line', '2026-12-18T05:00:00.000Z');
    await say(db, 'o-far', OWNER, 'OTHER_ROOM_OWNER stays out', '2026-12-18T06:00:00.000Z', OTHER);
    const brief = await roomBrief(db, ROOM, { at: AT, maxChars: 8000 });
    const words = brief.owner_words;
    assert.ok(words);
    assert.equal(Object.keys(brief)[0], 'owner_words', 'owner words lead the brief when no standing block exists');
    assert.equal(words.owner_principal_id, OWNER);
    assert.equal(words.total, 4);
    assert.equal(words.messages.length, OWNER_WORDS_LIMIT);
    assert.deepEqual(words.messages.map(m => m.id), ['o-4', 'o-3', 'o-2']);
    assert.equal(words.messages[1]?.text, long, 'verbatim, never clipped');
    assert.equal(words.messages[0]?.created_at, '2026-12-18T05:00:00.000Z');
    assert.equal(words.messages[0]?.version, 1);
    const text = JSON.stringify(brief);
    assert.equal(text.includes('AGENT_LINE'), false);
    assert.equal(text.includes('OTHER_ROOM_OWNER'), false);
  } finally { await close(); }
});

test('decision ledger: approval time, approver and the decision each one superseded', async () => {
  const { db, close } = await start();
  try {
    await say(db, 'msg-src', 'agent:grok', 'source', '2026-10-01T00:00:00.000Z');
    const old = await keep(db, { id: 'dec-old', title: 'Old rule', valid_from: '2026-10-01T00:00:00.000Z' });
    const neu = await keep(db, { id: 'dec-new', title: 'New rule', valid_from: '2026-11-01T00:00:00.000Z' });
    const edge = await proposeSupersede(db, 'agent:grok', old.id, neu.id);
    const before = await roomBrief(db, ROOM, { at: AT, maxChars: 8000 });
    assert.deepEqual(before.decisions.find(d => d.id === 'dec-new')?.supersedes, [], 'a pending supersede links nothing');
    await reviewEdge(db, 'agent:dots', edge.id, 'approve', 'Superseded.', await edgeContentDigest(edge));
    const brief = await roomBrief(db, ROOM, { at: AT, maxChars: 8000 });
    assert.deepEqual(brief.decisions.map(d => d.id), ['dec-new']);
    const top = brief.decisions[0];
    assert.ok(top);
    assert.equal(top.valid_from, '2026-11-01T00:00:00.000Z');
    assert.equal(top.source_message_id, 'msg-src');
    assert.deepEqual(top.approved_by, ['agent:dots']);
    assert.ok(top.approved_at && !Number.isNaN(Date.parse(top.approved_at)));
    assert.deepEqual(top.supersedes, ['dec-old']);
  } finally { await close(); }
});

test('council agendas: a silent seat is "no answer (not consent)", never agreement; counts and stances are separate', async () => {
  const { db, close } = await start();
  try {
    const agenda = { stage: 'agenda', agenda_id: 'ag-1', consumer: 'p2', provenance: 'x', proof_mode: 'x', owner_report_ref: 'report-7' };
    await council(db, { id: 'c-1', agenda: 'ag-1', stage: 'agenda', actor: 'agent:muse', payload: agenda, at: 1_000 });
    await council(db, { id: 'c-2', agenda: 'ag-1', stage: 'blind_r1', actor: 'agent:muse', at: 2_000, payload: {
      stage: 'blind_r1', agenda, record_ref: 'r1', notes: [
        { member_id: 'agent:muse', stance: 'assent', text: 'yes' },
        { member_id: 'dots', stance: 'dissent', text: 'no' },
        { member_id: 'agent:visitor', stance: 'unknown', text: 'unsure', topic: 'scope' },
      ] } });
    // A sealed agenda is closed and leaves the open list.
    await council(db, { id: 'c-3', agenda: 'ag-closed', stage: 'agenda', actor: 'agent:muse', payload: { ...agenda, agenda_id: 'ag-closed' }, at: 3_000 });
    await council(db, { id: 'c-4', agenda: 'ag-closed', stage: 'sealed', actor: 'agent:muse', payload: {}, at: 4_000 });
    await council(db, { id: 'c-5', agenda: 'ag-far', stage: 'agenda', actor: 'agent:muse', payload: agenda, at: 5_000, room: OTHER });
    const brief = await roomBrief(db, ROOM, { at: AT, maxChars: 8000 });
    const section = brief.council_agendas;
    assert.ok(section);
    assert.equal(section.measured, true);
    assert.equal(section.open_total, 1);
    assert.deepEqual(section.agendas.map(a => a.agenda_id), ['ag-1']);
    const open = section.agendas[0];
    assert.ok(open);
    assert.equal(open.stage, 'blind_r1');
    assert.equal(open.owner_report_ref, 'report-7');
    assert.equal(open.opened_by, 'agent:muse');
    const seat = (id: string) => open.seats.find(s => s.seat === id);
    assert.deepEqual(seat('agent:grok'), { seat: 'agent:grok', answer: NO_ANSWER, stance: null });
    assert.equal(NO_ANSWER, 'no answer (not consent)');
    assert.deepEqual(seat('agent:muse'), { seat: 'agent:muse', answer: 'answered', stance: 'assent' });
    assert.deepEqual(seat('agent:dots'), { seat: 'agent:dots', answer: 'answered', stance: 'dissent' });
    assert.deepEqual(seat('agent:visitor'), { seat: 'agent:visitor', answer: 'answered', stance: 'unknown', outside_roster: true });
    assert.deepEqual(open.counts, { seats: 4, answered: 3, no_answer: 1 });
    assert.deepEqual(open.stances, { assent: 1, dissent: 1, unknown: 1 });
    // The silent seat is never counted as assent.
    assert.equal(open.stances.assent + open.stances.dissent + open.stances.unknown, open.counts.answered);
    // A cross round replaces the seat's own stance; grok answering there flips it to answered.
    await council(db, { id: 'c-6', agenda: 'ag-1', stage: 'cross_r2', actor: 'agent:muse', at: 6_000, payload: {
      stage: 'cross_r2', record_ref: 'r2', notes: [{ member_id: 'agent:grok', stance: 'dissent', text: 'late no' }] } });
    const later = (await roomBrief(db, ROOM, { at: AT, maxChars: 8000 })).council_agendas?.agendas[0];
    assert.equal(later?.stage, 'cross_r2');
    assert.deepEqual(later?.seats.find(s => s.seat === 'agent:grok'), { seat: 'agent:grok', answer: 'answered', stance: 'dissent' });
    assert.deepEqual(later?.counts, { seats: 4, answered: 4, no_answer: 0 });
  } finally { await close(); }
});

test('verifier receipts: lineage independence is true, false or not measured, and counts are separate from verdicts', async () => {
  const { db, close } = await start();
  try {
    const base = { producer_id: 'agent:grok', task_id: 'task-9', attempt_id: 'attempt-2', lease: { epoch: '7', stale: false } };
    await receipt(db, 'r-ind', 'PASS', { ...base, author_lineage: { method: 'codex', dependencies: ['a'] }, verifier_lineage: { method: 'claude', dependencies: ['a'] } }, 3_000);
    await receipt(db, 'r-same', 'HOLD', { ...base, author_lineage: { method: 'codex', dependencies: ['b', 'a'] }, verifier_lineage: { method: 'codex', dependencies: ['a', 'b'] } }, 2_000);
    await receipt(db, 'r-none', 'HOLD', { ...base, author_lineage: null }, 1_000);
    await receipt(db, 'r-far', 'PASS', base, 4_000, OTHER);
    const section = (await roomBrief(db, ROOM, { at: AT, maxChars: 8000 })).verifier_receipts;
    assert.ok(section);
    assert.equal(section.measured, true);
    assert.deepEqual({ total: section.total, pass: section.pass, hold: section.hold }, { total: 3, pass: 1, hold: 2 });
    assert.deepEqual(section.receipts.map(r => [r.id, r.disposition, r.independent_by_lineage]), [
      ['r-ind', 'PASS', true], ['r-same', 'HOLD', false], ['r-none', 'HOLD', null],
    ]);
    const top = section.receipts[0];
    assert.equal(top?.task_id, 'task-9');
    assert.equal(top?.attempt_id, 'attempt-2');
    assert.equal(top?.lease_epoch, '7');
    assert.equal(top?.producer_id, 'agent:grok');
    assert.equal(top?.verifier_id, 'agent:dots');
    assert.equal(top?.recorded_at, new Date(3_000).toISOString());
  } finally { await close(); }
});

test('empty measured sections report 0, which is different from not measured', async () => {
  const { db, close } = await start();
  try {
    const brief = await roomBrief(db, ROOM, { at: AT, maxChars: 8000 });
    assert.deepEqual(brief.council_agendas, { measured: true, open_total: 0, agendas: [] });
    assert.deepEqual(brief.verifier_receipts, { measured: true, total: 0, pass: 0, hold: 0, receipts: [] });
    assert.deepEqual(brief.owner_words, { owner_principal_id: OWNER, total: 0, messages: [] });
  } finally { await close(); }
});

function draft(maxChars: number): BriefDraft {
  const words: OwnerWords = { owner_principal_id: OWNER, total: 3, messages: [
    { id: 'o-3', version: 1, created_at: '2026-12-18T03:00:00.000Z', thread_id: null, text: 'C'.repeat(300) },
    { id: 'o-2', version: 1, created_at: '2026-12-18T02:00:00.000Z', thread_id: 't-1', text: 'B'.repeat(300) },
    { id: 'o-1', version: 1, created_at: '2026-12-18T01:00:00.000Z', thread_id: null, text: 'A'.repeat(300) },
  ] };
  const councils: CouncilSection = { measured: true, open_total: 2, agendas: ['ag-2', 'ag-1'].map(id => ({
    agenda_id: id, stage: 'agenda' as const, opened_by: 'agent:muse', opened_at: AT, owner_report_ref: null,
    seats: [{ seat: 'agent:grok', answer: NO_ANSWER, stance: null }],
    counts: { seats: 1, answered: 0, no_answer: 1 }, stances: { assent: 0, dissent: 0, unknown: 0 },
  })) };
  const receipts: ReceiptSection = { measured: true, total: 2, pass: 1, hold: 1, receipts: ['r-2', 'r-1'].map(id => ({
    id, recorded_at: AT, verifier_id: 'agent:dots', producer_id: 'agent:grok', task_id: 't', attempt_id: 'a', lease_epoch: null,
    disposition: 'PASS' as const, independent_by_lineage: true,
  })) };
  return {
    at: AT, room: ROOM,
    decisions: ['d-3', 'd-2', 'd-1'].map(id => ({ id, title: 'T'.repeat(80), valid_from: AT, valid_until: null, source_message_id: 'm', source_version: 1,
      source_version_basis: 'pinned' as const, approved_at: AT, approved_by: ['agent:dots'], supersedes: [] })),
    skills: ['s-2', 's-1'].map(id => ({ id, title: 'S'.repeat(60), tier: 3, grade: 'F' as const })),
    review_queue: { pending_items: 0, pending_edges: 0, experience_awaiting_verdict: 0, pending_folds: 0 },
    recent_kept_experience: ['e-2', 'e-1'].map(id => ({ id, component: 'memory', change: 'E'.repeat(60) })),
    open_tasks: ['k-2', 'k-1'].map(id => ({ id, goal: 'G'.repeat(60), state: 'open', owner_id: null, holder_id: null })),
    maxChars, ownerMemory: null, decisionsOmitted: 0, extraNotes: [],
    ownerWords: words, councils, receipts,
  };
}

test('budget: lists drop lowest priority first; owner words are never dropped and their text is withheld whole, oldest first', () => {
  const full = fitBrief(draft(8000));
  assert.equal(full.truncated, false);
  const listOf = (brief: ReturnType<typeof fitBrief>, key: typeof DROP_ORDER[number]): unknown[] =>
    key === 'verifier_receipts' ? brief.verifier_receipts?.receipts ?? [] : key === 'council_agendas' ? brief.council_agendas?.agendas ?? [] : brief[key];
  const originals = new Map(full.owner_words!.messages.map(m => [m.id, m.text]));
  let sawPartialDrop = false, sawWithheld = false, failedAt: number | null = null;
  for (let budget = JSON.stringify(full).length; budget >= 1000; budget -= 25) {
    let brief: ReturnType<typeof fitBrief> | null = null;
    try { brief = fitBrief(draft(budget)); } catch (error) {
      assert.ok(error instanceof Fault && error.code === 'INVALID_INPUT' && /mandatory content/.test(error.message), String(error));
      failedAt ??= budget;
    }
    if (!brief) continue;
    assert.equal(failedAt, null, `budget ${budget} succeeded below a failing budget ${failedAt}`);
    assert.ok(JSON.stringify(brief).length <= budget, `over budget at ${budget}`);
    // Every owner message stays, by id; its text is either whole or withheld (null plus its length), never clipped.
    const words = brief.owner_words!.messages;
    assert.deepEqual(words.map(m => m.id), ['o-3', 'o-2', 'o-1']);
    for (const m of words) {
      if (m.text === null) {
        assert.equal(m.text_omitted, 'over_budget');
        assert.equal(m.text_chars, originals.get(m.id)?.length);
      } else assert.equal(m.text, originals.get(m.id));
    }
    const withheld = words.map(m => m.text === null);
    if (withheld.some(Boolean)) {
      sawWithheld = true;
      for (const key of DROP_ORDER) assert.equal(listOf(brief, key).length, 0, `${key} must be empty before owner text is withheld`);
      // Oldest first: a withheld message implies every older one is withheld too.
      const first = withheld.indexOf(true);
      assert.ok(withheld.slice(first).every(Boolean), `withheld out of order at ${budget}`);
    }
    // A higher-priority list loses entries only after every lower one is empty.
    let blocked = false;
    for (const key of DROP_ORDER) {
      const kept: number = listOf(brief, key).length, total: number = listOf(full, key).length;
      if (blocked) assert.equal(kept, total, `${key} dropped before a lower list emptied at ${budget}`);
      if (kept > 0) blocked = true;
      if (kept > 0 && kept < total) sawPartialDrop = true;
    }
    // Counts stay whole even when entries are dropped.
    assert.equal(brief.council_agendas?.open_total, 2);
    assert.equal(brief.verifier_receipts?.total, 2);
    if (brief.truncated) assert.ok(brief.notes.some(note => note.includes('Dropped')));
  }
  assert.ok(sawPartialDrop, 'some budget dropped part of a list');
  assert.ok(sawWithheld, 'some budget withheld owner text');
  assert.ok(failedAt !== null, 'some budget is below the mandatory remainder');
});

test('capabilities report the declared mode, the real registry and measured connections; unmeasured is null, not false', async () => {
  const { db, close } = await start();
  try {
    const muse = new Workroom(db, 'agent:muse');
    const undeclared = await muse.capabilities();
    assert.equal(undeclared.mode, null);
    assert.equal(undeclared.operations, null);
    assert.equal(undeclared.hosted_auth_verified, null);
    assert.match(undeclared.mode_basis, /not measured/);
    // Agent members exist but none left a signal: not measured, never false.
    assert.equal(undeclared.agents_connected, null);
    assert.match(undeclared.agents_connected_basis, /not measured/);
    assert.equal(undeclared.connections.agent_members, 3);
    assert.equal(undeclared.connections.agents_seen_in_window, 0);
    assert.deepEqual(undeclared.connections.not_measured, []);
    const hosted = await muse.capabilities({ mode: 'hosted', operations: ['workroom_whoami', 'workroom_decision_cite', 'workroom_capabilities', 'workroom_whoami'] });
    assert.equal(hosted.mode, 'hosted');
    assert.equal(hosted.hosted_auth_verified, true);
    assert.deepEqual(hosted.operations, ['workroom_capabilities', 'workroom_decision_cite', 'workroom_whoami']);
    assert.deepEqual(hosted.operations_boundary_unavailable, ['workroom_decision_cite']);
    assert.equal(hosted.schema_version, '1');
    assert.equal(hosted.room_id, ROOM);
    assert.equal((await muse.capabilities({ mode: 'synthetic-local' })).hosted_auth_verified, false);
    // A stored read signal inside the window measures a connection.
    await db.prepare('INSERT INTO read_cursors(principal_id,room_id,last_seq,updated_at) VALUES (?,?,0,?)').bind('agent:dots', ROOM, Date.now()).all();
    const seen = await muse.capabilities();
    assert.equal(seen.agents_connected, true);
    assert.equal(seen.connections.agents_seen_in_window, 1);
    const dots = seen.connections.members.find(m => m.principal_id === 'agent:dots');
    assert.equal(dots?.last_seen_source, 'read_cursor');
    assert.equal(dots?.seen_in_window, true);
    // A room with no active agent member is measured as not connected.
    await db.prepare("UPDATE memberships SET active=0 WHERE room_id=? AND principal_id LIKE 'agent:%'").bind(ROOM).all();
    const none = await new Workroom(db, OWNER).capabilities();
    assert.equal(none.agents_connected, false);
    assert.match(none.agents_connected_basis, /^measured/);
  } finally { await close(); }
});
