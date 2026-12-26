import { env } from 'cloudflare:test';
import { expect, test } from 'vitest';
import { createSession, upsertMembership, upsertUser } from '../src/db.js';
import { mayUseTable, visibleResources } from '../src/harness/resourceAccess.js';
import { listTables } from '../src/harness/tables.js';
import worker from '../src/index.js';

const orgId = 'personal:table-directory';
const otherOrg = 'personal:other-directory';
const at = '2026-12-01T00:00:00.000Z';

async function member(id, role) {
  await upsertUser(env.DB, { githubId: id, login: id, name: id });
  await upsertMembership(env.DB, orgId, id, role);
  return createSession(env.DB, id, 'synthetic-token');
}

function directory(token, db = env.DB) {
  return worker.fetch(new Request(`https://example.com/tables?orgId=${orgId}`, {
    headers: { 'x-session-token': token },
  }), { ...env, DB: db });
}

test('table directory reads stay bounded above 100 tables', async () => {
  const token = await member('viewer', 'member');
  await env.DB.exec(`WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n<101)
    INSERT INTO hx_tables(id,org_id,name,columns,created_by,created_at,updated_at)
    SELECT 'table-'||n,'${orgId}','Table '||n,'[]','owner','${at}','${at}' FROM ids`.replace(/\n/g, ' '));
  await env.DB.prepare(`INSERT INTO hx_apps(id,org_id,name,table_id,definition,created_by,created_at,updated_at)
    SELECT 'app-'||id,org_id,name,id,'{}',created_by,created_at,updated_at FROM hx_tables WHERE org_id=?1`).bind(orgId).run();

  let tableReads = 0;
  const db = {
    prepare(sql) {
      if (/\b(?:hx_tables|hx_apps|hx_app_entities|hx_app_person_access)\b/.test(sql)) tableReads++;
      return env.DB.prepare(sql);
    },
    batch: statements => env.DB.batch(statements),
  };
  const response = await directory(token, db);
  expect(response.status).toBe(200);
  expect((await response.json()).tables).toHaveLength(101);
  expect(tableReads).toBeLessThanOrEqual(2);
});

async function table(id, createdAt = at, org = orgId) {
  await env.DB.prepare(`INSERT INTO hx_tables(id,org_id,name,columns,created_by,created_at,updated_at)
    VALUES (?1,?2,?1,'[]','owner',?3,?3)`).bind(id, org, createdAt).run();
}

async function app(id, tableId, { org = orgId, owner = 'owner', deletedAt = null } = {}) {
  await env.DB.prepare(`INSERT INTO hx_apps(id,org_id,name,table_id,definition,created_by,created_at,updated_at,deleted_at)
    VALUES (?1,?2,?1,?3,'{}',?4,?5,?5,?6)`).bind(id, org, tableId, owner, at, deletedAt).run();
}

async function roomTable() {
  await table('room-table', '2026-12-03T00:00:00.000Z');
  await app('room-app', 'room-table');
  await env.DB.prepare(`INSERT INTO businesses(org_id,slug,name,private,created_at)
    VALUES (?1,'private-room','Private room',1,?2)`).bind(orgId, at).run();
  await env.DB.prepare(`INSERT INTO conversation_members(org_id,channel,login,added_at)
    VALUES (?1,'b:private-room','viewer',?2)`).bind(orgId, at).run();
  await env.DB.prepare(`INSERT INTO hx_app_access(org_id,app_id,visibility,room_channel,version)
    VALUES (?1,'room-app','private','b:private-room',1)`).bind(orgId).run();
}

test('table directory matches scalar visibility and order across links, roles and revocations', async () => {
  const viewer = await member('viewer', 'member');
  const admin = await member('admin', 'admin');
  const owner = await member('owner', 'owner');
  const guest = await member('guest', 'guest');

  await roomTable();
  await table('shared', '2026-12-02T00:00:00.000Z');
  await table('standalone');
  await table('archived');
  await table('orphan');
  await table('foreign-table', at, otherOrg);
  await app('shared-app', 'shared');
  await app('archived-app', 'archived', { deletedAt: at });
  await app('foreign-app', 'standalone', { org: otherOrg, deletedAt: at });
  await app('guest-app', 'guest-table', { owner: 'guest' });
  await table('guest-table', '2026-12-01T01:00:00.000Z');

  await env.DB.prepare(`INSERT INTO hx_app_entities(org_id,app_id,entity_key,table_id) VALUES
    (?1,'room-app','shared','shared'),(?1,'foreign-app','orphan','orphan'),
    (?2,'foreign-app','standalone','standalone')`).bind(orgId, otherOrg).run();
  await env.DB.prepare(`INSERT INTO hx_app_person_access(org_id,app_id,user_github_id,permission,updated_at) VALUES
    (?1,'shared-app','viewer','none',?3),(?2,'room-app','viewer','none',?3)`).bind(orgId, otherOrg, at).run();

  async function check(token, id, expected) {
    const scalar = await visibleResources(await listTables(env.DB, orgId), t => mayUseTable(env.DB, orgId, t.id, id));
    const response = await directory(token);
    expect(response.status).toBe(200);
    expect((await response.json()).tables).toEqual(scalar);
    expect(scalar.map(t => t.id)).toEqual(expected);
  }

  await check(viewer, 'viewer', ['standalone', 'guest-table', 'room-table']);
  await check(admin, 'admin', ['standalone', 'guest-table']);
  await check(owner, 'owner', ['standalone', 'guest-table', 'shared', 'room-table']);
  expect(await mayUseTable(env.DB, orgId, 'guest-table', 'guest')).toBe(false);
  expect((await directory(guest)).status).toBe(403);

  await env.DB.prepare(`UPDATE hx_app_person_access SET permission='view'
    WHERE org_id=?1 AND app_id='shared-app' AND user_github_id='viewer'`).bind(orgId).run();
  await check(viewer, 'viewer', ['standalone', 'guest-table', 'shared', 'room-table']);
  await env.DB.prepare(`DELETE FROM conversation_members
    WHERE org_id=?1 AND channel='b:private-room' AND login='viewer'`).bind(orgId).run();
  await check(viewer, 'viewer', ['standalone', 'guest-table']);
  await env.DB.prepare(`INSERT INTO conversation_members(org_id,channel,login,added_at)
    VALUES (?1,'b:private-room','viewer',?2)`).bind(orgId, at).run();
  await env.DB.prepare(`INSERT INTO hx_room_access(org_id,channel,version,deleted_at)
    VALUES (?1,'b:private-room',1,?2)`).bind(orgId, at).run();
  await check(viewer, 'viewer', ['standalone', 'guest-table']);
});

test('a failed app or late room authorization read returns no table list', async () => {
  const token = await member('viewer', 'member');
  await table('standalone');
  await roomTable();
  for (const failingRead of ['FROM hx_apps app', 'SELECT 1 FROM businesses WHERE org_id']) {
    const db = {
      prepare(sql) {
        if (sql.includes(failingRead)) throw new Error('Synthetic authorization read failed');
        return env.DB.prepare(sql);
      },
      batch: statements => env.DB.batch(statements),
    };
    const response = await directory(token, db);
    expect(response.status).toBe(500);
    expect(await response.json()).not.toHaveProperty('tables');
  }
});
