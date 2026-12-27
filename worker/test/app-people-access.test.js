import { env } from 'cloudflare:test';
import { beforeEach, expect, test, vi } from 'vitest';
import { appPeopleAccess } from '../src/harness/resourceAccess.js';

const orgId = 'app-people';
const appId = 'app';
const channel = 'b:room';
const people = () => appPeopleAccess(env.DB, orgId, appId);
const permissions = async () => Object.fromEntries((await people()).map(row => [row.login, row.permission]));

function instrumentReads(read) {
  return {
    prepare(sql) {
      return {
        bind(...args) {
          const statement = env.DB.prepare(sql).bind(...args);
          return {
            first: () => read(() => statement.first()),
            all: () => read(() => statement.all()),
          };
        },
      };
    },
  };
}

beforeEach(async () => {
  await env.DB.exec(`
    INSERT INTO hx_apps(id,org_id,name,table_id,definition,created_by,created_at,updated_at)
      VALUES ('app','app-people','App','table','{}','owner','2026','2026');
    INSERT INTO hx_app_access(org_id,app_id,visibility,version,room_channel)
      VALUES ('app-people','app','private',1,'b:room');
    INSERT INTO businesses(org_id,slug,name,private,created_at)
      VALUES ('app-people','room','Room',1,'2026'),('another-org','room','Room',0,'2026');
    INSERT INTO users(github_id,login,name,created_at) VALUES
      ('owner','owner','App owner','2026'),('admin','admin',NULL,'2026'),
      ('inside','inside',NULL,'2026'),('outside','outside',NULL,'2026'),
      ('denied','denied',NULL,'2026'),('editor','editor',NULL,'2026'),
      ('guest','guest',NULL,'2026'),('removed','removed',NULL,'2026');
    INSERT INTO memberships(org_id,user_github_id,role,created_at) VALUES
      ('app-people','owner','member','2026'),('app-people','admin',' ADMIN ','2026'),
      ('app-people','inside','member','2026'),('app-people','outside','member','2026'),
      ('app-people','denied','member','2026'),('app-people','editor','member','2026'),
      ('app-people','guest',' Guest ','2026'),('another-org','removed','member','2026');
    INSERT INTO conversation_members(org_id,channel,login,added_at) VALUES
      ('app-people','b:room','inside','2026'),('app-people','b:room','denied','2026'),
      ('app-people','b:room','guest','2026'),('app-people','b:room','removed','2026'),
      ('another-org','b:room','outside','2026');
    INSERT INTO hx_app_person_access(org_id,app_id,user_github_id,permission,updated_at) VALUES
      ('app-people','app','denied','none','2026'),('app-people','app','editor','edit','2026'),
      ('app-people','app','guest','edit','2026'),('app-people','app','removed','edit','2026');
  `.replaceAll('\n', ' '));
});

test('reads a private Room sharing roster in one statement with explicit overrides first', async () => {
  const read = vi.fn(operation => operation());
  const result = await appPeopleAccess(instrumentReads(read), orgId, appId);
  expect(result).toEqual([
    { userId: 'denied', login: 'denied', name: 'denied', role: 'member', canOverride: true, permission: 'none', explicit: true },
    { userId: 'editor', login: 'editor', name: 'editor', role: 'member', canOverride: true, permission: 'edit', explicit: true },
    { userId: 'admin', login: 'admin', name: 'admin', role: 'admin', canOverride: false, permission: 'none', explicit: false },
    { userId: 'inside', login: 'inside', name: 'inside', role: 'member', canOverride: true, permission: 'view', explicit: false },
    { userId: 'outside', login: 'outside', name: 'outside', role: 'member', canOverride: true, permission: 'none', explicit: false },
    { userId: 'owner', login: 'owner', name: 'App owner', role: 'member', canOverride: false, permission: 'none', explicit: false },
  ]);
  expect(read).toHaveBeenCalledTimes(1);
});

test('takes current Room visibility and membership without retaining revoked access', async () => {
  expect(await permissions()).toMatchObject({ inside: 'view', outside: 'none' });
  await env.DB.prepare('DELETE FROM conversation_members WHERE org_id=? AND channel=? AND login=?')
    .bind(orgId, channel, 'inside').run();
  expect(await permissions()).toMatchObject({ inside: 'none', outside: 'none' });
  await env.DB.prepare('UPDATE businesses SET private=0 WHERE org_id=? AND slug=?')
    .bind(orgId, 'room').run();
  expect(await permissions()).toEqual({
    admin: 'view', denied: 'none', editor: 'edit', inside: 'view', outside: 'view', owner: 'view',
  });
  await env.DB.prepare("INSERT INTO hx_room_access(org_id,channel,version,deleted_at) VALUES(?,?,1,'2026')")
    .bind(orgId, channel).run();
  expect(await permissions()).toEqual({
    admin: 'none', denied: 'none', editor: 'edit', inside: 'none', outside: 'none', owner: 'none',
  });
});

test('rejects inherited access from missing and noncanonical Rooms', async () => {
  await env.DB.prepare('DELETE FROM businesses WHERE org_id=? AND slug=?').bind(orgId, 'room').run();
  expect(await permissions()).toMatchObject({ inside: 'none', editor: 'edit' });
  await env.DB.prepare("INSERT INTO businesses(org_id,slug,name,private,created_at) VALUES(?,'Room','Room',0,'2026')")
    .bind(orgId).run();
  await env.DB.prepare("UPDATE hx_app_access SET room_channel='b:Room' WHERE org_id=? AND app_id=?")
    .bind(orgId, appId).run();
  expect(await permissions()).toMatchObject({ inside: 'none', editor: 'edit' });
});

test('keeps group DM and workspace or private App defaults', async () => {
  const group = 'g:0123456789abcdef';
  await env.DB.prepare("INSERT INTO conversation_members(org_id,channel,login,added_at) VALUES(?,?,'inside','2026')")
    .bind(orgId, group).run();
  await env.DB.prepare('UPDATE hx_app_access SET room_channel=? WHERE org_id=? AND app_id=?')
    .bind(group, orgId, appId).run();
  expect(await permissions()).toMatchObject({ inside: 'view', owner: 'none', admin: 'none', outside: 'none' });
  await env.DB.prepare('UPDATE hx_app_access SET room_channel=NULL WHERE org_id=? AND app_id=?')
    .bind(orgId, appId).run();
  expect(await permissions()).toMatchObject({ inside: 'none', owner: 'none', admin: 'none', editor: 'edit' });
  await env.DB.prepare('DELETE FROM hx_app_access WHERE org_id=? AND app_id=?').bind(orgId, appId).run();
  expect(await permissions()).toEqual({
    admin: 'edit', denied: 'none', editor: 'edit', inside: 'view', outside: 'view', owner: 'edit',
  });
  await env.DB.prepare("UPDATE hx_apps SET deleted_at='2026' WHERE org_id=? AND id=?").bind(orgId, appId).run();
  expect(await people()).toEqual([]);
});

test('does not return people or retry when the sharing roster read fails', async () => {
  const failed = vi.fn(async () => { throw new Error('D1 read failed'); });
  await expect(appPeopleAccess(instrumentReads(failed), orgId, appId)).rejects.toThrow('D1 read failed');
  expect(failed).toHaveBeenCalledTimes(1);
  const dropped = vi.fn(async () => ({}));
  expect(await appPeopleAccess(instrumentReads(dropped), orgId, appId)).toEqual([]);
  expect(dropped).toHaveBeenCalledTimes(1);
});
