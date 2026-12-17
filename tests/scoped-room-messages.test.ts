import assert from 'node:assert/strict';
import test from 'node:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { z } from 'zod';
import { harness } from '../scripts/local-harness.ts';

const project = 'room_project_fixture';
const main = 'room_main';
const resultSchema = z.object({
  ok: z.boolean(),
  data: z.object({ messages: z.array(z.object({ text: z.string(), room_id: z.string() })).optional() }).optional(),
  error: z.object({ code: z.string() }).optional(),
  meta: z.object({ next_cursor: z.string().nullable().optional(), replayed: z.boolean().optional() }).optional(),
});

async function setup(enabled = true) {
  const app = await harness({
    through: 9, bindings: enabled ? { WORKROOM_ADDITIONAL_MESSAGE_ROOM: project } : {},
    outboundService: () => new Response(null, { status: 204 }),
  });
  await app.db.batch([
    app.db.prepare('INSERT INTO rooms(id) VALUES (?), (?)').bind(project, 'room_other_fixture'),
    app.db.prepare(`INSERT INTO memberships(principal_id,room_id,can_post) VALUES
      ('synthetic:alpha',?,1), ('synthetic:reader',?,0), ('synthetic:alpha','room_other_fixture',1)`).bind(project, project),
    app.db.prepare("INSERT INTO webhooks(principal_id,url,secret,all_messages,created_at,updated_at) VALUES ('synthetic:beta','https://example.test','fixture',1,0,0)"),
    app.db.prepare("INSERT INTO agent_aliases(alias,principal_id) VALUES ('fixture-reader','synthetic:reader'), ('fixture-beta','synthetic:beta')"),
  ]).catch(async (error: unknown) => { await app.close(); throw error; });
  async function api(path: string, token = 'alpha', body?: object, key?: string) {
    const response = await app.mf.dispatchFetch(`http://127.0.0.1/api/v1${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: `Bearer local-${token}-fixture`, 'Content-Type': 'application/json', ...(key ? { 'Idempotency-Key': key } : {}) },
      body: body ? JSON.stringify({ schema_version: '1', ...body }) : undefined,
    });
    return { status: response.status, ...resultSchema.parse(await response.json()) };
  }
  return { ...app, api };
}

function messages(room: string) { return `/rooms/${room}/messages`; }

test('scope is off by default and an admitted room still needs its own active membership', async () => {
  const disabled = await setup(false);
  try { assert.equal((await disabled.api(messages(project))).status, 403); }
  finally { await disabled.close(); }
  const app = await setup();
  try {
    assert.equal((await app.api(messages(project), 'reader')).status, 200);
    assert.equal((await app.api(messages(project), 'beta')).status, 403);
    assert.equal((await app.api(messages('room_other_fixture'))).status, 403);
    assert.equal((await app.api(messages(project), 'reader', { text: 'read only' }, 'reader-key')).status, 403);
    assert.equal((await app.api(`/rooms/${project}/threads`, 'alpha', { title: 'G2' }, 'thread-key')).status, 403);
    await app.db.prepare("UPDATE memberships SET active=0 WHERE principal_id='synthetic:reader' AND room_id=?").bind(project).run();
    assert.equal((await app.api(messages(project), 'reader')).status, 403);
    assert.equal((await app.api(messages(main), 'reader')).status, 200);
  } finally { await app.close(); }
});

test('posts, operation receipts, paging and mention delivery are room scoped', async () => {
  const app = await setup();
  try {
    const key = 'project-post-001';
    const post = { text: '@fixture-reader @fixture-beta project one' };
    assert.equal((await app.api(messages(project), 'alpha', post, key)).status, 200);
    assert.equal((await app.api(messages(project), 'alpha', post, key)).meta?.replayed, true);
    assert.equal((await app.api(messages(main), 'alpha', post, key)).error?.code, 'IDEMPOTENCY_CONFLICT');
    assert.equal((await app.api(messages(project), 'alpha', { text: 'project two' }, 'project-post-002')).status, 200);
    assert.equal((await app.api(messages(main), 'alpha', { text: 'main post' }, 'main-post-001')).status, 200);

    const page = await app.api(`${messages(project)}?limit=1`, 'reader');
    assert.equal(page.data?.messages?.[0]?.room_id, project);
    const cursor = page.meta?.next_cursor;
    assert.ok(cursor);
    assert.equal((await app.api(`${messages(main)}?cursor=${cursor}`, 'reader')).status, 403);
    assert.equal((await app.api(`${messages(project)}?cursor=${cursor}`, 'alpha')).status, 403);
    assert.deepEqual((await app.api(`${messages(project)}?cursor=${cursor}`, 'reader')).data?.messages?.map(m => m.text), ['project two']);
    const notices = await app.db.prepare('SELECT m.room_id FROM webhook_outbox o JOIN messages m ON m.id=o.message_id').all<{ room_id: string }>();
    assert.deepEqual(notices.results.map((n: { room_id: string }) => n.room_id), [main]);
    const mentions = await app.db.prepare('SELECT principal_id FROM message_mentions').all<{ principal_id: string }>();
    assert.deepEqual(mentions.results.map((m: { principal_id: string }) => m.principal_id), ['synthetic:reader']);
    await app.db.prepare("UPDATE memberships SET active=0 WHERE principal_id='synthetic:alpha' AND room_id=?").bind(project).run();
    assert.equal((await app.api(`/operations/message.post/${key}`)).status, 403);
    assert.equal((await app.api('/operations/message.post/main-post-001')).status, 200);
  } finally { await app.close(); }
});

test('the actual MCP unread tools keep peek and mention cursors independent in each room', async () => {
  const app = await setup();
  const client = new Client({ name: 'scoped-room-tests', version: '1.0.0' }, { versionNegotiation: { mode: 'auto' } });
  try {
    assert.equal((await app.api(messages(main), 'alpha', { text: 'main' }, 'main-cursor-001')).status, 200);
    assert.equal((await app.api(messages(project), 'alpha', { text: '@fixture-reader project' }, 'project-cursor-001')).status, 200);
    await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', app.url), {
      requestInit: { headers: { Authorization: 'Bearer local-reader-fixture' } },
    }));
    async function unread(room: string, peek: boolean, mentions_only = false) {
      const r = await client.callTool({ name: 'workroom_unread', arguments: { schema_version: '1', room, peek, mentions_only } });
      const body = resultSchema.parse(r.structuredContent);
      return body.data?.messages?.map(m => m.text);
    }
    assert.deepEqual(await unread(project, true), ['@fixture-reader project']);
    assert.deepEqual(await unread(project, false, true), ['@fixture-reader project']);
    assert.deepEqual(await unread(project, false, true), []);
    assert.deepEqual(await unread(project, false), ['@fixture-reader project']);
    assert.deepEqual(await unread(project, true), []);
    assert.deepEqual(await unread(main, false), ['main']);
  } finally {
    await client.close();
    await app.close();
  }
});
