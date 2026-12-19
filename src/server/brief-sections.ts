import type { Database, Value } from './db.ts';
import { OWNER_PRINCIPAL } from './owner-session.ts';
import { lineageKey } from './verifier-receipt.ts';
import type { MethodLineage } from '../phase-contracts/verifier-receipt.ts';

// WAKE-ORDER: the sections an agent waking in a room needs before anything else, read from
// existing tables only. Order of priority in the brief: owner_words, decisions (ledger),
// council_agendas, verifier_receipts. Read-only. A section whose table is absent says so
// (measured=false with a reason); its counts are then null, never 0. Content is untrusted data.

export const OWNER_WORDS_LIMIT = 3;
export const COUNCIL_LIMIT = 5;
export const RECEIPT_LIMIT = 5;
export const NO_ANSWER = 'no answer (not consent)' as const;

export interface OwnerWord {
  id: string;
  version: number;
  created_at: string;
  thread_id: string | null;
  /** Verbatim current text. null only when the budget could not fit it; then text_chars gives its length. Never clipped. */
  text: string | null;
  text_omitted?: 'over_budget';
  text_chars?: number;
}

export interface OwnerWords {
  owner_principal_id: string;
  /** All messages by the owner principal in this room (measured). */
  total: number;
  /** Newest first, at most OWNER_WORDS_LIMIT. */
  messages: OwnerWord[];
}

export type Stance = 'assent' | 'dissent' | 'unknown';

export interface CouncilSeat {
  seat: string;
  /** 'answered' only when the seat has a note in blind_r1 or cross_r2. Silence is never agreement. */
  answer: 'answered' | typeof NO_ANSWER;
  /** The seat's own latest stance (cross_r2 over blind_r1); null for no answer. */
  stance: Stance | null;
  /** Present only for a note whose member is not an active agent member of the room. */
  outside_roster?: true;
}

export interface OpenAgenda {
  agenda_id: string;
  /** Latest recorded stage before the chair seal. */
  stage: 'agenda' | 'blind_r1' | 'cross_r2';
  opened_by: string;
  opened_at: string;
  owner_report_ref: string | null;
  seats: CouncilSeat[];
  /** Counts only. Stances are the seats' own words and are counted separately. */
  counts: { seats: number; answered: number; no_answer: number };
  stances: { assent: number; dissent: number; unknown: number };
}

export interface CouncilSection {
  measured: boolean;
  not_measured?: string;
  /** Open agendas (agenda recorded, no chair seal) in this room; null when not measured. */
  open_total: number | null;
  agendas: OpenAgenda[];
}

export interface BriefReceipt {
  id: string;
  recorded_at: string;
  verifier_id: string;
  producer_id: string | null;
  task_id: string | null;
  attempt_id: string | null;
  lease_epoch: string | null;
  /** Stored public verdict. */
  disposition: 'PASS' | 'HOLD';
  /** true: author and verifier method lineages differ; false: same lineage; null: a lineage is missing or malformed (not measured). */
  independent_by_lineage: boolean | null;
}

export interface ReceiptSection {
  measured: boolean;
  not_measured?: string;
  /** Counts of stored receipts in this room; null when not measured. Separate from each receipt's disposition. */
  total: number | null;
  pass: number | null;
  hold: number | null;
  receipts: BriefReceipt[];
}

function absent(error: unknown): boolean {
  return /no such table/i.test(String((error as { message?: unknown })?.message ?? error));
}

function num(value: unknown): number {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? n : 0;
}

function iso(value: number | string): string {
  const n = typeof value === 'number' ? value : Number(value);
  const t = Number.isFinite(n) ? n : Date.parse(String(value));
  return Number.isFinite(t) ? new Date(t).toISOString() : String(value);
}

function parse(json: string): unknown {
  try { return JSON.parse(json) as unknown; } catch { return null; }
}

function field(value: unknown, key: string): unknown {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>)[key] : undefined;
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/** a. The owner's latest words in this room, verbatim, newest first. */
export async function ownerWords(db: Database, room: string): Promise<OwnerWords> {
  const [rows, count] = await Promise.all([
    db.prepare(`SELECT id, version, created_at, thread_id, text FROM message_current
      WHERE room_id=? AND actor_id=? ORDER BY seq DESC LIMIT ?`).bind(room, OWNER_PRINCIPAL, OWNER_WORDS_LIMIT)
      .all<{ id: string; version: number; created_at: string; thread_id: string | null; text: string }>(),
    db.prepare('SELECT count(*) AS n FROM messages WHERE room_id=? AND actor_id=?').bind(room, OWNER_PRINCIPAL).first<{ n: number }>(),
  ]);
  return {
    owner_principal_id: OWNER_PRINCIPAL,
    total: num(count?.n),
    messages: rows.results.map(row => ({
      id: row.id, version: num(row.version), created_at: row.created_at, thread_id: row.thread_id ?? null, text: row.text,
    })),
  };
}

interface NoteLike { member_id: string; stance: Stance }

function notesOf(payload: unknown): NoteLike[] {
  const notes = field(payload, 'notes');
  if (!Array.isArray(notes)) return [];
  const out: NoteLike[] = [];
  for (const note of notes) {
    const member = str(field(note, 'member_id'));
    const stance = field(note, 'stance');
    if (member && (stance === 'assent' || stance === 'dissent' || stance === 'unknown')) out.push({ member_id: member, stance });
  }
  return out;
}

/** Seat ids are compared without an `agent:` prefix, case-insensitively; the roster spelling is shown. */
function seatKey(id: string): string {
  return id.replace(/^agent:/i, '').toLowerCase();
}

/**
 * c. Open council agendas with every seat's answer state. The agenda record stores no roster,
 * so the roster is the room's active members with the agent role, plus any member who wrote a note.
 */
export async function councilAgendas(db: Database, room: string): Promise<CouncilSection> {
  let rows: { agenda_id: string; actor_id: string; recorded_at: number | string; payload_json: string }[];
  let total: { n: number } | null;
  try {
    [rows, total] = await Promise.all([
      db.prepare(`SELECT a.agenda_id, a.actor_id, a.recorded_at, a.payload_json FROM council_records a
        WHERE a.room_id=? AND a.stage='agenda' AND NOT EXISTS (SELECT 1 FROM council_records s
          WHERE s.room_id=a.room_id AND s.agenda_id=a.agenda_id AND s.stage='sealed')
        ORDER BY a.recorded_at DESC, a.agenda_id DESC LIMIT ?`).bind(room, COUNCIL_LIMIT)
        .all<{ agenda_id: string; actor_id: string; recorded_at: number | string; payload_json: string }>().then(r => r.results),
      db.prepare(`SELECT count(*) AS n FROM council_records a WHERE a.room_id=? AND a.stage='agenda'
        AND NOT EXISTS (SELECT 1 FROM council_records s WHERE s.room_id=a.room_id AND s.agenda_id=a.agenda_id AND s.stage='sealed')`)
        .bind(room).first<{ n: number }>(),
    ]);
  } catch (error) {
    if (!absent(error)) throw error;
    return { measured: false, not_measured: 'table absent', open_total: null, agendas: [] };
  }
  const roster = rows.length === 0 ? [] : (await db.prepare(`SELECT m.principal_id FROM memberships m
      JOIN principals p ON p.id=m.principal_id JOIN principal_roles r ON r.principal_id=m.principal_id AND r.kind='agent'
      WHERE m.room_id=? AND m.active=1 AND p.active=1 ORDER BY m.principal_id`).bind(room).all<{ principal_id: string }>()).results
    .map(row => row.principal_id);
  const agendas: OpenAgenda[] = [];
  for (const row of rows) {
    const rounds = (await db.prepare(`SELECT stage, payload_json FROM council_records
      WHERE room_id=? AND agenda_id=? AND stage IN ('blind_r1','cross_r2')`).bind(room, row.agenda_id)
      .all<{ stage: string; payload_json: string }>()).results;
    const blind = rounds.find(r => r.stage === 'blind_r1');
    const cross = rounds.find(r => r.stage === 'cross_r2');
    const latest = new Map<string, { member: string; stance: Stance }>();
    for (const round of [blind, cross]) {
      if (!round) continue;
      for (const note of notesOf(parse(round.payload_json))) latest.set(seatKey(note.member_id), { member: note.member_id, stance: note.stance });
    }
    const seats: CouncilSeat[] = roster.map(principal => {
      const note = latest.get(seatKey(principal));
      return note ? { seat: principal, answer: 'answered' as const, stance: note.stance } : { seat: principal, answer: NO_ANSWER, stance: null };
    });
    const known = new Set(roster.map(seatKey));
    for (const [key, note] of latest) {
      if (!known.has(key)) seats.push({ seat: note.member, answer: 'answered', stance: note.stance, outside_roster: true });
    }
    const answered = seats.filter(seat => seat.answer === 'answered');
    agendas.push({
      agenda_id: row.agenda_id,
      stage: cross ? 'cross_r2' : blind ? 'blind_r1' : 'agenda',
      opened_by: row.actor_id,
      opened_at: iso(row.recorded_at),
      owner_report_ref: str(field(parse(row.payload_json), 'owner_report_ref')),
      seats,
      counts: { seats: seats.length, answered: answered.length, no_answer: seats.length - answered.length },
      stances: {
        assent: answered.filter(seat => seat.stance === 'assent').length,
        dissent: answered.filter(seat => seat.stance === 'dissent').length,
        unknown: answered.filter(seat => seat.stance === 'unknown').length,
      },
    });
  }
  return { measured: true, open_total: num(total?.n), agendas };
}

/** d. Newest verifier receipts with lineage independence where the stored observation allows it. */
export async function verifierReceipts(db: Database, room: string): Promise<ReceiptSection> {
  let rows: { id: string; principal_id: string; disposition: string; observation_json: string; recorded_at: number | string }[];
  let counts: { n: number; pass: number | null; hold: number | null } | null;
  try {
    [rows, counts] = await Promise.all([
      db.prepare(`SELECT id, principal_id, disposition, observation_json, recorded_at FROM verifier_receipts
        WHERE room_id=? ORDER BY recorded_at DESC, id DESC LIMIT ?`).bind(room, RECEIPT_LIMIT)
        .all<{ id: string; principal_id: string; disposition: string; observation_json: string; recorded_at: number | string }>().then(r => r.results),
      db.prepare(`SELECT count(*) AS n, sum(disposition='PASS') AS pass, sum(disposition='HOLD') AS hold
        FROM verifier_receipts WHERE room_id=?`).bind(room).first<{ n: number; pass: number | null; hold: number | null }>(),
    ]);
  } catch (error) {
    if (!absent(error)) throw error;
    return { measured: false, not_measured: 'table absent', total: null, pass: null, hold: null, receipts: [] };
  }
  const receipts = rows.map(row => {
    const observation = parse(row.observation_json);
    const author = lineageKey(field(observation, 'author_lineage') as MethodLineage | undefined);
    const verifier = lineageKey(field(observation, 'verifier_lineage') as MethodLineage | undefined);
    const epoch = field(field(observation, 'lease'), 'epoch');
    return {
      id: row.id,
      recorded_at: iso(row.recorded_at),
      verifier_id: row.principal_id,
      producer_id: str(field(observation, 'producer_id')),
      task_id: str(field(observation, 'task_id')),
      attempt_id: str(field(observation, 'attempt_id')),
      lease_epoch: str(epoch),
      disposition: row.disposition === 'PASS' ? 'PASS' as const : 'HOLD' as const,
      independent_by_lineage: author === null || verifier === null ? null : author !== verifier,
    };
  });
  return { measured: true, total: num(counts?.n), pass: num(counts?.pass), hold: num(counts?.hold), receipts };
}

/** b. Approval facts for the ledger: first approve review time, distinct approvers, and approved SUPERSEDED_BY sources. */
export async function decisionLedgerFacts(db: Database, ids: readonly string[]): Promise<Map<string, { approved_at: string | null; approved_by: string[]; supersedes: string[] }>> {
  const out = new Map<string, { approved_at: string | null; approved_by: string[]; supersedes: string[] }>();
  for (const id of ids) out.set(id, { approved_at: null, approved_by: [], supersedes: [] });
  if (ids.length === 0) return out;
  const marks = ids.map(() => '?').join(',');
  const args: Value[] = [...ids];
  const [reviews, edges] = await Promise.all([
    db.prepare(`SELECT target_id, reviewer_id, created_at FROM memory_reviews
      WHERE target_kind='item' AND verdict='approve' AND target_id IN (${marks}) ORDER BY created_at, reviewer_id`).bind(...args)
      .all<{ target_id: string; reviewer_id: string; created_at: string }>(),
    db.prepare(`SELECT src_id, dst_id FROM memory_edges
      WHERE type='SUPERSEDED_BY' AND review_state='approved' AND dst_id IN (${marks}) ORDER BY src_id`).bind(...args)
      .all<{ src_id: string; dst_id: string }>(),
  ]);
  for (const review of reviews.results) {
    const facts = out.get(review.target_id);
    if (!facts) continue;
    facts.approved_at ??= review.created_at;
    if (!facts.approved_by.includes(review.reviewer_id)) facts.approved_by.push(review.reviewer_id);
  }
  for (const edge of edges.results) out.get(edge.dst_id)?.supersedes.push(edge.src_id);
  return out;
}
