import type { Database } from './db.ts';

// CAP-REAL: what workroom_capabilities can actually measure about who is connected.
// Every value comes from a stored row. A missing signal is reported as not measured,
// never as false or 0: an agent that polls and reads nothing new leaves no trace.

export const CONNECTION_WINDOW_MS = 15 * 60_000;

export type SignalSource = 'read_cursor' | 'mention_cursor' | 'message_post' | 'credential_auth';

export interface MemberSignal {
  principal_id: string;
  /** principal_roles.kind; null when the principal has no role row. */
  kind: 'agent' | 'user' | null;
  can_post: boolean;
  /** Newest stored activity of this principal, any source, or null when none is stored. */
  last_seen_at: string | null;
  last_seen_source: SignalSource | null;
  seen_in_window: boolean;
}

export interface ConnectionSignals {
  /** true: at least one agent member shows stored activity inside the window. false: the room has no active agent member.
   * null: not measured (agent members exist but none left a signal; that is not proof they are disconnected). */
  agents_connected: boolean | null;
  agents_connected_basis: string;
  window_ms: number;
  measured_at: string;
  members_total: number;
  agent_members: number;
  agents_seen_in_window: number;
  members: MemberSignal[];
  /** Signal sources read for this report. */
  sources: SignalSource[];
  /** Sources that could not be read here, each with the reason. */
  not_measured: { source: SignalSource; reason: string }[];
}

interface MemberRow { principal_id: string; kind: string | null; can_post: number }
interface SeenRow { principal_id: string; t: number | string | null }

function missing(error: unknown): string | null {
  const text = String((error as { message?: unknown })?.message ?? error);
  if (/no such table/i.test(text)) return 'table not installed';
  if (/no such column/i.test(text)) return 'column not installed';
  return null;
}

function ms(value: number | string | null | undefined): number | null {
  if (value == null) return null;
  const n = typeof value === 'number' ? value : /^\d+$/.test(value) ? Number(value) : Date.parse(value);
  return Number.isFinite(n) ? n : null;
}

/** Newest activity per principal from every stored source. Absent tables/columns are listed, not guessed. */
export async function connectionSignals(db: Database, room: string, now = Date.now()): Promise<ConnectionSignals> {
  const members = (await db.prepare(`SELECT m.principal_id, r.kind, m.can_post
      FROM memberships m JOIN principals p ON p.id=m.principal_id
      LEFT JOIN principal_roles r ON r.principal_id=m.principal_id
      WHERE m.room_id=? AND m.active=1 AND p.active=1 ORDER BY m.principal_id`).bind(room).all<MemberRow>()).results;
  const sources: SignalSource[] = [];
  const notMeasured: { source: SignalSource; reason: string }[] = [];
  const newest = new Map<string, { t: number; source: SignalSource }>();
  const take = (source: SignalSource, rows: SeenRow[]) => {
    for (const row of rows) {
      const t = ms(row.t);
      if (t === null) continue;
      const prior = newest.get(row.principal_id);
      if (!prior || t > prior.t) newest.set(row.principal_id, { t, source });
    }
  };
  const read = async (source: SignalSource, sql: string, args: (string | number)[]) => {
    try {
      take(source, (await db.prepare(sql).bind(...args).all<SeenRow>()).results);
      sources.push(source);
    } catch (error) {
      const reason = missing(error);
      if (!reason) throw error;
      notMeasured.push({ source, reason });
    }
  };
  await read('read_cursor', 'SELECT principal_id, max(updated_at) AS t FROM read_cursors WHERE room_id=? GROUP BY principal_id', [room]);
  await read('mention_cursor', 'SELECT principal_id, max(updated_at) AS t FROM mention_cursors WHERE room_id=? GROUP BY principal_id', [room]);
  // Bounded to members: one indexed newest-first probe per member instead of a room-wide GROUP BY.
  try {
    const posts = await Promise.all(members.map(member => db.prepare(
      'SELECT actor_id AS principal_id, created_at AS t FROM messages WHERE room_id=? AND actor_id=? ORDER BY seq DESC LIMIT 1',
    ).bind(room, member.principal_id).first<SeenRow>()));
    take('message_post', posts.filter((row): row is SeenRow => row !== null));
    sources.push('message_post');
  } catch (error) {
    const reason = missing(error);
    if (!reason) throw error;
    notMeasured.push({ source: 'message_post', reason });
  }
  // 0083: throttled stamp of the last successful wrk_ credential authentication. Hosted OAuth tokens leave no stamp here.
  await read('credential_auth', 'SELECT principal_id, max(last_used_at) AS t FROM agent_credentials WHERE revoked_at IS NULL GROUP BY principal_id', []);
  const since = now - CONNECTION_WINDOW_MS;
  const rows: MemberSignal[] = members.map(member => {
    const seen = newest.get(member.principal_id);
    return {
      principal_id: member.principal_id,
      kind: member.kind === 'agent' || member.kind === 'user' ? member.kind : null,
      can_post: member.can_post === 1,
      last_seen_at: seen ? new Date(seen.t).toISOString() : null,
      last_seen_source: seen ? seen.source : null,
      seen_in_window: !!seen && seen.t >= since && seen.t <= now + 60_000,
    };
  });
  const agents = rows.filter(row => row.kind === 'agent');
  const seenAgents = agents.filter(row => row.seen_in_window).length;
  const agents_connected = agents.length === 0 ? false : seenAgents > 0 ? true : null;
  const basis = agents.length === 0
    ? 'measured: the room has no active member with the agent role'
    : seenAgents > 0
      ? `measured: ${seenAgents} agent member(s) left a stored signal within the last ${CONNECTION_WINDOW_MS / 60_000} minutes`
      : `not measured: no agent member left a stored signal within the last ${CONNECTION_WINDOW_MS / 60_000} minutes; a quiet poll leaves no trace, so this is not proof of disconnection`;
  return {
    agents_connected,
    agents_connected_basis: basis,
    window_ms: CONNECTION_WINDOW_MS,
    measured_at: new Date(now).toISOString(),
    members_total: rows.length,
    agent_members: agents.length,
    agents_seen_in_window: seenAgents,
    members: rows,
    sources,
    not_measured: notMeasured,
  };
}
