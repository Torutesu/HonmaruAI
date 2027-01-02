import { env } from 'cloudflare:test';
import { beforeEach, expect, test } from 'vitest';
import { createHash } from 'node:crypto';
import schemaSql from '../schema.sql?raw';
import filesSql from '../workspace-files.sql?raw';
import worker from '../src/index.js';
import { upsertUser, upsertMembership, createSession } from '../src/db.js';
import { createFileLedger, appendFileVersion } from '../src/harness/fileVersionLedger.js';
import { searchHarnessResources } from '../src/harness/unifiedSearch.js';

const ORG = 'personal:unified-search';
let alice, bob, outsider;
const req = (path, token, init = {}) => worker.fetch(new Request(`https://example.com${path}`, {
  ...init,
  headers: { 'content-type': 'application/json', ...(token ? { 'x-session-token': token } : {}), ...(init.headers || {}) },
}), env);
const get = (path, token) => req(path, token);
const send = (path, token, body) => req(path, token, { method: 'POST', body: JSON.stringify(body) });
const q = (values) => new URLSearchParams(values).toString();

async function seedFile({ id, scope = 'workspace', body, orgId = ORG, path = `${id}.txt`, owner = '9201' }) {
  await createFileLedger(env.DB, { orgId, fileId: id, scope, path, createdBy: owner });
  const objectKey = `org/${encodeURIComponent(orgId)}/workspace-files/${id}`;
  const bytes = new TextEncoder().encode(body);
  const contentHash = createHash('sha256').update(bytes).digest('hex');
  await env.MEDIA.put(objectKey, bytes);
  await appendFileVersion(env.DB, { orgId, fileId: id, expectedVersion: 0, createdBy: owner, objectKey, contentHash, contentType: 'text/plain', size: bytes.byteLength });
}

beforeEach(async () => {
  await env.DB.exec(schemaSql.replace(/\n/g, ' '));
  await env.DB.exec(filesSql.replace(/\n/g, ' '));
  for (const [id, login, name] of [['9201', 'alice', 'Alice'], ['9202', 'bob', 'Bob'], ['9203', 'outsider', 'Outsider']]) {
    await upsertUser(env.DB, { githubId: id, login, name, avatarUrl: null, locale: 'en' });
  }
  await upsertMembership(env.DB, ORG, '9201', 'admin');
  await upsertMembership(env.DB, ORG, '9202', 'member');
  await upsertMembership(env.DB, 'personal:other-org', '9203', 'admin');
  alice = await createSession(env.DB, '9201', 'unified_alice');
  bob = await createSession(env.DB, '9202', 'unified_bob');
  outsider = await createSession(env.DB, '9203', 'unified_outsider');
  await env.DB.prepare("INSERT INTO businesses(org_id,slug,name,private,created_by,created_at) VALUES (?1,'payroll','Payroll',1,'9201','2026-01-01T00:00:00.000Z')").bind(ORG).run();
  await env.DB.prepare("INSERT INTO conversation_members(org_id,channel,login,added_at) VALUES (?1,'b:payroll','alice','2026-01-01T00:00:00.000Z')").bind(ORG).run();
});

test('workspace Find streams real message and resource stages with bounded thread and Room counts', async () => {
  await env.DB.prepare("INSERT INTO businesses(org_id,slug,name,private,created_by,created_at) VALUES (?1,'general','General',0,'9201','2026-01-01T00:00:00.000Z')").bind(ORG).run();
  for (const [id, parentId, body] of [['find-root', null, 'NeedleStar finding'], ['find-reply', 'find-root', 'NeedleStar follow-up']]) {
    await env.DB.prepare('INSERT INTO channel_messages(id,org_id,channel,author_login,kind,body,created_at,parent_id) VALUES (?1,?2,\'b:general\',\'alice\',\'message\',?3,?4,?5)')
      .bind(id, ORG, body, `2026-11-17T12:00:0${parentId ? '1' : '0'}.000Z`, parentId).run();
  }
  await env.DB.prepare("INSERT INTO org_settings(org_id,mode,updated_by,updated_at) VALUES (?1,'harness','9201','now')").bind(ORG).run();
  const response = await get(`/channels/search/progress?${q({ orgId: ORG, q: 'NeedleStar' })}`, alice);
  expect(response.headers.get('content-type')).toContain('text/event-stream');
  const events = (await response.text()).trim().split(/\n\n/).map(block => ({
    name: block.match(/^event: (.+)$/m)?.[1], data: JSON.parse(block.match(/^data: (.+)$/m)?.[1] || '{}'),
  }));
  expect(events.map(event => event.name)).toEqual(['progress','progress','complete']);
  expect(events[0].data).toEqual({ step: 'messages' });
  expect(events[1].data).toEqual({ step: 'resources', stats: { messages: 2, threads: 1, rooms: 1 } });
  expect(events[2].data.stats).toMatchObject({ messages: 2, threads: 1, rooms: 1, files: 0, records: 0 });
  expect(events[2].data.messages.map(message => message.id)).toEqual(['find-reply','find-root']);
  expect((await get(`/channels/search/progress?${q({ orgId: ORG, q: 'NeedleStar' })}`, outsider)).status).toBe(403);
});

test('Workspace Find AI answer endpoint returns only bounded authorized source citations and stays Harness-only', async () => {
  await env.DB.prepare("INSERT INTO org_settings(org_id,mode,updated_by,updated_at) VALUES (?1,'harness','9201','now')").bind(ORG).run();
  await env.DB.prepare("INSERT INTO businesses(org_id,slug,name,private,created_by,created_at) VALUES (?1,'general','General',0,'9201','2026-01-01T00:00:00.000Z')").bind(ORG).run();
  await env.DB.prepare("INSERT INTO channel_messages(id,org_id,channel,author_login,kind,body,created_at) VALUES ('answer-source',?1,'b:general','alice','message','NeedleStar was approved on Tuesday.','2026-11-17T12:00:00.000Z')").bind(ORG).run();
  const response = await send('/channels/search/answer', alice, { orgId: ORG, q: 'NeedleStar' });
  expect(response.status).toBe(200);
  const payload = await response.json();
  expect(payload.answer).toBeNull(); // No configured model or allowance in this test environment.
  expect(payload.reason).toBe('ai_unavailable');
  expect(payload.sources).toEqual([{ id: 'message:answer-source', kind: 'message', title: 'NeedleStar was approved on Tuesday.' }]);
  expect((await send('/channels/search/answer', outsider, { orgId: ORG, q: 'NeedleStar' })).status).toBe(403);
  expect((await send('/channels/search/answer', alice, { orgId: 'personal:other-org', q: 'NeedleStar' })).status).toBe(403);
  await env.DB.prepare("INSERT INTO hx_user_display_preferences(org_id,user_id,simple_only,revision,updated_at) VALUES (?1,'9201',1,1,'now')").bind(ORG).run();
  expect((await send('/channels/search/answer', alice, { orgId: ORG, q: 'NeedleStar' })).status).toBe(404);
  await env.DB.prepare("DELETE FROM hx_user_display_preferences WHERE org_id=?1 AND user_id='9201'").bind(ORG).run();
  await env.DB.prepare("UPDATE org_settings SET mode='simple' WHERE org_id=?1").bind(ORG).run();
  expect((await send('/channels/search/answer', alice, { orgId: ORG, q: 'NeedleStar' })).status).toBe(404);
});

test('workspace Find drops a Room hit when access is revoked during file search', async () => {
  await seedFile({ id: 'progress-revoke-doc', body: 'NeedleStar workspace document.' });
  await env.DB.prepare("INSERT INTO org_settings(org_id,mode,updated_by,updated_at) VALUES (?1,'harness','9201','now')").bind(ORG).run();
  await env.DB.prepare("INSERT INTO channel_messages(id,org_id,channel,author_login,kind,body,created_at) VALUES ('private-find-hit',?1,'b:payroll','alice','message','NeedleStar private room result','2026-11-17T12:00:00.000Z')").bind(ORG).run();
  const racedEnv = { ...env, MEDIA: { get: async key => {
    const object = await env.MEDIA.get(key);
    await env.DB.prepare("DELETE FROM conversation_members WHERE org_id=?1 AND channel='b:payroll' AND login='alice'").bind(ORG).run();
    return object;
  } } };
  const response = await worker.fetch(new Request(`https://example.com/channels/search/progress?${q({ orgId: ORG, q: 'NeedleStar' })}`, { headers: { 'x-session-token': alice } }), racedEnv);
  const complete = (await response.text()).split(/\n\n/).find(block => block.startsWith('event: complete'));
  const result = JSON.parse(complete.match(/^data: (.+)$/m)[1]);
  expect(result.messages).toEqual([]);
  expect(JSON.stringify(result)).not.toContain('private room result');
  expect(result.files.map(file => file.id)).toEqual(['progress-revoke-doc']);
});

test('file body search includes authorized content and excludes private-room and cross-org files before limits', async () => {
  await seedFile({ id: 'workspace-doc', body: 'The unique NeedleStar is in this document.' });
  await seedFile({ id: 'private-doc', scope: 'b:payroll', body: 'NeedleStar behind the private room door.' });
  await seedFile({ id: 'other-org-doc', orgId: 'personal:other-org', owner: '9203', body: 'NeedleStar in another workspace.' });
  await env.DB.prepare("INSERT INTO org_settings(org_id,mode,updated_by,updated_at) VALUES (?1,'harness','9201','now')").bind(ORG).run();

  const owner = await (await get(`/channels/search?${q({ orgId: ORG, q: 'NeedleStar' })}`, alice)).json();
  expect(owner.files.map((file) => file.id)).toEqual(['private-doc', 'workspace-doc']);
  expect(owner.files.every((file) => file.snippet.includes('NeedleStar'))).toBe(true);

  const member = await (await get(`/channels/search?${q({ orgId: ORG, q: 'NeedleStar' })}`, bob)).json();
  expect(member.files.map((file) => file.id)).toEqual(['workspace-doc']);
  expect(JSON.stringify(member)).not.toContain('private-doc');
  expect(JSON.stringify(member)).not.toContain('private room door');
  expect(JSON.stringify(member)).not.toContain('other-org-doc');
  expect((await get(`/channels/search?${q({ orgId: ORG, q: 'NeedleStar' })}`, outsider)).status).toBe(403);
});

test('a membership revoked during the R2 body fetch cannot leak file metadata or snippets', async () => {
  await seedFile({ id: 'raced-private-doc', body: 'NeedleStar body must be dropped after revocation.' });
  await env.DB.prepare("INSERT INTO org_settings(org_id,mode,updated_by,updated_at) VALUES (?1,'harness','9201','now')").bind(ORG).run();
  const racedEnv = {
    ...env,
    MEDIA: { get: async (key) => {
      const object = await env.MEDIA.get(key);
      await env.DB.prepare('DELETE FROM memberships WHERE org_id=?1 AND user_github_id=?2').bind(ORG, '9201').run();
      return object;
    } },
  };
  const response = await worker.fetch(new Request(`https://example.com/channels/search?${q({ orgId: ORG, q: 'NeedleStar' })}`, {
    headers: { 'x-session-token': alice },
  }), racedEnv);
  expect(response.status).toBe(200);
  const result = await response.json();
  expect(result.files).toEqual([]);
  expect(JSON.stringify(result)).not.toContain('raced-private-doc');
  expect(JSON.stringify(result)).not.toContain('body must be dropped');
});

test('a media deletion queued during the R2 body fetch cannot leak a stale snippet', async () => {
  await seedFile({ id: 'raced-deleted-doc', body: 'NeedleStar body must be hidden after media deletion.' });
  await env.DB.prepare("INSERT INTO org_settings(org_id,mode,updated_by,updated_at) VALUES (?1,'harness','9201','now')").bind(ORG).run();
  const racedEnv = {
    ...env,
    MEDIA: { get: async (key) => {
      const object = await env.MEDIA.get(key);
      await env.DB.prepare("INSERT INTO media_deletions(key,org_id,created_at,next_at) VALUES (?1,?2,'now','now')").bind(key, ORG).run();
      return object;
    } },
  };
  const response = await worker.fetch(new Request(`https://example.com/channels/search?${q({ orgId: ORG, q: 'NeedleStar' })}`, {
    headers: { 'x-session-token': alice },
  }), racedEnv);
  expect(response.status).toBe(200);
  const result = await response.json();
  expect(result.files).toEqual([]);
  expect(JSON.stringify(result)).not.toContain('raced-deleted-doc');
  expect(JSON.stringify(result)).not.toContain('hidden after media deletion');
});

test('app row content is returned only to users authorized for the app, with snippets and stable caps', async () => {
  await env.DB.prepare("INSERT INTO org_settings(org_id,mode,updated_by,updated_at) VALUES (?1,'harness','9201','now')").bind(ORG).run();
  const publicAppRes = await send('/apps', bob, { orgId: ORG, name: 'Public records', columns: [{ name: 'Title', type: 'text' }] });
  const { app: publicApp } = await publicAppRes.json();
  await send(`/tables/${publicApp.tableId}/rows`, bob, { orgId: ORG, values: { Title: 'NeedleStar public record' } });

  const privateAppRes = await send('/apps', alice, { orgId: ORG, name: 'Private records', columns: [{ name: 'Title', type: 'text' }] });
  const { app: privateApp } = await privateAppRes.json();
  await env.DB.prepare("INSERT INTO hx_app_access(org_id,app_id,visibility,version) VALUES (?1,?2,'private',1)").bind(ORG, privateApp.id).run();
  await env.DB.prepare("INSERT INTO hx_rows(id,table_id,org_id,data,position,created_by,updated_by,created_at,updated_at) VALUES ('private-row',?1,?2,'{\"title\":\"NeedleStar private record\"}',1,'9201','9201','2026-01-01','2026-01-01')").bind(privateApp.tableId, ORG).run();

  const bobResults = await (await get(`/channels/search?${q({ orgId: ORG, q: 'NeedleStar' })}`, bob)).json();
  expect(bobResults.records).toHaveLength(1);
  expect(bobResults.records[0]).toMatchObject({ appId: publicApp.id, appName: 'Public records', tableId: publicApp.tableId, snippet: 'Title: NeedleStar public record' });
  expect(JSON.stringify(bobResults)).not.toContain('private-row');
  expect(JSON.stringify(bobResults)).not.toContain('Private records');

  const aliceResults = await (await get(`/channels/search?${q({ orgId: ORG, q: 'NeedleStar' })}`, alice)).json();
  expect(aliceResults.records.map((record) => record.rowId)).toContain('private-row');
  expect(aliceResults.records.some((record) => record.appId === publicApp.id)).toBe(true);
});

test('Simple mode keeps the legacy message-only response shape', async () => {
  await seedFile({ id: 'simple-doc', body: 'NeedleStar remains in storage.' });
  const result = await (await get(`/channels/search?${q({ orgId: ORG, q: 'NeedleStar' })}`, alice)).json();
  expect(result).toHaveProperty('messages');
  expect(result).toHaveProperty('query');
  expect(result).not.toHaveProperty('files');
  expect(result).not.toHaveProperty('records');
});

test('room-local search returns only room files and readable Apps linked to that room', async () => {
  await env.DB.prepare("INSERT INTO org_settings(org_id,mode,updated_by,updated_at) VALUES (?1,'harness','9201','now')").bind(ORG).run();
  await env.DB.prepare("UPDATE businesses SET private=0 WHERE org_id=?1 AND slug='payroll'").bind(ORG).run();
  await seedFile({ id: 'room-local-doc', scope: 'b:payroll', body: 'RoomSearchTerm in the room file.' });
  await seedFile({ id: 'workspace-wide-doc', body: 'RoomSearchTerm in a workspace file.' });

  const linkedCreate = await send('/apps', alice, { orgId: ORG, name: 'Linked Payroll App', columns: [{ name: 'Title', type: 'text' }] });
  const { app: linkedApp } = await linkedCreate.json();
  await send(`/tables/${linkedApp.tableId}/rows`, alice, { orgId: ORG, values: { Title: 'RoomSearchTerm linked record' } });
  await env.DB.prepare("INSERT INTO hx_app_access(org_id,app_id,visibility,version) VALUES (?1,?2,'private',1)").bind(ORG, linkedApp.id).run();
  await env.DB.prepare("INSERT INTO hx_app_links(org_id,app_id,channel,created_by,created_at) VALUES (?1,?2,'b:payroll','9201','2026-01-01')").bind(ORG, linkedApp.id).run();

  const unlinkedCreate = await send('/apps', alice, { orgId: ORG, name: 'Unlinked App', columns: [{ name: 'Title', type: 'text' }] });
  const { app: unlinkedApp } = await unlinkedCreate.json();
  await send(`/tables/${unlinkedApp.tableId}/rows`, alice, { orgId: ORG, values: { Title: 'RoomSearchTerm unlinked record' } });

  const aliceResult = await (await get(`/channels/room/search?${q({ orgId: ORG, channel: 'b:payroll', q: 'RoomSearchTerm', resources: '1' })}`, alice)).json();
  expect(aliceResult.files.map(file => file.id)).toEqual(['room-local-doc']);
  expect(aliceResult.records).toHaveLength(1);
  expect(aliceResult.records[0]).toMatchObject({ appId: linkedApp.id, appName: 'Linked Payroll App', tableId: linkedApp.tableId, snippet: 'Title: RoomSearchTerm linked record' });
  expect(JSON.stringify(aliceResult)).not.toContain('workspace-wide-doc');
  expect(JSON.stringify(aliceResult)).not.toContain('unlinked record');

  const bobResult = await (await get(`/channels/room/search?${q({ orgId: ORG, channel: 'b:payroll', q: 'RoomSearchTerm', resources: '1' })}`, bob)).json();
  expect(bobResult.files.map(file => file.id)).toEqual(['room-local-doc']);
  expect(bobResult.records).toEqual([]);
  expect(JSON.stringify(bobResult)).not.toContain('Linked Payroll App');
  expect(JSON.stringify(bobResult)).not.toContain('linked record');
});

test('Simple mode room search keeps its exact historical message response even when resources are requested', async () => {
  await seedFile({ id: 'simple-room-doc', scope: 'b:payroll', body: 'RoomSearchTerm remains simple.' });
  const result = await (await get(`/channels/room/search?${q({ orgId: ORG, channel: 'b:payroll', q: 'RoomSearchTerm', resources: '1' })}`, alice)).json();
  expect(Object.keys(result).sort()).toEqual(['messages', 'nextCursor']);
});

test('file and record candidate/result bounds are explicit and deterministic', async () => {
  await env.DB.prepare("INSERT INTO org_settings(org_id,mode,updated_by,updated_at) VALUES (?1,'harness','9201','now')").bind(ORG).run();
  // Body fetches are capped at 25 regardless of how many files match; every
  // request advertises that the bounded result is incomplete.
  for (let i = 0; i < 26; i++) await seedFile({ id: `bounded-${String(i).padStart(2, '0')}`, body: 'NeedleStar bounded body', path: `bounded-${String(i).padStart(2, '0')}.txt` });
  const result = await (await get(`/channels/search?${q({ orgId: ORG, q: 'NeedleStar' })}`, alice)).json();
  expect(result.files).toHaveLength(8);
  expect(result.filesTruncated).toBe(true);
  expect(result.filesNextCursor).toBeTruthy();
  expect(new Set(result.files.map((file) => file.id)).size).toBe(result.files.length);
  const next = await (await get(`/channels/search?${q({ orgId: ORG, q: 'NeedleStar', fileCursor: result.filesNextCursor, skipRecords: '1' })}`, alice)).json();
  expect(next.files.length).toBeGreaterThan(0);
  expect(next.files.some((file) => result.files.some((first) => first.id === file.id))).toBe(false);
});

test('record results continue deterministically after the first bounded page', async () => {
  await env.DB.prepare("INSERT INTO org_settings(org_id,mode,updated_by,updated_at) VALUES (?1,'harness','9201','now')").bind(ORG).run();
  const created = await send('/apps', bob, { orgId: ORG, name: 'Paged records', columns: [{ name: 'Title', type: 'text' }] });
  const { app } = await created.json();
  for (let i = 0; i < 10; i++) {
    const id = `page-row-${String(i).padStart(2, '0')}`;
    await env.DB.prepare(`INSERT INTO hx_rows(id,table_id,org_id,data,position,created_by,updated_by,created_at,updated_at)
      VALUES (?1,?2,?3,?4,?5,'9202','9202',?6,?6)`)
      .bind(id, app.tableId, ORG, JSON.stringify({ title: `NeedleStar record ${i}` }), i, `2026-10-01T00:00:${String(i).padStart(2, '0')}.000Z`).run();
  }
  const first = await (await get(`/channels/search?${q({ orgId: ORG, q: 'NeedleStar' })}`, bob)).json();
  expect(first.records).toHaveLength(8);
  expect(first.recordsNextCursor).toBeTruthy();
  const second = await (await get(`/channels/search?${q({ orgId: ORG, q: 'NeedleStar', recordCursor: first.recordsNextCursor, skipFiles: '1' })}`, bob)).json();
  expect(second.records).toHaveLength(2);
  expect(second.records.some((record) => first.records.some((page) => page.rowId === record.rowId))).toBe(false);
});

function recordApp(id, rowCount = 1) {
  const db = env.DB;
  return [
    db.prepare(`INSERT INTO hx_tables(id,org_id,name,columns,created_by,created_at,updated_at)
      VALUES (?1,?2,?1,'[{"id":"title","name":"Title","type":"text"}]','9201','now','now')`).bind(`table-${id}`, ORG),
    db.prepare(`INSERT INTO hx_apps(id,org_id,name,table_id,definition,created_by,created_at,updated_at)
      VALUES (?1,?2,?1,?3,'{}','9201','now','now')`).bind(id, ORG, `table-${id}`),
    ...Array.from({ length: rowCount }, (_, i) => db.prepare(`INSERT INTO hx_rows(id,table_id,org_id,data,created_by,created_at,updated_at)
      VALUES (?1,?2,?3,'{"title":"NeedleStar"}','9201','now','now')`)
      .bind(`${id}-row-${String(i).padStart(2, '0')}`, `table-${id}`, ORG)),
  ];
}

function searchRecordsWith(onRead, userId = '9202', cursor) {
  const DB = {
    prepare(sql) {
      return {
        bind(...params) {
          const stmt = env.DB.prepare(sql).bind(...params);
          return {
            async all() { await onRead(sql, params); return stmt.all(); },
            async first() { await onRead(sql, params); return stmt.first(); },
          };
        },
      };
    },
  };
  return searchHarnessResources({ DB }, ORG, userId, 'NeedleStar', { skipFiles: true, record: cursor });
}

test('record search bounds policy reads across apps and keeps the per-app cursor windows', async () => {
  const appIds = Array.from({ length: 52 }, (_, i) => `app-${String(i).padStart(2, '0')}`);
  for (const id of appIds) await env.DB.batch(recordApp(id, id === 'app-01' ? 12 : 1));
  await env.DB.prepare(`INSERT INTO hx_app_access(org_id,app_id,visibility,version)
    VALUES (?1,'app-00','private',1),(?1,'app-51','private',1)`).bind(ORG).run();
  await env.DB.prepare(`INSERT INTO hx_app_person_access(org_id,app_id,user_github_id,permission,updated_at)
    VALUES (?1,'app-51','9202','view','now')`).bind(ORG).run();

  let policyReads = 0;
  const scanned = [];
  const first = await searchRecordsWith((sql, params) => {
    if (sql.includes('FROM hx_apps target')) policyReads++;
    if (sql.includes('FROM hx_rows')) scanned.push(params[1]);
  });
  expect(scanned).toEqual(appIds.slice(1).map(id => `table-${id}`));
  expect(first.records.map(row => row.rowId)).toEqual(Array.from({ length: 8 }, (_, i) => `app-01-row-0${i}`));
  expect(first.recordsTruncated).toBe(true);
  const second = await searchRecordsWith(() => {}, '9202', first.recordsNextCursor);
  expect(second.records.map(row => row.rowId)).toEqual([
    'app-01-row-08', 'app-01-row-09', 'app-01-row-10', 'app-01-row-11',
    'app-02-row-00', 'app-03-row-00', 'app-04-row-00', 'app-05-row-00',
  ]);
  expect(policyReads).toBe(4);
});

test('a record window with only raw matches still advances the cursor', async () => {
  await env.DB.batch(recordApp('raw-matches', 12));
  await env.DB.prepare(`UPDATE hx_rows SET data='{"ignored":"NeedleStar"}'
    WHERE org_id=?1 AND table_id='table-raw-matches' AND id<'raw-matches-row-11'`).bind(ORG).run();
  const first = await searchRecordsWith(() => {});
  expect(first.records).toEqual([]);
  expect(first.recordsTruncated).toBe(true);
  expect(JSON.parse(first.recordsNextCursor)).toEqual({ updatedAt: 'now', appId: 'raw-matches', rowId: 'raw-matches-row-10' });
  const second = await searchRecordsWith(() => {}, '9202', first.recordsNextCursor);
  expect(second.records.map(row => row.rowId)).toEqual(['raw-matches-row-11']);
  expect(second.recordsTruncated).toBe(false);
  expect(second.recordsNextCursor).toBeNull();
});

test('record search rechecks earlier apps after later scans and drops revoked cursor metadata', async () => {
  await env.DB.batch([...recordApp('a-revoked', 12), ...recordApp('z-visible')]);
  const result = await searchRecordsWith(async (sql, params) => {
    if (sql.includes('FROM hx_rows') && params[1] === 'table-z-visible') {
      await env.DB.prepare(`INSERT INTO hx_app_access(org_id,app_id,visibility,version)
        VALUES (?1,'a-revoked','private',1)`).bind(ORG).run();
    }
  });
  expect(result.records.map(row => row.rowId)).toEqual(['z-visible-row-00']);
  expect(result.recordsTruncated).toBe(false);
  expect(result.recordsNextCursor).toBeNull();
});

test('record search keeps room and linked-table checks and denies guests', async () => {
  await env.DB.batch([...recordApp('room-app'), ...recordApp('shared-table-app'), ...recordApp('private-linked-app')]);
  await env.DB.prepare(`INSERT INTO hx_app_access(org_id,app_id,visibility,version,room_channel)
    VALUES (?1,'room-app','private',1,'b:payroll'),(?1,'private-linked-app','private',1,NULL)`).bind(ORG).run();
  await env.DB.prepare(`INSERT INTO hx_app_entities(org_id,app_id,entity_key,table_id)
    VALUES (?1,'private-linked-app','linked','table-shared-table-app')`).bind(ORG).run();
  expect((await searchRecordsWith(() => {})).records).toEqual([]);
  await env.DB.prepare(`INSERT INTO conversation_members(org_id,channel,login,added_at)
    VALUES (?1,'b:payroll','bob','now')`).bind(ORG).run();
  expect((await searchRecordsWith(() => {})).records.map(row => row.appId)).toEqual(['room-app']);
  await env.DB.prepare(`UPDATE memberships SET role='guest' WHERE org_id=?1 AND user_github_id='9202'`).bind(ORG).run();
  expect((await searchRecordsWith(sql => expect(sql).not.toContain('FROM hx_rows'))).records).toEqual([]);
});

test.each(['before', 'after'])('a dropped policy read %s scanning fails closed', async when => {
  await env.DB.batch(recordApp('visible'));
  let scanned = false;
  const search = searchRecordsWith(sql => {
    if (sql.includes('FROM hx_rows')) scanned = true;
    if (sql.includes('FROM hx_apps target') && scanned === (when === 'after')) throw new Error('Dropped policy read');
  });
  await expect(search).rejects.toThrow('Dropped policy read');
  expect(scanned).toBe(when === 'after');
});

test('Simple-only preference suppresses resource additions while leaving messages intact', async () => {
  await seedFile({ id: 'simple-only-doc', body: 'NeedleStar stays searchable only from simple search messages.' });
  await env.DB.prepare("INSERT INTO org_settings(org_id,mode,updated_by,updated_at) VALUES (?1,'harness','9201','now')").bind(ORG).run();
  await env.DB.prepare("INSERT INTO hx_user_display_preferences(org_id,user_id,simple_only,revision,updated_at) VALUES (?1,'9201',1,1,'now')").bind(ORG).run();
  const result = await (await get(`/channels/search?${q({ orgId: ORG, q: 'NeedleStar' })}`, alice)).json();
  expect(result).toHaveProperty('messages');
  expect(result).not.toHaveProperty('files');
  expect(result).not.toHaveProperty('records');
});
