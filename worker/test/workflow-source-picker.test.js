import { env } from 'cloudflare:test';
import { beforeEach, expect, test } from 'vitest';
import { createSession } from '../src/db.js';
import worker from '../src/index.js';

const orgId = 'picker-workspace';
const path = `/workflows/wf/source?orgId=${orgId}&candidates=1`;
let token;

const statement = (sql, ...args) => env.DB.prepare(sql).bind(...args);
const room = (slug, isPrivate = 0, org = orgId) => statement(
  'INSERT INTO businesses(org_id,slug,name,private,created_at) VALUES(?1,?2,?2,?3,\'now\')',
  org, slug, isPrivate
);
const root = (id, channel, { org = orgId, parent = null, kind = 'message', deleted = null } = {}) => statement(
  'INSERT INTO channel_messages(id,org_id,channel,body,created_at,parent_id,kind,deleted_at) VALUES(?1,?2,?3,?1,\'now\',?4,?5,?6)',
  id, org, channel, parent, kind, deleted
);
const join = (channel, org = orgId) => statement(
  "INSERT INTO conversation_members(org_id,channel,login,added_at) VALUES(?1,?2,'picker','now')",
  org, channel
);

beforeEach(async () => {
  await env.DB.batch([
    statement("INSERT INTO users(github_id,login,created_at) VALUES('picker','picker','now'),('peer','peer','now')"),
    statement("INSERT INTO memberships(org_id,user_github_id,role,created_at) VALUES(?1,'picker','member','now'),(?1,'peer','guest','now')", orgId),
    statement("INSERT INTO org_settings(org_id,mode,updated_by,updated_at) VALUES(?1,'harness','picker','now')", orgId),
    statement(`INSERT INTO hx_workflows(id,org_id,name,trigger,steps,created_by,created_at,updated_at)
      VALUES('wf',?1,'Picker','{"type":"manual"}','[{"type":"approval","to":"picker","title":"Approve","summary":"Review"}]','picker','now','now')`, orgId),
  ]);
  token = await createSession(env.DB, 'picker', 'email-auth');
});

function getSource(db = env.DB, suffix = '') {
  return worker.fetch(new Request(`https://example.test${path}${suffix}`, {
    headers: { 'x-session-token': token },
  }), { ...env, DB: db }, { waitUntil() {} });
}

test('source picker checks one Room batch per page and keeps the raw thread cursor', async () => {
  // The 50th newest row is denied. It must still anchor the next page.
  await env.DB.batch([
    room('older'), root('older', 'b:older'),
    room('hidden', 1), root('hidden', 'b:hidden'),
    ...Array.from({ length: 49 }, (_, index) => [room(`room-${index}`), root(`root-${index}`, `b:room-${index}`)]).flat(),
  ]);
  let roomReads = 0;
  const db = {
    prepare(sql) {
      if (/\bFROM businesses\b/i.test(sql)) roomReads++;
      return env.DB.prepare(sql);
    },
    batch: statements => env.DB.batch(statements),
  };
  const first = await getSource(db);
  expect(first.status).toBe(200);
  const page = await first.json();
  expect(page.candidates.map(row => row.id)).toEqual(Array.from({ length: 49 }, (_, index) => `root-${48 - index}`));
  const { cursor } = await statement("SELECT rowid AS cursor FROM channel_messages WHERE org_id=?1 AND id='hidden'", orgId).first();
  expect(page.nextCursor).toBe(cursor);
  expect(roomReads).toBe(1);

  const nextPage = await (await getSource(env.DB, `&before=${page.nextCursor}`)).json();
  expect(nextPage).toMatchObject({ candidates: [{ id: 'older', channel: 'b:older', body: 'older', createdAt: 'now' }], nextCursor: null });
  expect((await getSource(env.DB, '&before=1.5')).status).toBe(400);
});

test('source picker preserves Room and non-Room permissions in a workspace with guests', async () => {
  const group = 'g:0123456789abcdef';
  await env.DB.batch([
    room('public'), room('private', 1), join('b:private'),
    room('denied', 1), join('b:denied', 'other'),
    room('tombstone'), room('Malformed'), room('other', 0, 'other'), join(group),
    statement("INSERT INTO hx_room_access(org_id,channel,version,deleted_at) VALUES(?1,'b:tombstone',1,'now')", orgId),
    root('public', 'b:public'), root('private', 'b:private'), root('denied', 'b:denied'),
    root('tombstone', 'b:tombstone'), root('malformed', 'b:Malformed'), root('other-room', 'b:other'),
    root('other-org', 'b:public', { org: 'other' }), root('deleted', 'b:public', { deleted: 'now' }),
    root('reply', 'b:public', { parent: 'public' }), root('ai', 'b:public', { kind: 'ai' }),
    root('dm', 'dm:peer|picker'), root('group', group), root('other-dm', 'dm:peer|stranger'),
  ]);
  const ids = async () => {
    const response = await getSource();
    expect(response.status).toBe(200);
    return (await response.json()).candidates.map(row => row.id);
  };
  expect(await ids()).toEqual(['group', 'dm', 'private', 'public']);
  await statement("DELETE FROM conversation_members WHERE org_id=?1 AND channel='b:private' AND login='picker'", orgId).run();
  expect(await ids()).toEqual(['group', 'dm', 'public']);

  await join('b:public').run();
  const demote = statement("UPDATE memberships SET role=' GuEsT ' WHERE org_id=?1 AND user_github_id='picker'", orgId);
  const response = await getSource({
    prepare(sql) {
      const query = env.DB.prepare(sql);
      if (!sql.startsWith('SELECT rowid AS cursor')) return query;
      return { bind: (...args) => ({ async all() {
        const page = await query.bind(...args).all();
        await demote.run();
        return page;
      } }) };
    },
    batch: statements => env.DB.batch(statements),
  });
  expect(response.status).toBe(200);
  expect((await response.json()).candidates).toEqual([]);
  expect((await getSource()).status).toBe(403);
});

async function seedRoomAndDm() {
  await env.DB.batch([room('private', 1), join('b:private'), root('private', 'b:private'), root('dm', 'dm:peer|picker')]);
}

function withRoomRead(read) {
  return {
    prepare(sql) {
      const query = env.DB.prepare(sql);
      if (!/\bFROM businesses\b/i.test(sql)) return query;
      return { bind: (...args) => ({ all: () => read(query.bind(...args)) }) };
    },
    batch: statements => env.DB.batch(statements),
  };
}

test.each([false, true])('source picker retries once and reads current access after an interruption (revoked: %s)', async revoked => {
  await seedRoomAndDm();
  let reads = 0;
  const db = withRoomRead(async query => {
    if (++reads === 1) {
      if (revoked) await statement("DELETE FROM conversation_members WHERE org_id=?1 AND channel='b:private' AND login='picker'", orgId).run();
      throw new Error('Room read interrupted');
    }
    return query.all();
  });
  const response = await getSource(db);
  expect(response.status).toBe(200);
  expect((await response.json()).candidates.map(row => row.id)).toEqual(revoked ? ['dm'] : ['dm', 'private']);
  expect(reads).toBe(2);
});

test('source picker reports a persistent failure without returning a partial page and recovers on refresh', async () => {
  await seedRoomAndDm();
  let reads = 0;
  const db = withRoomRead(async () => {
    reads++;
    throw new Error('Room read interrupted');
  });
  const response = await getSource(db);
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({ message: 'Could not load source threads. Try refreshing.' });
  expect(reads).toBe(2);

  const refreshed = await getSource();
  expect(refreshed.status).toBe(200);
  expect((await refreshed.json()).candidates.map(row => row.id)).toEqual(['dm', 'private']);
});

test('source picker treats a successful empty Room read as a denial without retrying', async () => {
  await seedRoomAndDm();
  let reads = 0;
  const db = withRoomRead(async () => {
    reads++;
    return { results: [] };
  });
  const response = await getSource(db);
  expect(response.status).toBe(200);
  expect((await response.json()).candidates.map(row => row.id)).toEqual(['dm']);
  expect(reads).toBe(1);
});
