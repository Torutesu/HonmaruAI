import { env } from 'cloudflare:test';
import { beforeEach, expect, test } from 'vitest';
import { upsertMembership, upsertUser } from '../src/db.js';
import { listWorkspaceFiles } from '../src/harness/fileList.js';
import { handleFileReads } from '../src/harness/fileReadRoutes.js';

const orgId = 'personal:file-pins';
const userId = 'pin-reader';
const now = '2026-01-01T00:00:00.000Z';

function statement(sql, ...values) {
  return env.DB.prepare(sql).bind(...values);
}

beforeEach(async () => {
  await upsertUser(env.DB, { githubId: userId, login: userId, name: 'Reader' });
  await upsertMembership(env.DB, orgId, userId, 'admin');
});

async function addFile(id, {
  org = orgId, owner = userId, scope = 'workspace', createdAt = now, author = userId,
  kind = 'content', pin = true, origin, version = 1,
} = {}) {
  const writes = [statement(
    `INSERT INTO hx_workspace_files
     (org_id,id,scope,path,created_by,created_login,created_at,updated_at,current_version)
     VALUES (?,?,?,?,?,?,?,?,?)`,
    org, id, scope, id + '.txt', author, author, now, now, version,
  )];
  if (version > 0) {
    const content = kind === 'content';
    writes.push(statement(
      `INSERT INTO hx_workspace_file_versions
       (org_id,file_id,version,operation_id,kind,object_key,content_hash,content_type,size,created_by,created_login,created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      org, id, version, id, kind, content ? id : null, content ? 'hash' : null,
      content ? 'text/plain' : null, content ? 3 : null, author, author, now,
    ));
  }
  if (pin) writes.push(statement('INSERT INTO hx_file_pins VALUES (?,?,?,?)', org, owner, id, createdAt));
  if (origin) writes.push(statement('INSERT INTO hx_workspace_file_origins VALUES (?,?,?)', org, id, origin));
  await env.DB.batch(writes);
}

function readPins(db = env.DB) {
  const url = new URL('https://example.test/hx/files/pins');
  return handleFileReads(new Request(url), { DB: db }, url, { orgId, userId });
}

test('GET pins reads once and preserves file metadata and pin order', async () => {
  await upsertUser(env.DB, { githubId: 'other-reader', login: 'other-reader', name: 'Other reader' });
  await addFile('a-pin', { origin: 'agent' });
  await addFile('b-pin', { author: 'removed-author' });
  await addFile('z-pin', { origin: 'human', createdAt: '2025-12-31', version: 2 });
  await addFile('other-owner', { owner: 'other-reader' });
  await addFile('unstarred', { pin: false });
  await addFile('a-pin', { org: 'personal:other-workspace', origin: 'human' });
  await addFile('other-org', { org: 'personal:other-workspace' });

  const { files } = await listWorkspaceFiles(env.DB, { orgId, userId, scope: null });
  const byId = new Map(files.map(file => [file.id, file]));
  let reads = 0;
  const db = {
    prepare(sql) {
      reads++;
      return env.DB.prepare(sql);
    },
  };
  const response = await readPins(db);
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('private, no-store');
  expect(await response.json()).toEqual({ pins: ['z-pin', 'a-pin', 'b-pin'].map(id => byId.get(id)) });
  expect(reads).toBe(1);
});

test('pins follow live scope access and hide unavailable versions', async () => {
  await upsertUser(env.DB, { githubId: 'pin-peer', login: 'pin-peer', name: 'Peer' });
  await upsertMembership(env.DB, orgId, 'pin-peer', 'member');
  await env.DB.batch([
    statement("INSERT INTO businesses (org_id,slug,name,private,created_at) VALUES (?,'private','Private',1,?)", orgId, now),
    statement("INSERT INTO businesses (org_id,slug,name,created_at) VALUES (?,'room','Room',?)", orgId, now),
    statement(`INSERT INTO custom_agents (org_id,id,handle,name,instructions,scope,owner_login,created_at,updated_at)
     VALUES (?,'personal','personal','Personal','','personal',?,?,?)`, orgId, userId, now, now),
    ...['b:private', 'g:private'].map(scope =>
      statement('INSERT INTO conversation_members (org_id,channel,login,added_at) VALUES (?,?,?,?)', orgId, scope, userId, now)),
  ]);
  await addFile('private-room', { scope: 'b:private' });
  await addFile('group', { scope: 'g:private' });
  await addFile('dm', { scope: 'dm:pin-peer|pin-reader' });
  await addFile('room', { scope: 'b:room' });
  await addFile('agent', { scope: 'ag:personal|pin-reader' });
  await addFile('deleted', { kind: 'deleted' });
  await addFile('uncommitted', { version: 0 });
  await addFile('purged');
  await addFile('visible');
  await statement(
    "INSERT INTO hx_workspace_file_purges (org_id,file_id,version,created_by,created_at,reason) VALUES (?,'purged',1,?,?,'test')",
    orgId, userId, now,
  ).run();

  const ids = async () => (await (await readPins()).json()).pins.map(file => file.id);
  expect(await ids()).toEqual(['agent', 'dm', 'group', 'private-room', 'room', 'visible']);
  await env.DB.batch([
    statement('DELETE FROM conversation_members WHERE org_id=? AND login=?', orgId, userId),
    statement("DELETE FROM memberships WHERE org_id=? AND user_github_id='pin-peer'", orgId),
    statement("INSERT INTO hx_room_access (org_id,channel,version,deleted_at) VALUES (?,'b:room',1,?)", orgId, now),
    statement("UPDATE custom_agents SET deleted_at=? WHERE org_id=? AND id='personal'", now, orgId),
  ]);
  expect(await ids()).toEqual(['visible']);
  await statement(
    'INSERT INTO workspace_deletions (org_id,due_at,requested_by,requested_at,purge_started_at) VALUES (?,?,?,?,?)',
    orgId, now, userId, now, now,
  ).run();
  expect(await ids()).toEqual([]);
});

test('a failed pins read rejects and a later request can retry', async () => {
  await addFile('pin');
  const failure = new Error('Injected database read failure');
  const db = { prepare: () => ({ bind: () => ({ all: async () => { throw failure; } }) }) };
  await expect(readPins(db)).rejects.toBe(failure);
  expect((await (await readPins()).json()).pins.map(file => file.id)).toEqual(['pin']);
});
