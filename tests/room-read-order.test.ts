import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { harness } from '../scripts/local-harness.ts';

// Newest-first room read: workroom_room_read order="desc" and the "latest" resource.
let app: Awaited<ReturnType<typeof harness>>;
before(async () => { app = await harness(); });
after(async () => { await app?.close(); });

type Msg = { id: string; text: string };
type Page = { data: { messages: Msg[] }; meta: { next_cursor: string | null; has_more: boolean } };
async function post(key: string, text: string) {
  const response = await app.mf.dispatchFetch('http://127.0.0.1/api/v1/rooms/room_main/messages', { method: 'POST',
    headers: { Authorization: 'Bearer local-alpha-fixture', 'Content-Type': 'application/json', 'Idempotency-Key': key },
    body: JSON.stringify({ schema_version: '1', text }) });
  assert.equal(response.status, 200);
}
async function rpc(method: string, params: Record<string, unknown>, name: string) {
  const response = await app.mf.dispatchFetch('http://127.0.0.1/mcp', { method: 'POST',
    headers: { Authorization: 'Bearer local-alpha-fixture', 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': '2026-07-28', 'MCP-Method': method, 'Mcp-Name': name },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: { ...params, _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} } } }) });
  assert.equal(response.status, 200);
  return await response.json() as { result: { structuredContent: Page; isError: boolean; contents: { text: string }[] } };
}
const read = (args: Record<string, unknown>) =>
  rpc('tools/call', { name: 'workroom_room_read', arguments: { schema_version: '1', room: 'room_main', ...args } }, 'workroom_room_read');
async function all(args: Record<string, unknown>) {
  const out: Msg[] = [];
  let cursor: string | null = null;
  do {
    const r = await read({ ...args, limit: 2, ...(cursor ? { cursor } : {}) });
    assert.equal(r.result.isError, false, JSON.stringify(r));
    assert.ok(r.result.structuredContent.data.messages.length <= 2);
    out.push(...r.result.structuredContent.data.messages);
    cursor = r.result.structuredContent.meta.next_cursor;
  } while (cursor);
  return out;
}

test('room read order="desc" starts at the newest message and pages backwards', async () => {
  for (let n = 0; n < 5; n++) await post(`order-desc-${String(n).padStart(3, '0')}`, `order message ${n}`);
  const first = await read({ order: 'desc', limit: 2 });
  assert.equal(first.result.isError, false, JSON.stringify(first));
  assert.deepEqual(first.result.structuredContent.data.messages.map(m => m.text), ['order message 4', 'order message 3']);
  assert.equal(first.result.structuredContent.meta.has_more, true);
  const asc = await all({});
  const desc = await all({ order: 'desc' });
  assert.deepEqual(desc.map(m => m.id), asc.map(m => m.id).reverse());
  assert.equal(new Set(desc.map(m => m.id)).size, desc.length);
});

test('default order stays oldest first and cursors do not cross orders', async () => {
  const dflt = await read({ limit: 2 });
  const asc = await read({ order: 'asc', limit: 2 });
  assert.deepEqual(dflt.result.structuredContent.data, asc.result.structuredContent.data);
  const descCursor = (await read({ order: 'desc', limit: 1 })).result.structuredContent.meta.next_cursor!;
  assert.ok(descCursor);
  assert.equal((await read({ cursor: descCursor, limit: 1 })).result.isError, true);
  assert.equal((await read({ order: 'sideways' })).result.isError, true);
});

test('latest-messages resource returns the newest page', async () => {
  await post('order-latest-000', 'latest resource marker');
  const uri = 'workroom://rooms/room_main/messages';
  const r = await rpc('resources/read', { uri }, uri);
  const page = JSON.parse(r.result.contents[0]!.text) as Page;
  assert.equal(page.data.messages[0]!.text, 'latest resource marker');
});
