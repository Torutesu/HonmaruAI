import { env } from 'cloudflare:test';
import { beforeEach, expect, test } from 'vitest';
import { callChatTool, CHAT_TOOLS } from '../src/mcpChatTools.js';
import { prepareConversationMessage, acceptConversationMessage } from '../src/conversationOperations.js';
import { resolveMcpConversation } from '../src/mcpConversation.js';
import { upsertUser, upsertMembership, upsertBusiness } from '../src/db.js';
import { postMessage } from '../src/channels.js';
import { listMembers } from '../src/team.js';
import { createApiToken } from '../src/mcp.js';
import { setMode } from '../src/harness/mode.js';
import { uploadFile, fileKey } from '../src/files.js';
import { runMinuteJobs, cancelScheduled } from '../src/later.js';
import { deliverMcpScheduledMessage } from '../src/mcpScheduled.js';
import { initializeRoomRoles } from '../src/harness/roomRoles.js';
import { sidebarSnapshot, saveSidebarIfVersion } from '../src/people-groups.js';
import sql from '../mcp-chat.sql?raw';

const orgId = 'personal:mcp-chat';
let actor;
let other;
const context = { waitUntil: promise => jobs.push(promise) };
let jobs;
const call = async (name, args, principal = actor) => {
  const out = await callChatTool(env, principal, name, args, new Request('https://example.com/mcp'), context);
  while (jobs.length) await jobs.shift();
  return out.structuredContent;
};
const seed = async (key, body, extra = {}) => (await postMessage(env.DB, { orgId, key, authorLogin: 'alex', body, ...extra })).row;

function listWithDb(prepare, args = {}, principal = actor) {
  return callChatTool({ ...env, DB: { prepare } }, principal, 'list_conversations', args, new Request('https://example.com/mcp'), context);
}

beforeEach(async () => {
  jobs = [];
  await env.DB.exec(sql.replace(/\n/g, ' '));
  for (const [githubId, login] of [['mcp-a', 'alex'], ['mcp-b', 'beth'], ['mcp-c', 'cara']]) {
    await upsertUser(env.DB, { githubId, login, name: login, locale: 'en' });
    await upsertMembership(env.DB, orgId, githubId, 'member');
  }
  await upsertBusiness(env.DB, orgId, { name: 'General', createdBy: 'mcp-a' });
  await upsertBusiness(env.DB, orgId, { name: 'Private', createdBy: 'mcp-a' });
  await env.DB.prepare('UPDATE businesses SET private=1 WHERE org_id=?1 AND slug=?2').bind(orgId, 'private').run();
  await env.DB.prepare('INSERT INTO conversation_members(org_id,channel,login,added_by,added_at) VALUES(?1,?2,?3,?3,?4)').bind(orgId, 'b:private', 'alex', new Date().toISOString()).run();
  actor = { orgId, githubId: 'mcp-a', login: 'alex', name: 'Alex', tokenId: 'token-a', scopes: ['chat:read', 'chat:write', 'chat:schedule', 'reactions:write', 'channels:write'] };
  actor.tokenId = (await createApiToken(env.DB, { orgId, githubId: actor.githubId, name: 'chat fixture', scopes: actor.scopes })).id;
  other = (await listMembers(env.DB, orgId, 'mcp-a')).find(m => m.login === 'beth');
});

test('MCP conversation listing reads the roster once for a page of rooms, including with guests', async () => {
  await upsertMembership(env.DB, orgId, 'mcp-c', 'guest');
  await upsertBusiness(env.DB, orgId, { name: 'Planning', createdBy: 'mcp-b' });
  await upsertBusiness(env.DB, orgId, { name: 'Archived', createdBy: 'mcp-b' });
  await upsertBusiness(env.DB, orgId, { name: 'Deleted', createdBy: 'mcp-b' });
  await upsertBusiness(env.DB, 'other-workspace', { name: 'Foreign', createdBy: 'mcp-b' });
  await env.DB.prepare("UPDATE businesses SET archived_at=created_at WHERE org_id=?1 AND slug='archived'").bind(orgId).run();
  await env.DB.prepare("INSERT INTO hx_room_access(org_id,channel,version,deleted_at) VALUES(?1,'b:deleted',1,'2026-01-01')").bind(orgId).run();

  let rosterReads = 0;
  const prepare = sql => {
    if (sql.includes(' AS userId')) rosterReads++;
    return env.DB.prepare(sql);
  };
  const principal = { ...actor, scopes: [...actor.scopes, 'chat:private'] };
  const page = await listWithDb(prepare, { limit: 3 }, principal);
  expect(page.structuredContent).toMatchObject({ conversations: [
    { id: 'b:general', private: false }, { id: 'b:planning', private: false },
  ] });
  const next = await listWithDb(prepare, { limit: 3, cursor: page.structuredContent.nextCursor }, principal);
  expect(next.structuredContent).toMatchObject({ conversations: [{ id: 'b:private', private: true }], nextCursor: null });
  expect(rosterReads).toBe(2);
});

test.each([
  ['archive', "UPDATE businesses SET archived_at=created_at WHERE org_id=?1 AND slug='general'", 'No accessible conversation.'],
  ['deletion', "INSERT INTO hx_room_access(org_id,channel,version,deleted_at) VALUES(?1,'b:general',1,'2026-01-01')", 'No accessible conversation.'],
  ['private membership removal', "DELETE FROM conversation_members WHERE org_id=?1 AND channel='b:private' AND login='alex'", 'No accessible conversation.'],
  ['a room becomes private', "UPDATE businesses SET private=1 WHERE org_id=?1 AND slug='general'", 'This connection requires the chat:private permission.'],
  ['role change', "UPDATE memberships SET role=' Guest ' WHERE org_id=?1 AND user_github_id='mcp-a'", 'Workspace access is no longer available.'],
  ['workspace removal', "DELETE FROM memberships WHERE org_id=?1 AND user_github_id='mcp-a'", 'Workspace access is no longer available.'],
  ['login change', "UPDATE users SET login='renamed' WHERE github_id=(SELECT user_github_id FROM memberships WHERE org_id=?1 AND user_github_id='mcp-a')", 'Workspace access is no longer available.'],
])('MCP conversation listing denies the page after %s during listing', async (change, update, error) => {
  const prepare = sql => {
    const statement = env.DB.prepare(sql);
    if (!sql.includes('WITH conversations AS')) return statement;
    return { bind: (...values) => ({ all: async () => {
      const page = await statement.bind(...values).all();
      await env.DB.prepare(update).bind(orgId).run();
      return page;
    } }) };
  };
  const principal = change === 'a room becomes private' ? actor : { ...actor, scopes: [...actor.scopes, 'chat:private'] };
  await expect(listWithDb(prepare, {}, principal)).rejects.toThrow(error);
});

test('MCP conversation listing rechecks rooms after a slow DM lookup', async () => {
  await seed('dm:alex|beth', 'hello');
  const principal = { ...actor, scopes: [...actor.scopes, 'chat:dm', 'chat:private'] };
  expect(await call('list_conversations', { type: 'dm' }, principal)).toEqual({
    conversations: [{ id: `dm:${other.ref}`, name: 'beth', type: 'dm', private: false }], nextCursor: null,
  });

  let rosterReads = 0;
  const prepare = sql => {
    const statement = env.DB.prepare(sql);
    if (!sql.includes(' AS userId') || ++rosterReads !== 2) return statement;
    return { bind: (...values) => ({ all: async () => {
      await env.DB.prepare("DELETE FROM conversation_members WHERE org_id=?1 AND channel='b:private' AND login='alex'").bind(orgId).run();
      return statement.bind(...values).all();
    } }) };
  };
  await expect(listWithDb(prepare, {}, principal)).rejects.toThrow('No accessible conversation.');
});

test('MCP conversation listing fails closed when the room authorization read drops', async () => {
  const dropped = new Error('Room authorization read dropped');
  const prepare = sql => {
    if (sql.includes('WITH member AS')) throw dropped;
    return env.DB.prepare(sql);
  };
  await expect(listWithDb(prepare, { type: 'channel' })).rejects.toBe(dropped);
});

test('MCP Room discovery is public-only and join/leave change the token owner membership without adding an Agent', async () => {
  await upsertBusiness(env.DB, orgId, { name: 'Planning', createdBy: 'mcp-b' });
  await env.DB.prepare("UPDATE businesses SET private=0 WHERE org_id=?1 AND slug='planning'").bind(orgId).run();
  await initializeRoomRoles(env.DB, orgId, 'b:planning', 'mcp-b');
  const first = await call('discover_public_rooms', { query: 'plan' });
  expect(first).toMatchObject({ total: 1, rooms: [{ channel: 'b:planning', name: 'Planning', joined: false }] });
  expect((await call('discover_public_rooms', { joined: true })).total).toBe(0);
  expect(await call('join_public_room', { conversationId: 'b:planning' })).toMatchObject({ joined: true, conversationId: 'b:planning' });
  expect((await call('discover_public_rooms', { joined: true })).rooms.map(room => room.channel)).toEqual(['b:planning']);
  expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM channel_agents WHERE org_id=?1 AND channel='b:planning'").bind(orgId).first('n')).toBe(0);
  expect(await call('leave_public_room', { conversationId: 'b:planning' })).toMatchObject({ left: true, conversationId: 'b:planning' });
  expect((await call('discover_public_rooms', { joined: true })).total).toBe(0);
  expect((await call('discover_public_rooms', {})).rooms.map(room => room.channel)).not.toContain('b:private');
});

test('MCP timeline list/get/count/read use personal Activity state and get is read-only', async () => {
  await upsertBusiness(env.DB, orgId, { name: 'General', createdBy: 'mcp-a' });
  const root = await seed('b:general', 'my thread');
  const reply = (await postMessage(env.DB, { orgId, key: 'b:general', authorLogin: 'beth', body: 'reply for alex', parentId: root.id })).row;
  const listed = await call('timeline_list', { limit: 20 });
  const item = listed.items.find(entry => entry.key === `m:${reply.id}`);
  expect(item).toMatchObject({ key: `m:${reply.id}`, unread: true, type: 'reply' });
  expect(await call('timeline_count', {})).toMatchObject({ unreadCount: 1, capped: false });
  expect(await call('timeline_get', { key: item.key })).toMatchObject({ item: { key: item.key, unread: true } });
  expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM activity_reads WHERE org_id=?1 AND login=?2').bind(orgId, 'alex').first('n')).toBe(0);
  expect(await call('timeline_read', { key: item.key })).toMatchObject({ items: [item.key] });
  expect(await call('timeline_pin', { key: item.key, pinned: true })).toMatchObject({ key: item.key, threadId: root.id, pinned: true, semantics: 'containing_thread' });
  expect(await env.DB.prepare('SELECT message_id FROM channel_thread_pins WHERE org_id=?1 AND user_id=?2').bind(orgId, 'mcp-a').first('message_id')).toBe(root.id);
  expect((await call('timeline_list', { unread: true })).items).toEqual([]);
  const unreadBefore = (await call('timeline_list', {}, { ...actor, githubId: 'mcp-b', login: 'beth', name: 'Beth' })).items.filter(entry => entry.unread);
  expect(unreadBefore.some(entry => entry.key === item.key)).toBe(false);
  const allReply = (await postMessage(env.DB, { orgId, key: 'b:general', authorLogin: 'beth', body: 'another reply', parentId: root.id })).row;
  expect(await call('timeline_read_all', {})).toMatchObject({ items: [`m:${allReply.id}`] });
  expect((await call('timeline_count', {})).unreadCount).toBe(0);
  expect(await call('timeline_pin', { key: `m:${allReply.id}`, pinned: false })).toMatchObject({ pinned: false });
  expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM channel_thread_pins WHERE org_id=?1 AND user_id=?2').bind(orgId, 'mcp-a').first('n')).toBe(0);
  const bethNotice = (await postMessage(env.DB, { orgId, key: 'b:general', authorLogin: 'cara', body: '@beth, please review this' })).row;
  const bethActor = { ...actor, githubId: 'mcp-b', login: 'beth', name: 'Beth' };
  const bethItem = (await call('timeline_list', {}, bethActor)).items.find(entry => entry.key === `m:${bethNotice.id}`);
  expect(bethItem).toBeTruthy();
  const secondPin = await call('timeline_pin', { key: bethItem.key, pinned: true }, bethActor);
  expect(secondPin.threadId).toBe(bethNotice.id);
  expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM channel_thread_pins WHERE org_id=?1 AND user_id=?2').bind(orgId, 'mcp-a').first('n')).toBe(0);
  expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM channel_thread_pins WHERE org_id=?1 AND user_id=?2').bind(orgId, 'mcp-b').first('n')).toBe(1);
});

test('MCP timeline honors token private and DM scopes and refuses inaccessible item keys', async () => {
  const privateRoot = await seed('b:private', 'private thread');
  const privateMessage = (await postMessage(env.DB, { orgId, key: 'b:private', authorLogin: 'beth', body: 'private reply', parentId: privateRoot.id })).row;
  const narrow = { ...actor, scopes: ['chat:read', 'chat:write'] };
  expect((await call('timeline_list', {}, narrow)).items.map(item => item.message.id)).not.toContain(privateMessage.id);
  await expect(call('timeline_get', { key: `m:${privateMessage.id}` }, narrow)).rejects.toThrow('No accessible Activity item');
  const expanded = { ...actor, scopes: [...actor.scopes, 'chat:private'] };
  expect((await call('timeline_list', {}, expanded)).items.some(item => item.message.id === privateMessage.id)).toBe(true);
});

test('MCP Room rename, archive, restore and archive listing preserve membership boundaries', async () => {
  await upsertBusiness(env.DB, orgId, { name: 'Roadmap', createdBy: 'mcp-b' });
  await initializeRoomRoles(env.DB, orgId, 'b:roadmap', 'mcp-b');
  await upsertBusiness(env.DB, orgId, { name: 'Simple Archive', createdBy: 'mcp-b' });
  await env.DB.prepare("UPDATE businesses SET archived_at='2026-01-01T00:00:00.000Z' WHERE org_id=?1 AND slug='simple-archive'").bind(orgId).run();
  await upsertBusiness(env.DB, orgId, { name: 'Private Vault', createdBy: 'mcp-b' });
  await env.DB.prepare("UPDATE businesses SET private=1 WHERE org_id=?1 AND slug='private-vault'").bind(orgId).run();
  await env.DB.prepare("INSERT INTO conversation_members(org_id,channel,login,added_by,added_at) VALUES(?1,'b:private-vault','beth','beth','joined')").bind(orgId).run();
  await initializeRoomRoles(env.DB, orgId, 'b:private-vault', 'mcp-b');
  expect((await call('list_archived_rooms', {})).rooms).toEqual([]);
  await expect(call('archive_room', { conversationId: 'b:private-vault' })).rejects.toThrow('No such accessible managed Room.');
  await expect(call('rename_room', { conversationId: 'b:roadmap', name: 'Plan' })).rejects.toThrow('Only a current Room member can rename it.');
  await call('join_public_room', { conversationId: 'b:roadmap' });
  expect(await call('rename_room', { conversationId: 'b:roadmap', name: 'Plan' })).toMatchObject({ name: 'Plan', version: 3 });
  expect(await call('archive_room', { conversationId: 'b:roadmap' })).toMatchObject({ archived: true, version: 4 });
  expect((await call('list_archived_rooms', { query: 'plan' })).rooms).toMatchObject([{ channel: 'b:roadmap', name: 'Plan' }]);
  expect((await call('list_archived_rooms', {})).rooms.map(room => room.channel)).not.toContain('b:private-vault');
  expect((await call('discover_public_rooms', {})).rooms.map(room => room.channel)).not.toContain('b:roadmap');
  expect(await call('unarchive_room', { conversationId: 'b:roadmap' })).toMatchObject({ archived: false, version: 5 });
  expect((await call('discover_public_rooms', { joined: true })).rooms.map(room => room.channel)).toContain('b:roadmap');
});

test('MCP Room rename, archive, restore and archive listing require chat:private for private Rooms', async () => {
  await initializeRoomRoles(env.DB, orgId, 'b:private', 'mcp-a');
  const room = () => env.DB.prepare("SELECT name,archived_at FROM businesses WHERE org_id=?1 AND slug='private'").bind(orgId).first();
  const expanded = { ...actor, scopes: [...actor.scopes, 'chat:private'] };
  await expect(call('rename_room', { conversationId: 'b:private', name: 'Leaked' })).rejects.toThrow('chat:private');
  await expect(call('archive_room', { conversationId: 'b:private' })).rejects.toThrow('chat:private');
  expect(await room()).toMatchObject({ name: 'Private', archived_at: null });
  expect(await call('rename_room', { conversationId: 'b:private', name: 'Vault' }, expanded)).toMatchObject({ name: 'Vault' });
  expect(await call('archive_room', { conversationId: 'b:private' }, expanded)).toMatchObject({ archived: true });
  expect((await call('list_archived_rooms', {})).rooms).toEqual([]);
  expect((await call('list_archived_rooms', {}, expanded)).rooms).toMatchObject([{ channel: 'b:private', name: 'Vault', private: true }]);
  await expect(call('unarchive_room', { conversationId: 'b:private' })).rejects.toThrow('chat:private');
  expect((await room()).archived_at).not.toBeNull();
  expect(await call('unarchive_room', { conversationId: 'b:private' }, expanded)).toMatchObject({ archived: false });
});

test('MCP Room settings expose managed defaults and update only requested settings under build authority', async () => {
  await initializeRoomRoles(env.DB, orgId, 'b:general', actor.githubId);
  expect(await call('get_room_settings', { conversationId: 'b:general' })).toMatchObject({
    conversationId: 'b:general', canEdit: true, settings: { name: 'General', color: 'teal', mentionedOnly: false, defaultAgentId: null, isDefault: true, fixedMembership: false, version: 1, responseVersion: 0 },
  });
  const updated = await call('update_room_settings', { conversationId: 'b:general', name: 'Operations', mentionedOnly: true, color: 'lake' });
  expect(updated.settings).toMatchObject({ name: 'Operations', color: 'lake', mentionedOnly: true, version: 2, responseVersion: 1 });
  expect(await env.DB.prepare("SELECT name FROM businesses WHERE org_id=?1 AND slug='general'").bind(orgId).first('name')).toBe('Operations');
  expect(await env.DB.prepare("SELECT color FROM hx_room_appearance WHERE org_id=?1 AND channel='b:general'").bind(orgId).first('color')).toBe('lake');
  await expect(call('update_room_settings', { conversationId: 'b:general', defaultAgentId: 'missing-agent' })).rejects.toThrow('Choose an agent available in this room');
  const at = new Date().toISOString();
  await env.DB.prepare("INSERT INTO custom_agents(org_id,id,handle,name,instructions,scope,owner_login,created_at,updated_at) VALUES (?1,'mcp-room-agent','mcp-room-agent','Room Agent','Plan.','team','alex',?2,?2)").bind(orgId, at).run();
  await env.DB.prepare("INSERT INTO channel_agents(org_id,channel,agent_id,added_by,added_at) VALUES (?1,'b:general','mcp-room-agent','alex',?2)").bind(orgId, at).run();
  const agentUpdate = await call('update_room_settings', { conversationId: 'b:general', defaultAgentId: 'mcp-room-agent' });
  expect(agentUpdate.settings).toMatchObject({ defaultAgentId: 'mcp-room-agent', version: 3, responseVersion: 2 });
});

test('MCP Room visibility changes are admin-only, versioned, Harness-only, and preserve members', async () => {
  await setMode(env.DB, orgId, 'harness', actor.githubId);
  actor.scopes = [...actor.scopes, 'chat:private'];
  await initializeRoomRoles(env.DB, orgId, 'b:private', actor.githubId);
  await env.DB.prepare("INSERT INTO conversation_members(org_id,channel,login,added_by,added_at) VALUES(?1,'b:private','beth','alex',?2)").bind(orgId, new Date().toISOString()).run();
  await initializeRoomRoles(env.DB, orgId, 'b:general', actor.githubId);
  await expect(call('set_room_privacy', { conversationId: 'b:general', scope: 'private', version: 1 })).rejects.toThrow('Default Rooms cannot change visibility.');
  expect(await env.DB.prepare("SELECT private FROM businesses WHERE org_id=?1 AND slug='general'").bind(orgId).first('private')).toBe(0);
  expect(await call('set_room_privacy', { conversationId: 'b:private', scope: 'private', version: 1 }))
    .toMatchObject({ conversationId: 'b:private', scope: 'private', version: 2 });
  const privateRoomActor = { ...actor, scopes: [...actor.scopes, 'chat:private'] };
  await expect(call('set_room_privacy', { conversationId: 'b:private', scope: 'public', version: 2 }, { ...actor, githubId: 'mcp-b', login: 'beth', scopes: [...actor.scopes, 'chat:private'] }))
    .rejects.toThrow('Only a room admin can change its visibility.');
  await expect(call('set_room_privacy', { conversationId: 'b:private', scope: 'public', version: 1 }, privateRoomActor))
    .rejects.toThrow('Room roles changed. Reload before saving.');
  expect(await call('set_room_privacy', { conversationId: 'b:private', scope: 'public', version: 2 }, privateRoomActor))
    .toMatchObject({ scope: 'public', version: 3 });
  await setMode(env.DB, orgId, 'simple', actor.githubId);
  await expect(call('set_room_privacy', { conversationId: 'b:private', scope: 'private', version: 3 }))
    .rejects.toThrow('Room visibility changes are available in Harness mode.');
});

test('MCP Room guidelines read and version updates use current membership and build authority', async () => {
  await setMode(env.DB, orgId, 'harness', actor.githubId);
  actor.scopes = [...actor.scopes, 'chat:private'];
  await initializeRoomRoles(env.DB, orgId, 'b:private', actor.githubId);
  expect(await call('get_room_guidelines', { conversationId: 'b:private' })).toMatchObject({
    conversationId: 'b:private', guidelines: { body: '', version: 0, updatedAt: null }, maxLength: 4096,
  });
  const saved = await call('update_room_guidelines', { conversationId: 'b:private', body: 'Route approvals through Finance.', version: 0 });
  expect(saved.guidelines).toMatchObject({ body: 'Route approvals through Finance.', version: 1 });
  expect(await call('get_room_guidelines', { conversationId: 'b:private' })).toMatchObject({ guidelines: { body: 'Route approvals through Finance.', version: 1 } });
  await expect(call('update_room_guidelines', { conversationId: 'b:private', body: 'Stale write.', version: 0 })).rejects.toThrow('The guidelines or room membership changed. Reload before saving.');
  await expect(call('update_room_guidelines', { conversationId: 'b:private', body: 'Not authorized.', version: 1 }, { ...actor, githubId: 'mcp-b', login: 'beth' })).rejects.toThrow('No accessible conversation.');
  const latest = await env.DB.prepare("SELECT body FROM audit_events WHERE org_id=?1 AND action='room.guidelines_changed' ORDER BY seq DESC LIMIT 1").bind(orgId).first();
  expect(latest.body).not.toContain('Route approvals through Finance.');
  await setMode(env.DB, orgId, 'simple', actor.githubId);
  await expect(call('get_room_guidelines', { conversationId: 'b:general' })).rejects.toThrow('Room guidelines are available in Harness mode.');
});

test('MCP Room mute is personal and reorder preserves the rest of the versioned sidebar', async () => {
  await initializeRoomRoles(env.DB, orgId, 'b:general', actor.githubId);
  expect(await call('set_room_muted', { conversationId: 'b:general', muted: true })).toMatchObject({ muted: true, level: 'mute' });
  expect(await env.DB.prepare('SELECT level FROM channel_prefs WHERE org_id=?1 AND login=?2 AND channel=?3').bind(orgId, 'alex', 'b:general').first('level')).toBe('mute');
  expect(await call('set_room_muted', { conversationId: 'b:general', muted: false })).toMatchObject({ muted: false, level: 'default' });
  expect(await env.DB.prepare('SELECT level FROM channel_prefs WHERE org_id=?1 AND login=?2 AND channel=?3').bind(orgId, 'alex', 'b:general').first()).toBeNull();
  const original = await sidebarSnapshot(env.DB, orgId, actor.login);
  await saveSidebarIfVersion(env.DB, orgId, actor.login, { ...original.sidebar, starred: ['b:general'], order: ['b:private', 'b:general'] }, original.version);
  const reordered = await call('reorder_rooms', { conversationIds: ['b:general'] });
  expect(reordered.reordered).toEqual(['b:general']);
  expect(reordered.sidebar.starred).toEqual(['b:general']);
  expect(reordered.sidebar.order).toEqual(['b:general', 'b:private']);
  await expect(call('reorder_rooms', { conversationIds: ['b:general', 'b:general'] })).rejects.toThrow('cannot contain duplicates');
  await expect(call('reorder_rooms', { conversationIds: ['dm:alex|beth'] })).rejects.toThrow('Only joined Rooms');
});

test('MCP Room reorder uses one permission read for 200 Rooms and preserves request order', async () => {
  const conversationIds = Array.from({ length: 200 }, (_, i) => `b:room-${199 - i}`);
  await env.DB.prepare(`INSERT INTO businesses (org_id,slug,name,created_at)
    SELECT ?1,substr(value,3),value,'2026-01-01' FROM json_each(?2)`).bind(orgId, JSON.stringify(conversationIds)).run();

  let calls = 0;
  const DB = { prepare: sql => { calls++; return env.DB.prepare(sql); } };
  const result = await callChatTool({ ...env, DB }, actor, 'reorder_rooms', { conversationIds });
  expect(result.structuredContent).toMatchObject({ reordered: conversationIds, sidebar: { order: conversationIds } });
  expect(calls).toBe(3);
});

test('MCP Room reorder reports the first invalid key and never writes a rejected request', async () => {
  const dm = 'dm:alex|beth';
  await upsertBusiness(env.DB, orgId, { name: 'Archived', createdBy: 'mcp-a' });
  await upsertBusiness(env.DB, orgId, { name: 'Deleted', createdBy: 'mcp-a' });
  await env.DB.prepare("UPDATE businesses SET archived_at=created_at WHERE org_id=?1 AND slug='archived'").bind(orgId).run();
  await env.DB.prepare("INSERT INTO hx_room_access(org_id,channel,version,deleted_at) VALUES(?1,'b:deleted',1,'2026-01-01')").bind(orgId).run();
  for (const [conversationIds, error] of [
    [['b:missing', dm], 'No accessible conversation.'],
    [['b:private', dm], 'This connection requires the chat:private permission.'],
    [[dm, 'b:missing'], 'Only joined Rooms can be reordered.'],
    [['b:general', dm, 'b:missing'], 'Only joined Rooms can be reordered.'],
    [['b:General'], 'No accessible conversation.'],
    [['b:general', 'b:archived'], 'No accessible conversation.'],
    [['b:general', 'b:deleted'], 'No accessible conversation.'],
  ]) {
    await expect(call('reorder_rooms', { conversationIds })).rejects.toThrow(error);
  }
  await expect(call('reorder_rooms', { conversationIds: ['b:general'] }, { ...actor, scopes: [] }))
    .rejects.toThrow('This connection requires the channels:write permission.');
  expect((await sidebarSnapshot(env.DB, orgId, actor.login)).version).toBeNull();
});

test('MCP Room reorder requires explicit seats for unrecognized roles and checks the current login', async () => {
  await upsertBusiness(env.DB, orgId, { name: 'Planning', createdBy: 'mcp-a' });
  await upsertBusiness(env.DB, orgId, { name: 'Ops', createdBy: 'mcp-a' });
  await upsertBusiness(env.DB, orgId, { name: 'Support', createdBy: 'mcp-a' });
  const conversationIds = ['b:planning', 'b:ops', 'b:support'];
  const reorder = (keys = conversationIds) => call('reorder_rooms', { conversationIds: keys });
  const setRole = role => env.DB.prepare('UPDATE memberships SET role=?3 WHERE org_id=?1 AND user_github_id=?2')
    .bind(orgId, actor.githubId, role).run();
  for (const role of ['legacy-role', '', '\tmember\t']) {
    await setRole(role);
    await expect(reorder()).rejects.toThrow('No accessible conversation.');
    expect((await sidebarSnapshot(env.DB, orgId, actor.login)).version).toBeNull();
  }
  await expect(reorder(['b:planning', 'dm:alex|beth'])).rejects.toThrow('No accessible conversation.');

  await setRole('legacy-role');
  await env.DB.prepare(`INSERT INTO conversation_members(org_id,channel,login,added_at)
    SELECT ?1,value,?2,'2026-01-01' FROM json_each(?3)`).bind(orgId, actor.login, JSON.stringify(conversationIds)).run();
  await expect(reorder()).resolves.toMatchObject({ reordered: conversationIds });
  await env.DB.prepare('DELETE FROM conversation_members WHERE org_id=?1 AND login=?2 AND channel IN (SELECT value FROM json_each(?3))')
    .bind(orgId, actor.login, JSON.stringify(conversationIds)).run();
  await setRole(' MEMBER ');
  await expect(reorder()).resolves.toMatchObject({ reordered: conversationIds });

  const before = await sidebarSnapshot(env.DB, orgId, actor.login);
  await setRole(' \tGuEsT\n');
  await expect(reorder()).rejects.toThrow('Workspace access is no longer available.');
  await setRole('member');
  await env.DB.prepare("UPDATE users SET login='renamed' WHERE github_id=?1").bind(actor.githubId).run();
  await expect(reorder()).rejects.toThrow('Workspace access is no longer available.');
  expect(await sidebarSnapshot(env.DB, orgId, actor.login)).toEqual(before);
});

test('MCP Room reorder cannot write after a role change removes implicit Room access', async () => {
  await upsertBusiness(env.DB, orgId, { name: 'Planning', createdBy: 'mcp-a' });
  const DB = { prepare(sql) {
    const statement = env.DB.prepare(sql);
    if (!sql.startsWith('INSERT INTO sidebar_prefs')) return statement;
    return { bind: (...values) => ({ run: async () => {
      await env.DB.prepare("UPDATE memberships SET role='legacy-role' WHERE org_id=?1 AND user_github_id=?2")
        .bind(orgId, actor.githubId).run();
      return statement.bind(...values).run();
    } }) };
  } };
  await expect(callChatTool({ ...env, DB }, actor, 'reorder_rooms', { conversationIds: ['b:planning'] }))
    .rejects.toThrow('No accessible conversation.');
  expect((await sidebarSnapshot(env.DB, orgId, actor.login)).version).toBeNull();
});

test('MCP Room reorder never starts a sidebar write when the permission read drops', async () => {
  const dropped = new Error('Room authorization read dropped');
  const DB = { prepare(sql) {
    if (sql.includes('WITH member AS')) return { bind: () => ({ all: async () => { throw dropped; } }) };
    throw new Error('Unexpected database call after authorization failed');
  } };
  await expect(callChatTool({ ...env, DB }, actor, 'reorder_rooms', { conversationIds: ['b:general'] })).rejects.toBe(dropped);
  expect((await sidebarSnapshot(env.DB, orgId, actor.login)).version).toBeNull();
});

test('MCP Room reorder retries with the latest sidebar after another device saves', async () => {
  let sidebarWrites = 0;
  const DB = { prepare(sql) {
    const statement = env.DB.prepare(sql);
    if (!/^(INSERT INTO|UPDATE) sidebar_prefs/.test(sql)) return statement;
    return { bind: (...values) => ({ run: async () => {
      if (++sidebarWrites === 1) {
        await saveSidebarIfVersion(env.DB, orgId, actor.login, { starred: ['b:private'], order: ['b:private'] }, null);
      }
      return statement.bind(...values).run();
    } }) };
  } };
  const result = await callChatTool({ ...env, DB }, actor, 'reorder_rooms', { conversationIds: ['b:general'] });
  expect(result.structuredContent.sidebar).toMatchObject({ starred: ['b:private'], order: ['b:general', 'b:private'] });
  expect(sidebarWrites).toBe(2);
});

test.each([false, true])('MCP Room reorder cannot write after Room access is revoked (existing sidebar: %s)', async existing => {
  if (existing) await saveSidebarIfVersion(env.DB, orgId, actor.login, { starred: ['b:general'] }, null);
  const before = await sidebarSnapshot(env.DB, orgId, actor.login);
  const principal = { ...actor, scopes: [...actor.scopes, 'chat:private'] };
  const DB = { prepare(sql) {
    const statement = env.DB.prepare(sql);
    if (!/^(INSERT INTO|UPDATE) sidebar_prefs/.test(sql)) return statement;
    return { bind: (...values) => ({ run: async () => {
      await env.DB.prepare("DELETE FROM conversation_members WHERE org_id=?1 AND channel='b:private' AND login=?2").bind(orgId, actor.login).run();
      return statement.bind(...values).run();
    } }) };
  } };
  await expect(callChatTool({ ...env, DB }, principal, 'reorder_rooms', { conversationIds: ['b:general', 'b:private'] }))
    .rejects.toThrow('No accessible conversation.');
  expect(await sidebarSnapshot(env.DB, orgId, actor.login)).toEqual(before);
});

test('MCP Room member list/add/remove uses opaque refs, room relations and admin safeguards', async () => {
  actor.scopes = [...actor.scopes, 'chat:private'];
  await initializeRoomRoles(env.DB, orgId, 'b:private', actor.githubId);
  const roster = await listMembers(env.DB, orgId, 'mcp-a');
  const alex = roster.find(member => member.login === 'alex');
  const cara = roster.find(member => member.login === 'cara');
  await expect(call('add_room_members', { conversationId: 'b:private', memberRefs: [cara.ref] }))
    .resolves.toMatchObject({ added: [cara.ref], relation: 'member', version: 2 });
  await upsertUser(env.DB, { githubId: 'mcp-d', login: 'drew', name: 'Drew', locale: 'en' });
  await upsertMembership(env.DB, orgId, 'mcp-d', 'guest');
  const drew = (await listMembers(env.DB, orgId, 'mcp-a')).find(member => member.login === 'drew');
  await expect(call('add_room_members', { conversationId: 'b:private', memberRefs: [drew.ref], relation: 'admin' }))
    .rejects.toThrow('A guest cannot become a room admin');
  await expect(call('add_room_members', { conversationId: 'b:private', memberRefs: [drew.ref], relation: 'admin' }, { ...actor, githubId: 'mcp-c', login: 'cara', name: 'Cara' }))
    .rejects.toThrow('Only a room admin can add another admin');
  expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM conversation_members WHERE org_id=?1 AND channel='b:private' AND login='drew'").bind(orgId).first('n')).toBe(0);
  const added = await call('add_room_members', { conversationId: 'b:private', memberRefs: [other.ref], relation: 'admin' });
  expect(added).toMatchObject({ added: [other.ref], relation: 'admin', version: 3 });
  const listed = await call('list_room_members', { conversationId: 'b:private' });
  expect(listed).toMatchObject({ version: 3, members: [
    { id: alex.ref, name: 'alex', type: 'person', relation: 'admin' },
    { id: other.ref, name: 'beth', type: 'person', relation: 'admin' },
    { id: cara.ref, name: 'cara', type: 'person', relation: 'member' },
  ] });
  expect(JSON.stringify(listed)).not.toContain('mcp-a');
  expect(JSON.stringify(listed)).not.toContain('mcp-b');
  const caraActor = { ...actor, githubId: 'mcp-c', login: 'cara', name: 'Cara' };
  await expect(call('remove_room_members', { conversationId: 'b:private', memberRefs: [other.ref] }, caraActor)).rejects.toThrow('Only a room admin');
  expect(await call('remove_room_members', { conversationId: 'b:private', memberRefs: [alex.ref] }, { ...actor, githubId: 'mcp-b', login: 'beth', name: 'Beth' }))
    .toMatchObject({ removed: [alex.ref], version: 4 });
  await expect(call('remove_room_members', { conversationId: 'b:private', memberRefs: [other.ref] }, { ...actor, githubId: 'mcp-b', login: 'beth', name: 'Beth' }))
    .rejects.toThrow('Keep at least one active human room admin');
});

test('member removal is advertised as a destructive MCP tool', () => {
  expect(CHAT_TOOLS.find(tool => tool.name === 'remove_room_members').annotations)
    .toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: true });
});

test('MCP Room Agent assignment is separate from human and Agent access grants', async () => {
  await setMode(env.DB, orgId, 'harness', actor.githubId);
  actor.scopes = [...actor.scopes, 'chat:private'];
  await env.DB.prepare("INSERT INTO conversation_members(org_id,channel,login,added_by,added_at) VALUES(?1,'b:private','beth','alex',?2)").bind(orgId, new Date().toISOString()).run();
  await initializeRoomRoles(env.DB, orgId, 'b:private', actor.githubId);
  const at = new Date().toISOString();
  await env.DB.prepare("INSERT INTO custom_agents(org_id,id,handle,name,instructions,scope,owner_login,created_at,updated_at) VALUES (?1,'mcp-room-agent','mcp-room-agent','Room Agent','Plan.','team','alex',?2,?2)").bind(orgId, at).run();
  await env.DB.prepare("INSERT INTO hx_agent_profiles(org_id,agent_id,access,people,updated_at) VALUES (?1,'mcp-room-agent','private','[]',?2)").bind(orgId,at).run();
  const plan=await call('get_room_agent_access',{conversationId:'b:private',agentId:'mcp-room-agent'});
  expect(plan.missingAccessMembers).toHaveLength(1);
  expect(plan.missingAccessMembers[0].name).toBe('beth');
  const beforePeople = await env.DB.prepare("SELECT COUNT(*) AS n FROM conversation_members WHERE org_id=?1 AND channel='b:private'").bind(orgId).first('n');
  expect(await call('add_room_agent', { conversationId: 'b:private', agentId: 'mcp-room-agent', grantAccessMemberRefs:[plan.missingAccessMembers[0].memberRef] }))
    .toMatchObject({ agentId: 'mcp-room-agent', added: true, granted:1, version: 2 });
  expect(await env.DB.prepare("SELECT 1 FROM hx_agent_members WHERE org_id=?1 AND agent_id='mcp-room-agent' AND user_id='mcp-b'").bind(orgId).first()).not.toBeNull();
  expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM channel_agents WHERE org_id=?1 AND channel='b:private' AND agent_id='mcp-room-agent'").bind(orgId).first('n')).toBe(1);
  expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM conversation_members WHERE org_id=?1 AND channel='b:private'").bind(orgId).first('n')).toBe(beforePeople);
  const member = { ...actor, githubId: 'mcp-b', login: 'beth', scopes: [...actor.scopes, 'chat:private'] };
  await expect(call('remove_room_agent', { conversationId: 'b:private', agentId: 'mcp-room-agent' }, member)).rejects.toThrow('Only a room admin can remove Agents.');
  expect(await call('remove_room_agent', { conversationId: 'b:private', agentId: 'mcp-room-agent' }))
    .toMatchObject({ agentId: 'mcp-room-agent', removed: true, version: 3 });
  await setMode(env.DB, orgId, 'simple', actor.githubId);
  await expect(call('add_room_agent', { conversationId: 'b:private', agentId: 'mcp-room-agent' }))
    .rejects.toThrow('Room Agent assignments are available in Harness mode.');
});

test('public grant cannot discover, search, or guess private and DM messages', async () => {
  await seed('b:general', 'needle public');
  const privateMessage = await seed('b:private', 'needle private');
  const dm = await seed('dm:alex|beth', 'needle dm');
  expect((await call('list_conversations', {})).conversations.map(c => c.id)).toEqual(['b:general']);
  expect((await call('search_messages', { query: 'needle' })).messages.map(m => m.body)).toEqual(['needle public']);
  await expect(call('get_message', { messageId: privateMessage.id })).rejects.toThrow('chat:private');
  await expect(call('get_message', { messageId: dm.id })).rejects.toThrow('chat:dm');
  await expect(call('read_channel', { conversationId: `dm:${other.ref}` })).rejects.toThrow('chat:dm');
  const expanded = { ...actor, scopes: [...actor.scopes, 'chat:private', 'chat:dm'] };
  expect((await call('search_messages', { query: 'needle' }, expanded)).messages).toHaveLength(3);
});

test('MCP forwarding quotes public Room messages and makes the retry idempotent', async () => {
  await upsertBusiness(env.DB, orgId, { name: 'Destination', createdBy: 'mcp-a' });
  const source = await seed('b:general', 'A public update\nwith a second line');
  const args = { messageId: source.id, destinationConversationId: 'b:destination', comment: 'Please review', requestId: 'forward-public-1' };
  const first = await call('forward_message', args);
  expect(first).toMatchObject({ privateSource: false, forwardedFrom: { messageId: source.id }, message: { channel: 'b:destination' } });
  expect(first.message.body).toContain('Please review');
  expect(first.message.body).toContain('> A public update\n> with a second line');
  expect(first.message.body).toContain('— alex, #General');
  expect(first.message.body).toContain(`/#/m/${source.id}/`);
  const retry = await call('forward_message', args);
  expect(retry.message.id).toBe(first.message.id);
  expect(retry.replayed).toBe(true);
  expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM channel_messages WHERE org_id=?1 AND channel='b:destination'").bind(orgId).first('n'))).toBe(1);
});

test('MCP forwarding never copies content from private Rooms, DMs, or groups', async () => {
  const expanded = { ...actor, scopes: [...actor.scopes, 'chat:private', 'chat:dm'] };
  const privateRoom = await seed('b:private', 'private-room-secret');
  const dm = await seed('dm:alex|beth', 'direct-message-secret');
  await env.DB.prepare("INSERT INTO conversation_members(org_id,channel,login,added_by,added_at) VALUES(?1,'g:0123456789abcdef','alex','alex','now'),(?1,'g:0123456789abcdef','beth','alex','now')").bind(orgId).run();
  const group = await seed('g:0123456789abcdef', 'group-message-secret');
  for (const [source, suffix] of [[privateRoom, 'private'], [dm, 'dm'], [group, 'group']]) {
    const forwarded = await call('forward_message', { messageId: source.id, destinationConversationId: 'b:general', comment: `Check ${suffix}`, requestId: `forward-${suffix}-1` }, expanded);
    expect(forwarded.privateSource).toBe(true);
    expect(forwarded.message.body).toContain(`Check ${suffix}`);
    expect(forwarded.message.body).toContain(`/#/m/${source.id}/`);
    expect(forwarded.message.body).not.toContain('private-room-secret');
    expect(forwarded.message.body).not.toContain('direct-message-secret');
    expect(forwarded.message.body).not.toContain('group-message-secret');
  }
});

test('MCP forwarding rejects inaccessible sources and same-conversation targets', async () => {
  const dm = await seed('dm:alex|beth', 'do not disclose');
  await expect(call('forward_message', { messageId: dm.id, destinationConversationId: 'b:general', comment: 'Review', requestId: 'forward-no-scope' }))
    .rejects.toThrow('chat:dm');
  const publicMessage = await seed('b:general', 'public');
  await expect(call('forward_message', { messageId: publicMessage.id, destinationConversationId: 'b:general', comment: '', requestId: 'forward-same-1' }))
    .rejects.toThrow('different destination');
});

test('MCP forwarding applies DLP before a destination message can be saved', async () => {
  const source = await seed('b:general', 'Routine update');
  const now = new Date().toISOString();
  await env.DB.prepare("INSERT INTO dlp_rules(id,org_id,name,kind,detector,action,created_by,created_at,updated_at) VALUES('block-forward-card',?1,'Card number','builtin','credit_card','block',?2,?3,?3)").bind(orgId, actor.githubId, now).run();
  await expect(call('forward_message', { messageId: source.id, destinationConversationId: 'b:private', comment: '4111 1111 1111 1111', requestId: 'forward-dlp-1' }, { ...actor, scopes: [...actor.scopes, 'chat:private'] }))
    .rejects.toThrow("can't be sent");
  expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM channel_messages WHERE org_id=?1 AND channel='b:private'").bind(orgId).first('n')).toBe(0);
});

test('MCP forward is an idempotent write tool and documents private-source behavior', () => {
  expect(CHAT_TOOLS.find(tool => tool.name === 'forward_message')).toMatchObject({
    scope: 'chat:write',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    inputSchema: { required: ['messageId', 'destinationConversationId', 'requestId'] },
  });
  expect(CHAT_TOOLS.find(tool => tool.name === 'forward_message').description).toContain('only a link is included');
});

test('search grant filter occurs before limit and cursor handles timestamp ties', async () => {
  const first = await seed('b:general', 'needle one');
  const second = await seed('b:general', 'needle two');
  await seed('b:private', 'needle hidden');
  await env.DB.prepare('UPDATE channel_messages SET created_at=?1 WHERE org_id=?2').bind('2026-10-01T00:00:00.000Z', orgId).run();
  const page = await call('search_messages', { query: 'needle', limit: 1 });
  expect(page.messages.map(m => m.id)).toEqual([second.id]);
  const next = await call('search_messages', { query: 'needle', limit: 1, cursor: page.nextCursor });
  expect(next.messages.map(m => m.id)).toEqual([first.id]);
  expect(next.nextCursor).toBeNull();
});

test('channel history pages preserve ties and do not mark messages read', async () => {
  const rows = [await seed('b:general', 'one'), await seed('b:general', 'two'), await seed('b:general', 'three')];
  await env.DB.prepare('UPDATE channel_messages SET created_at=?1 WHERE org_id=?2').bind('2026-10-01T00:00:00.000Z', orgId).run();
  const newest = await call('read_channel', { conversationId: 'b:general', limit: 2 });
  expect(newest.messages.map(m => m.id)).toEqual(rows.slice(1).map(r => r.id));
  expect(newest.messages[0].url).toContain(`#/m/${rows[1].id}/`);
  const oldest = await call('read_channel', { conversationId: 'b:general', limit: 2, cursor: newest.nextCursor });
  expect(oldest.messages.map(m => m.id)).toEqual([rows[0].id]);
  expect(await env.DB.prepare('SELECT 1 FROM channel_reads WHERE org_id=?1').bind(orgId).first()).toBeNull();
});

test('thread pages include parent and never accept parent from another channel', async () => {
  const parent = await seed('b:general', 'parent');
  await seed('b:general', 'reply one', { parentId: parent.id });
  await seed('b:general', 'reply two', { parentId: parent.id });
  const thread = await call('read_thread', { conversationId: 'b:general', threadId: parent.id, limit: 1 });
  expect(thread.parent.id).toBe(parent.id);
  expect(thread.replies).toHaveLength(1);
  expect(thread.nextCursor).toBeTruthy();
  await expect(call('read_thread', { conversationId: 'b:private', threadId: parent.id }, { ...actor, scopes: [...actor.scopes, 'chat:private'] })).rejects.toThrow('No accessible thread');
});

test('thread title, personal mute and personal pin are scoped to an accessible root', async () => {
  const root = await seed('b:general', 'Planning');
  expect(await call('rename_thread', { conversationId: 'b:general', threadId: root.id, title: 'Roadmap', version: 0 }))
    .toMatchObject({ threadId: root.id, title: 'Roadmap', version: 1 });
  await expect(call('rename_thread', { conversationId: 'b:general', threadId: root.id, title: 'Stale', version: 0 }))
    .rejects.toThrow('thread changed');
  expect(await call('set_thread_muted', { conversationId: 'b:general', threadId: root.id, muted: true })).toMatchObject({ muted: true });
  expect(await call('set_thread_muted', { conversationId: 'b:general', threadId: root.id, muted: false })).toMatchObject({ muted: false });
  expect(await call('set_thread_pin', { conversationId: 'b:general', threadId: root.id, pinned: true })).toMatchObject({ pinned: true });
  expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM channel_thread_pins WHERE org_id=?1 AND user_id=?2 AND message_id=?3').bind(orgId, actor.githubId, root.id).first('n')).toBe(1);
  await expect(call('set_thread_pin', { conversationId: 'b:private', threadId: root.id, pinned: true }, { ...actor, scopes: [...actor.scopes, 'chat:private'] })).rejects.toThrow('No accessible thread');
});

test('send retries persist once, reject changed payload and do not mark read or invoke AI', async () => {
  const args = { conversationId: 'b:general', body: '@AI hello', requestId: 'repeat-send-1' };
  const first = await call('send_message', args);
  const second = await call('send_message', args);
  expect(second.message.id).toBe(first.message.id);
  expect(second.replayed).toBe(true);
  await expect(call('send_message', { ...args, body: 'different' })).rejects.toThrow('different message content');
  expect((await env.DB.prepare('SELECT COUNT(*) n FROM channel_messages WHERE org_id=?1').bind(orgId).first()).n).toBe(1);
  expect(await env.DB.prepare('SELECT 1 FROM channel_reads WHERE org_id=?1').bind(orgId).first()).toBeNull();
  expect(await env.DB.prepare('SELECT 1 FROM cards WHERE org_id=?1').bind(orgId).first()).toBeNull();
});

test('concurrent sends with one request key persist one message', async () => {
  const args = { conversationId: 'b:general', body: 'once', requestId: 'concurrent-1' };
  const [a, b] = await Promise.all([callChatTool(env, actor, 'send_message', args), callChatTool(env, actor, 'send_message', args)]);
  expect(a.structuredContent.message.id).toBe(b.structuredContent.message.id);
  expect((await env.DB.prepare('SELECT COUNT(*) n FROM channel_messages WHERE org_id=?1').bind(orgId).first()).n).toBe(1);
});

test('unavailable attachment is refused before a message is persisted', async () => {
  await expect(call('send_message', { conversationId: 'b:general', body: 'file', requestId: 'missing-file-1', fileIds: ['file-missing'] }, { ...actor, scopes: [...actor.scopes, 'files:write'] })).rejects.toThrow();
  expect((await env.DB.prepare('SELECT COUNT(*) n FROM channel_messages WHERE org_id=?1').bind(orgId).first()).n).toBe(0);
});

test('repeating add and remove reactions preserves desired state', async () => {
  const row = await seed('b:general', 'react');
  const args = { messageId: row.id, emoji: '👍' };
  await call('add_reaction', args); await call('add_reaction', args);
  expect((await call('get_reactions', { messageId: row.id })).reactions).toMatchObject([{ emoji: '👍', count: 1, mine: true }]);
  await call('remove_reaction', args); await call('remove_reaction', args);
  expect((await call('get_reactions', { messageId: row.id })).reactions).toEqual([]);
});

test('removed members and guessed cross-workspace IDs cannot read', async () => {
  const row = await seed('b:general', 'hello');
  await expect(call('get_message', { messageId: row.id }, { ...actor, orgId: 'other' })).rejects.toThrow('Workspace access');
  await env.DB.prepare('DELETE FROM memberships WHERE org_id=?1 AND user_github_id=?2').bind(orgId, actor.githubId).run();
  await expect(call('read_channel', { conversationId: 'b:general' })).rejects.toThrow('Workspace access');
});

test('old read/write scopes do not grant chat tools', async () => {
  await expect(call('list_conversations', {}, { ...actor, scopes: ['read', 'write'] })).rejects.toThrow('chat:read');
});

test('file conversations stay read-only until open, reuse one root, and keep the source audience', async () => {
  const source = await seed('b:general', 'source');
  const fileId = 'f_0123456789abcdef01234567';
  await env.DB.prepare("INSERT INTO message_files(id,org_id,channel,message_id,uploader,name,type,size,created_at) VALUES(?1,?2,'b:general',?3,'alex','notes.txt','text/plain',4,?4)")
    .bind(fileId, orgId, source.id, new Date().toISOString()).run();
  const withFiles = { ...actor, scopes: [...actor.scopes, 'files:read'] };
  const get = () => call('get_file_conversation', { fileId }, withFiles);
  const open = () => call('open_file_conversation', { fileId }, withFiles);
  expect(await get()).toMatchObject({ fileId, threadId: null, conversation: 'b:general' });
  expect(await env.DB.prepare("SELECT COUNT(*) n FROM channel_messages WHERE org_id=?1 AND id LIKE 'file-thread-%'").bind(orgId).first('n')).toBe(0);
  const first = await open();
  const second = await open();
  expect(first.threadId).toBe(`file-thread-${fileId}`);
  expect(second.threadId).toBe(first.threadId);
  expect((await get()).threadId).toBe(first.threadId);
  expect(await env.DB.prepare("SELECT COUNT(*) n FROM channel_messages WHERE org_id=?1 AND id=?2").bind(orgId, first.threadId).first('n')).toBe(1);
});

test('file conversation tools enforce file and private-room scopes', async () => {
  const source = await seed('b:private', 'secret source');
  const fileId = 'f_1123456789abcdef01234567';
  await env.DB.prepare("INSERT INTO message_files(id,org_id,channel,message_id,uploader,name,type,size,created_at) VALUES(?1,?2,'b:private',?3,'alex','secret.txt','text/plain',6,?4)")
    .bind(fileId, orgId, source.id, new Date().toISOString()).run();
  await expect(call('get_file_conversation', { fileId }, { ...actor, scopes: ['files:read'] })).rejects.toThrow('chat:private');
  const privateActor = { ...actor, scopes: [...actor.scopes, 'files:read', 'chat:private'] };
  expect((await call('open_file_conversation', { fileId }, privateActor)).conversation).toBe('b:private');
  await expect(call('open_file_conversation', { fileId }, { ...privateActor, scopes: ['chat:write', 'chat:private'] })).rejects.toThrow('files:read');
});

test('MCP scheduled delivery rejects a padded case-variant guest membership', async () => {
  await env.DB.prepare("UPDATE memberships SET role=' gUeSt ' WHERE org_id=?1 AND user_github_id=?2").bind(orgId, actor.githubId).run();
  const result = await deliverMcpScheduledMessage(env, { org_id: orgId }, { user_id: actor.githubId, membership_since: (await env.DB.prepare('SELECT created_at FROM memberships WHERE org_id=?1 AND user_github_id=?2').bind(orgId, actor.githubId).first()).created_at });
  expect(result).toEqual({ sent: false });
  expect((await env.DB.prepare('SELECT COUNT(*) n FROM channel_messages WHERE org_id=?1').bind(orgId).first()).n).toBe(0);
});

test('scheduled retry is stable and revoking its token prevents delivery', async () => {
  const made = await createApiToken(env.DB, { orgId, githubId: actor.githubId, name: 'schedule', scopes: actor.scopes });
  actor.tokenId = made.id;
  const sendAt = new Date(Date.now() + 120000).toISOString();
  const args = { conversationId: 'b:general', body: 'future', requestId: 'schedule-1', sendAt };
  const first = await call('schedule_message', args);
  const retry = await call('schedule_message', args);
  expect(first.scheduledMessage.id).toBe(retry.scheduledMessage.id);
  await env.DB.prepare('DELETE FROM api_tokens WHERE id=?1').bind(made.id).run();
  await runMinuteJobs(env, { now: new Date(Date.now() + 150000) });
  expect((await env.DB.prepare('SELECT COUNT(*) n FROM channel_messages WHERE org_id=?1').bind(orgId).first()).n).toBe(0);
});

test('scheduled authorized messages are sent once', async () => {
  const made = await createApiToken(env.DB, { orgId, githubId: actor.githubId, name: 'schedule', scopes: actor.scopes });
  actor.tokenId = made.id;
  const sendAt = new Date(Date.now() + 120000).toISOString();
  await call('schedule_message', { conversationId: 'b:general', body: 'future', requestId: 'schedule-2', sendAt });
  await runMinuteJobs(env, { now: new Date(Date.now() + 150000) });
  await runMinuteJobs(env, { now: new Date(Date.now() + 150000) });
  expect((await env.DB.prepare('SELECT COUNT(*) n FROM channel_messages WHERE org_id=?1').bind(orgId).first()).n).toBe(1);
});

test('a scheduled message whose conversation lookup fails for a moment stays scheduled and is sent later', async () => {
  const made = await createApiToken(env.DB, { orgId, githubId: actor.githubId, name: 'schedule', scopes: actor.scopes });
  actor.tokenId = made.id;
  await call('schedule_message', { conversationId: 'b:general', body: 'after the hiccup', requestId: 'schedule-hiccup', sendAt: new Date(Date.now() + 120000).toISOString() });
  // The members read inside the conversation lookup fails once.
  const realPrepare = env.DB.prepare.bind(env.DB);
  let failed = false;
  const hiccup = { ...env, DB: new Proxy(env.DB, { get(target, prop) {
    if (prop === 'prepare') return sqlText => { if (!failed && /SELECT m\.user_github_id\s+AS userId/.test(sqlText)) { failed = true; throw new Error('D1 hiccup'); } return realPrepare(sqlText); };
    const v = target[prop];
    return typeof v === 'function' ? v.bind(target) : v;
  } }) };
  const sentAt = async () => (await env.DB.prepare("SELECT sent_at FROM scheduled_messages WHERE org_id=?1 AND body='after the hiccup'").bind(orgId).first()).sent_at;
  await runMinuteJobs(hiccup, { now: new Date(Date.now() + 150000) });
  expect(failed).toBe(true);
  expect(await sentAt()).toBeNull();
  expect((await env.DB.prepare('SELECT COUNT(*) n FROM channel_messages WHERE org_id=?1').bind(orgId).first()).n).toBe(0);
  // Once its hold has run out, a later minute sends it, once.
  await runMinuteJobs(env, { now: new Date(Date.now() + 150000 + 6 * 60000) });
  expect(await sentAt()).toBeTruthy();
  expect((await env.DB.prepare('SELECT COUNT(*) n FROM channel_messages WHERE org_id=?1').bind(orgId).first()).n).toBe(1);
});


test('DLP applies before MCP immediate and scheduled sends', async () => {
  const now = new Date().toISOString();
  await env.DB.prepare("INSERT INTO dlp_rules(id,org_id,name,kind,detector,action,created_by,created_at,updated_at) VALUES('block-card',?1,'Card number','builtin','credit_card','block',?2,?3,?3)").bind(orgId, actor.githubId, now).run();
  await expect(call('send_message', { conversationId: 'b:general', body: '4111 1111 1111 1111', requestId: 'dlp-immediate' })).rejects.toThrow("can't be sent");
  await expect(call('schedule_message', { conversationId: 'b:general', body: '4111 1111 1111 1111', requestId: 'dlp-schedule', sendAt: new Date(Date.now() + 120000).toISOString() })).rejects.toThrow("can't be sent");
  expect((await env.DB.prepare('SELECT COUNT(*) n FROM channel_messages WHERE org_id=?1').bind(orgId).first()).n).toBe(0);
  expect((await env.DB.prepare('SELECT COUNT(*) n FROM scheduled_messages WHERE org_id=?1').bind(orgId).first()).n).toBe(0);
});

test('MCP message editing is author-only, DLP checked, and fenced by contentVersion', async () => {
  const message = await seed('b:general', 'original');
  expect(await call('edit_message', { conversationId: 'b:general', messageId: message.id, expectedContentVersion: 0, body: 'revised' })).toMatchObject({ message: { id: message.id, body: 'revised', contentVersion: 1 } });
  await expect(call('edit_message', { conversationId: 'b:general', messageId: message.id, expectedContentVersion: 0, body: 'stale' })).rejects.toThrow('message changed');
  await expect(call('edit_message', { conversationId: 'b:general', messageId: message.id, expectedContentVersion: 1, body: 'not the author' }, { ...actor, githubId: 'mcp-b', login: 'beth', name: 'Beth', scopes: actor.scopes })).rejects.toThrow('Only the person who wrote it');
  const now = new Date().toISOString();
  await env.DB.prepare("INSERT INTO dlp_rules(id,org_id,name,kind,detector,action,created_by,created_at,updated_at) VALUES('block-edit-card',?1,'Card number','builtin','credit_card','block',?2,?3,?3)").bind(orgId, actor.githubId, now).run();
  await expect(call('edit_message', { conversationId: 'b:general', messageId: message.id, expectedContentVersion: 1, body: '4111 1111 1111 1111' })).rejects.toThrow("can't be sent");
  expect((await env.DB.prepare('SELECT body,content_version FROM channel_messages WHERE org_id=?1 AND id=?2').bind(orgId, message.id).first())).toMatchObject({ body: 'revised', content_version: 1 });
});

test('MCP message deletion is version-fenced and requires an explicit choice to remove other replies', async () => {
  const root = await seed('b:general', 'thread root');
  const reply = (await (await import('../src/channels.js')).postMessage(env.DB, { orgId, key: 'b:general', authorLogin: 'beth', body: 'other person reply', parentId: root.id })).row;
  for (const [fileId, messageId, name] of [['mcp-delete-root-file', root.id, 'root.txt'], ['mcp-delete-reply-file', reply.id, 'reply.txt']]) {
    await env.DB.prepare("INSERT INTO message_files(id,org_id,channel,message_id,uploader,name,type,size,created_at) VALUES(?1,?2,'b:general',?3,'alex',?4,'text/plain',4,?5)").bind(fileId, orgId, messageId, name, new Date().toISOString()).run();
    await env.MEDIA.put(fileKey(orgId, fileId), 'data');
  }
  await expect(call('delete_message', { conversationId: 'b:general', messageId: root.id, expectedContentVersion: 1 })).rejects.toThrow('message changed');
  await expect(call('delete_message', { conversationId: 'b:general', messageId: root.id, expectedContentVersion: 0 })).rejects.toThrow('Delete it with their replies');
  expect((await env.DB.prepare('SELECT deleted_at FROM channel_messages WHERE org_id=?1 AND id=?2').bind(orgId, root.id).first()).deleted_at).toBeNull();
  const deleted = await call('delete_message', { conversationId: 'b:general', messageId: root.id, expectedContentVersion: 0, withThread: true });
  expect(deleted.deletedReplyIds).toContain(reply.id);
  const deletedRows = (await env.DB.prepare('SELECT id,deleted_at,content_version FROM channel_messages WHERE org_id=?1 AND id IN (?2,?3)').bind(orgId, root.id, reply.id).all()).results;
  expect(deletedRows.every(row => row.deleted_at)).toBe(true);
  expect(deletedRows.find(row => row.id === root.id)?.content_version).toBe(1);
  expect(deletedRows.find(row => row.id === reply.id)?.content_version).toBe(1);
  expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM message_files WHERE org_id=?1 AND id IN ('mcp-delete-root-file','mcp-delete-reply-file')").bind(orgId).first()).n).toBe(0);
  expect(await env.MEDIA.get(fileKey(orgId, 'mcp-delete-root-file'))).toBeNull();
  expect(await env.MEDIA.get(fileKey(orgId, 'mcp-delete-reply-file'))).toBeNull();
});

test.each(['membership', 'token', 'grant'])('a removed %s between preparation and persistence prevents the message', async removed => {
  const conversation = await resolveMcpConversation(env, actor, 'b:general');
  if (removed === 'grant') {
    const membership = await env.DB.prepare('SELECT created_at FROM memberships WHERE org_id=?1 AND user_github_id=?2').bind(orgId, actor.githubId).first();
    await env.DB.prepare("INSERT INTO mcp_oauth_clients(id,owner_id,name,redirect_uris,created_at) VALUES('test-client',?1,'test','[]',?2)").bind(actor.githubId, Date.now()).run();
    await env.DB.prepare("INSERT INTO mcp_oauth_grants(id,client_id,org_id,user_id,membership_since,scopes,resource,sso_backed,created_at,expires_at) VALUES('test-grant','test-client',?1,?2,?3,?4,'https://example.com/mcp',0,?5,?6)").bind(orgId, actor.githubId, membership.created_at, JSON.stringify(actor.scopes), Date.now(), Date.now() + 60000).run();
  }
  const body = { body: 'must not send', clientId: 'tmp-mcp-revocation-race' };
  const prepared = await prepareConversationMessage(env, null, { orgId, user: conversation.user, resolved: conversation.resolved, body });
  if (removed === 'membership') await env.DB.prepare('DELETE FROM memberships WHERE org_id=?1 AND user_github_id=?2').bind(orgId, actor.githubId).run();
  else if (removed === 'token') await env.DB.prepare('DELETE FROM api_tokens WHERE id=?1').bind(actor.tokenId).run();
  else await env.DB.prepare("UPDATE mcp_oauth_grants SET revoked_at=?1 WHERE id='test-grant'").bind(Date.now()).run();
  const out = await acceptConversationMessage(env, { orgId, user: conversation.user, resolved: conversation.resolved, body, prepared, conversationActorId: actor.githubId, mcpAuthority: { ...(removed === 'grant' ? { grantId: 'test-grant' } : { tokenId: actor.tokenId }), scope: 'chat:write' } });
  expect(out.error).toBe('Conversation access changed.');
  expect((await env.DB.prepare('SELECT COUNT(*) n FROM channel_messages WHERE org_id=?1').bind(orgId).first()).n).toBe(0);
});

test('channel and group creation retry without duplicating conversations', async () => {
  const args = { type: 'channel', name: 'MCP room', requestId: 'create-room-1' };
  const first = await call('create_conversation', args);
  const second = await call('create_conversation', args);
  expect(second.conversation.id).toBe(first.conversation.id);
  expect(second.created).toBe(false);
  await expect(call('create_conversation', { ...args, name: 'Other room' })).rejects.toThrow('different conversation content');
  const members = await listMembers(env.DB, orgId, actor.githubId);
  const groupArgs = { type: 'group', memberRefs: members.filter(m => m.login !== actor.login).map(m => m.ref), requestId: 'create-group-1' };
  const expanded = { ...actor, scopes: [...actor.scopes, 'chat:dm'] };
  const a = await call('create_conversation', groupArgs, expanded);
  const b = await call('create_conversation', groupArgs, expanded);
  expect(b.conversation.id).toBe(a.conversation.id);
});


test('cancelling a scheduled message in the web app prevents retry resurrection', async () => {
  const args = { conversationId: 'b:general', body: 'cancel me', requestId: 'cancel-schedule-1', sendAt: new Date(Date.now() + 120000).toISOString() };
  const first = await call('schedule_message', args);
  expect(await cancelScheduled(env.DB, orgId, actor.login, first.scheduledMessage.id)).toBe(true);
  await expect(call('schedule_message', args)).rejects.toThrow('was cancelled');
  expect((await env.DB.prepare('SELECT COUNT(*) n FROM scheduled_messages WHERE org_id=?1').bind(orgId).first()).n).toBe(0);
});


test('a valid upload is attached atomically and survives a send retry', async () => {
  actor.scopes.push('files:write', 'files:read');
  actor.tokenId = (await createApiToken(env.DB, { orgId, githubId: actor.githubId, name: 'files fixture', scopes: actor.scopes })).id;
  const url = new URL('https://example.com/channels/files?name=hello.txt');
  const response = await uploadFile(new Request(url, { method: 'POST', headers: { 'content-type': 'text/plain', 'content-length': '5' }, body: 'hello' }), env, url, { orgId, resolved: { key: 'b:general' }, login: actor.login });
  expect(response.status).toBe(201);
  const file = (await response.json()).file;
  const args = { conversationId: 'b:general', body: 'attachment', requestId: 'attach-retry-1', fileIds: [file.id] };
  const first = await call('send_message', args);
  const second = await call('send_message', args);
  expect(second.message.id).toBe(first.message.id);
  expect(first.message.files.map(f => f.id)).toEqual([file.id]);
  expect((await env.DB.prepare('SELECT message_id FROM message_files WHERE id=?1').bind(file.id).first()).message_id).toBe(first.message.id);
});

test('a file named twice is attached once, and the send reports success rather than a reused requestId', async () => {
  actor.scopes.push('files:write', 'files:read');
  actor.tokenId = (await createApiToken(env.DB, { orgId, githubId: actor.githubId, name: 'files fixture', scopes: actor.scopes })).id;
  const url = new URL('https://example.com/channels/files?name=twice.txt');
  const response = await uploadFile(new Request(url, { method: 'POST', headers: { 'content-type': 'text/plain', 'content-length': '5' }, body: 'twice' }), env, url, { orgId, resolved: { key: 'b:general' }, login: actor.login });
  const file = (await response.json()).file;
  const args = { conversationId: 'b:general', body: 'twice', requestId: 'attach-twice-1', fileIds: [file.id, file.id] };
  const first = await call('send_message', args);
  expect(first.message.files.map(f => f.id)).toEqual([file.id]);
  expect((await call('send_message', args)).message.id).toBe(first.message.id);
});


test.each(['deleted', 'missing', 'other-channel'])('orphan replies with %s parents cannot be read or reacted to', async parentState => {
  const visible = await seed('b:general', 'needle visible');
  const parent = await seed('b:general', 'thread parent');
  const reply = await seed('b:general', 'needle hidden', { parentId: parent.id, alsoChannel: true });
  if (parentState === 'deleted') await env.DB.prepare('UPDATE channel_messages SET deleted_at=?1 WHERE id=?2').bind(new Date().toISOString(), parent.id).run();
  else if (parentState === 'missing') await env.DB.prepare('UPDATE channel_messages SET parent_id=?1 WHERE id=?2').bind('missing-parent', reply.id).run();
  else await env.DB.prepare('UPDATE channel_messages SET channel=?1 WHERE id=?2').bind('b:private', parent.id).run();
  for (const name of ['get_message', 'get_reactions', 'add_reaction', 'remove_reaction']) {
    const args = { messageId: reply.id, ...(name === 'add_reaction' || name === 'remove_reaction' ? { emoji: '👍' } : {}) };
    await expect(call(name, args)).rejects.toThrow('No accessible message');
  }
  const page = await call('read_channel', { conversationId: 'b:general', limit: 1 });
  expect(page.messages.map(message => message.id)).not.toContain(reply.id);
  const search = await call('search_messages', { query: 'needle', limit: 1 });
  expect(search.messages.map(message => message.id)).toEqual([visible.id]);
  expect(search.nextCursor).toBeNull();
  expect(await env.DB.prepare('SELECT 1 FROM message_reactions WHERE message_id=?1').bind(reply.id).first()).toBeNull();
});

test('a corrupt cross-channel reply cannot enter an authorized thread page', async () => {
  const parent = await seed('b:general', 'parent');
  const reply = await seed('b:general', 'private words', { parentId: parent.id });
  await env.DB.prepare('UPDATE channel_messages SET channel=?1 WHERE id=?2').bind('b:private', reply.id).run();
  expect((await call('read_thread', { conversationId: 'b:general', threadId: parent.id })).replies).toEqual([]);
});


test('chat-only results omit attachments and quote filenames across every message surface', async () => {
  actor.scopes.push('files:write');
  actor.tokenId = (await createApiToken(env.DB, { orgId, githubId: actor.githubId, name: 'attachment fixture', scopes: actor.scopes })).id;
  const url = new URL('https://example.com/channels/files?name=secret-file-name.txt');
  const response = await uploadFile(new Request(url, { method: 'POST', headers: { 'content-type': 'text/plain', 'content-length': '5' }, body: 'hello' }), env, url, { orgId, resolved: { key: 'b:general' }, login: actor.login });
  const file = (await response.json()).file;
  const sent = await call('send_message', { conversationId: 'b:general', body: '', requestId: 'scope-file-send', fileIds: [file.id] });
  const reply = await call('send_message', { conversationId: 'b:general', body: 'needle quote', requestId: 'scope-file-quote', replyToMessageId: sent.message.id });
  await seed('b:general', 'needle thread', { parentId: sent.message.id });
  const outputs = [sent, reply,
    await call('get_message', { messageId: sent.message.id }),
    await call('read_channel', { conversationId: 'b:general' }),
    await call('read_thread', { conversationId: 'b:general', threadId: sent.message.id }),
    await call('search_messages', { query: 'has:file' }),
    await call('search_messages', { query: 'needle' }),
  ];
  expect(JSON.stringify(outputs)).not.toContain('secret-file-name.txt');
  expect(JSON.stringify(outputs)).not.toContain(file.url);
  expect(sent.message.files).toBeUndefined();
  expect(reply.message.replyTo.excerpt).toBe('');
  expect(reply.message.replyTo.source.fileName).toBeUndefined();
  const allowed = await call('get_message', { messageId: sent.message.id }, { ...actor, scopes: [...actor.scopes, 'files:read'] });
  expect(allowed.message.files[0]).toMatchObject({ id: file.id, name: 'secret-file-name.txt', contentUrl: `https://example.com/mcp/files/${file.id}/content`, requiresAuthorization: true });
  expect(allowed.message.files[0].url).toBeUndefined();
  expect(allowed.message.files[0].expiresAt).toBeUndefined();
});

test.each(['deleted', 'archived'])('a %s private business never becomes an accessible virtual channel', async state => {
  const message = await seed('b:private', 'hidden needle');
  if (state === 'deleted') await env.DB.prepare('DELETE FROM businesses WHERE org_id=?1 AND slug=?2').bind(orgId, 'private').run();
  else await env.DB.prepare('UPDATE businesses SET archived_at=?1 WHERE org_id=?2 AND slug=?3').bind(new Date().toISOString(), orgId, 'private').run();
  await expect(call('read_channel', { conversationId: 'b:private' })).rejects.toThrow('No accessible conversation');
  await expect(call('get_message', { messageId: message.id })).rejects.toThrow('No accessible conversation');
  expect((await call('search_messages', { query: 'hidden' })).messages).toEqual([]);
});

test('DM and group request keys reject changed payloads and cross-kind reuse', async () => {
  const expanded = { ...actor, scopes: [...actor.scopes, 'chat:dm'] };
  const members = (await listMembers(env.DB, orgId, actor.githubId)).filter(member => member.login !== actor.login);
  const args = { type: 'dm', memberRefs: [members[0].ref], requestId: 'stable-dm-request' };
  const first = await call('create_conversation', args, expanded);
  expect((await call('create_conversation', args, expanded)).conversation.id).toBe(first.conversation.id);
  await expect(call('create_conversation', { ...args, memberRefs: [members[1].ref] }, expanded)).rejects.toThrow('different conversation content');
  await expect(call('create_conversation', { ...args, type: 'group', memberRefs: members.map(member => member.ref) }, expanded)).rejects.toThrow('different conversation content');
});

test('concurrent group requests create only one group for the same members', async () => {
  const expanded = { ...actor, scopes: [...actor.scopes, 'chat:dm'] };
  const members = (await listMembers(env.DB, orgId, actor.githubId)).filter(member => member.login !== actor.login);
  const args = { type: 'group', memberRefs: members.map(member => member.ref), requestId: 'concurrent-group-1' };
  const results = await Promise.all([call('create_conversation', args, expanded), call('create_conversation', args, expanded), call('create_conversation', { ...args, requestId: 'concurrent-group-2' }, expanded)]);
  expect(new Set(results.map(result => result.conversation.id)).size).toBe(1);
  expect((await env.DB.prepare("SELECT COUNT(DISTINCT channel) n FROM conversation_members WHERE org_id=?1 AND channel LIKE 'g:%'").bind(orgId).first()).n).toBe(1);
  expect((await env.DB.prepare("SELECT COUNT(*) n FROM conversation_members WHERE org_id=?1 AND channel LIKE 'g:%'").bind(orgId).first()).n).toBe(3);
});

test('retrying a group request after removal does not restore membership', async () => {
  const expanded = { ...actor, scopes: [...actor.scopes, 'chat:dm'] };
  const members = (await listMembers(env.DB, orgId, actor.githubId)).filter(member => member.login !== actor.login);
  const args = { type: 'group', memberRefs: members.map(member => member.ref), requestId: 'removed-group-retry' };
  const { conversation } = await call('create_conversation', args, expanded);
  await env.DB.prepare('DELETE FROM conversation_members WHERE org_id=?1 AND channel=?2 AND login=?3').bind(orgId, conversation.id, actor.login).run();
  await expect(call('create_conversation', args, expanded)).rejects.toThrow('No accessible conversation');
  expect(await env.DB.prepare('SELECT 1 FROM conversation_members WHERE org_id=?1 AND channel=?2 AND login=?3').bind(orgId, conversation.id, actor.login).first()).toBeNull();
});

test('replies kept under a starter deleted on its own stay readable to MCP tools, without the starter', async () => {
  const { deleteMessage } = await import('../src/channels.js');
  const parent = await seed('b:general', 'starter secret words');
  const reply = (await postMessage(env.DB, { orgId, key: 'b:general', authorLogin: 'beth', body: 'kept needle reply', parentId: parent.id, alsoChannel: true })).row;
  expect((await deleteMessage(env.DB, { orgId, id: parent.id, authorLogin: 'alex', keepReplies: true })).error).toBeUndefined();
  expect((await call('get_message', { messageId: reply.id })).message).toMatchObject({ id: reply.id, body: 'kept needle reply' });
  expect((await call('search_messages', { query: 'needle' })).messages.map(message => message.id)).toEqual([reply.id]);
  expect((await call('read_channel', { conversationId: 'b:general' })).messages.map(message => message.id)).toContain(reply.id);
  const thread = await call('read_thread', { conversationId: 'b:general', threadId: parent.id });
  expect(thread.replies.map(message => message.id)).toEqual([reply.id]);
  expect(thread.parent).toMatchObject({ id: parent.id, deleted: true, body: '' });
  expect((await call('add_reaction', { messageId: reply.id, emoji: '👍' })).reactions).toMatchObject([{ emoji: '👍', count: 1 }]);
  expect(JSON.stringify(await call('get_message', { messageId: reply.id }))).not.toContain('starter secret');
  await expect(call('get_message', { messageId: parent.id })).rejects.toThrow('No accessible message');
  await expect(call('send_message', { conversationId: 'b:general', body: 'late', threadId: parent.id, requestId: 'kept-late' })).rejects.toThrow();
});
