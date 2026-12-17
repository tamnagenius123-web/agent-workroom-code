import { z } from 'zod';
import { Fault, ROOM } from './contracts.ts';
import { AUTH } from './policy.ts';
import type { Database } from './db.ts';

export class Cursors {
  constructor(private db: Database, private principal: string) {}
  async save(kind: string, scope: object, payload: object, room = ROOM) {
    const id = crypto.randomUUID();
    const row = await this.db.prepare(`INSERT INTO page_tokens(id,principal_id,room_id,kind,scope_json,payload_json,created_at)
      SELECT ?,?,?,?,?,?,? WHERE EXISTS (${AUTH}) RETURNING id`)
      .bind(id,this.principal,room,kind,JSON.stringify(scope),JSON.stringify(payload),new Date().toISOString(),this.principal,room)
      .first<{ id: string }>();
    if (!row) throw new Fault('FORBIDDEN','Room access denied.',403);
    return id;
  }
  async load<T>(id: string, kind: string, scope: object, room = ROOM): Promise<T> {
    if (!z.uuid().safeParse(id).success) throw new Fault('INVALID_INPUT','Invalid cursor or receipt.');
    const row = await this.db.prepare('SELECT payload_json FROM page_tokens WHERE id=? AND principal_id=? AND room_id=? AND kind=? AND scope_json=? AND EXISTS ('+AUTH+')')
      .bind(id,this.principal,room,kind,JSON.stringify(scope),this.principal,room).first<{ payload_json: string }>();
    if (!row)
      throw new Fault('FORBIDDEN','Cursor or receipt access denied.',403);
    return JSON.parse(row.payload_json) as T;
  }
}
