import { env } from 'cloudflare:test';
import { beforeEach, expect, test } from 'vitest';
import { createHash } from 'node:crypto';
import worker from '../src/index.js';
import { createSession, upsertMembership, upsertUser } from '../src/db.js';
import { appendFileVersion, createFileLedger } from '../src/harness/fileVersionLedger.js';
import { memberRef } from '../src/team.js';

const orgId = 'personal:progress-access';
const query = new URLSearchParams({ orgId, q: 'NeedleStar', skipRecords: '1' });
let token;

async function room(slug, privateRoom = 0) {
  await env.DB.prepare('INSERT INTO businesses (org_id, slug, name, private, created_at) VALUES (?1, ?2, ?2, ?3, ?4)')
    .bind(orgId, slug, privateRoom, '2026-01-01').run();
}

async function join(channel) {
  await env.DB.prepare("INSERT OR IGNORE INTO conversation_members (org_id, channel, login, added_at) VALUES (?1, ?2, 'alice', '2026-01-01')")
    .bind(orgId, channel).run();
}

async function messages(channels) {
  await env.DB.batch(channels.map((channel, index) => env.DB.prepare(
    "INSERT INTO channel_messages (id, org_id, channel, author_login, kind, body, created_at) VALUES (?1, ?2, ?3, 'alice', 'message', 'NeedleStar', '2026-11-17')",
  ).bind(`message-${index}`, orgId, channel)));
}

async function progress({ afterScan, beforeRoomRead } = {}) {
  let scanned = false;
  let rechecking = false;
  let roomReads = 0;
  const request = new Request(`https://example.com/channels/search/progress?${query}`, { headers: { 'x-session-token': token } });
  const response = await worker.fetch(request, {
    ...env,
    DB: {
      batch: env.DB.batch.bind(env.DB),
      prepare(sql) {
        const statement = env.DB.prepare(sql);
        if (scanned && sql.startsWith("SELECT github_id, login, name, avatar_url, locale, email")) rechecking = true;
        if (!rechecking || !/\b(?:businesses|hx_room_access)\b/.test(sql)) return statement;
        const attempt = ++roomReads;
        if (!beforeRoomRead) return statement;
        return { bind: (...args) => ({
          async all() {
            await beforeRoomRead(attempt);
            return statement.bind(...args).all();
          },
        }) };
      },
    },
    MEDIA: {
      async get(key) {
        const object = await env.MEDIA.get(key);
        await afterScan?.();
        scanned = true;
        return object;
      },
    },
  });
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toContain('text/event-stream');
  const events = (await response.text()).trim().split('\n\n').map(block => {
    const [event, data] = block.split('\n');
    return { name: event.slice(7), data: JSON.parse(data.slice(6)) };
  });
  expect(scanned).toBe(true);
  return { events, roomReads };
}

beforeEach(async () => {
  for (const [githubId, login, role] of [['801', 'alice', 'member'], ['802', 'bob', 'guest']]) {
    await upsertUser(env.DB, { githubId, login, name: login, locale: 'en' });
    await upsertMembership(env.DB, orgId, githubId, role);
  }
  token = await createSession(env.DB, '801', 'progress_alice');
  await env.DB.prepare("INSERT INTO org_settings (org_id, mode, updated_by, updated_at) VALUES (?1, 'harness', '801', '2026-01-01')")
    .bind(orgId).run();
  await seedFile('progress-doc');
});

async function seedFile(fileId) {
  const bytes = new TextEncoder().encode('NeedleStar file body');
  const objectKey = `org/${encodeURIComponent(orgId)}/workspace-files/${fileId}`;
  await env.MEDIA.put(objectKey, bytes);
  await createFileLedger(env.DB, { orgId, fileId, scope: 'workspace', path: `${fileId}.txt`, createdBy: '801' });
  await appendFileVersion(env.DB, {
    orgId, fileId, expectedVersion: 0, createdBy: '801', objectKey,
    contentHash: createHash('sha256').update(bytes).digest('hex'), contentType: 'text/plain', size: bytes.byteLength,
  });
}

test('final search reads Room authority once and preserves the streamed response', async () => {
  const channels = ['b:general', 'b:private', 'b:legacy', 'b:other', 'b:busy', 'b:busy', 'dm:alice|bob', 'g:0123456789abcdef', 'ag:example|alice'];
  for (const slug of ['general', 'other', 'busy']) await room(slug);
  await room('private', 1);
  await join('b:private');
  await join('g:0123456789abcdef');
  await messages(channels);

  const { events, roomReads } = await progress();
  const normal = await (await worker.fetch(new Request(`https://example.com/channels/search?${query}`, {
    headers: { 'x-session-token': token },
  }), env)).json();
  expect(events.slice(0, 2)).toEqual([
    { name: 'progress', data: { step: 'messages' } },
    { name: 'progress', data: { step: 'resources', stats: { messages: 8, threads: 8, rooms: 5 } } },
  ]);
  expect(events[2]).toEqual({
    name: 'complete',
    data: { ...normal, stats: { messages: 8, threads: 8, rooms: 5, files: 1, records: 0, filesTruncated: false, recordsTruncated: false } },
  });
  expect(events[2].data.messages.map(message => message.channel)).toEqual([
    'g:0123456789abcdef', `dm:${await memberRef(orgId, '802')}`, 'b:busy', 'b:busy', 'b:other', 'b:legacy', 'b:private', 'b:general',
  ]);
  expect(roomReads).toBe(1);
});

test.each([
  ['member', ['b:legacy-joined', 'b:public', 'b:readable']],
  [' GUEST ', ['b:legacy-joined', 'b:readable']],
])('final search reads changed Room permissions for role %j', async (role, visible) => {
  for (const slug of ['readable', 'public', 'deleted', 'made-private']) await room(slug);
  await room('private', 1);
  for (const key of ['b:readable', 'b:deleted', 'b:private', 'b:legacy-joined', 'b:INVALID', 'b:']) await join(key);
  await messages(['b:readable', 'b:public', 'b:deleted', 'b:made-private', 'b:private', 'b:legacy-joined', 'b:INVALID', 'b:']);

  const { events } = await progress({ afterScan: async () => {
    await env.DB.batch([
      env.DB.prepare("UPDATE memberships SET role = ?2 WHERE org_id = ?1 AND user_github_id = '801'").bind(orgId, role),
      env.DB.prepare("DELETE FROM conversation_members WHERE org_id = ?1 AND channel = 'b:private' AND login = 'alice'").bind(orgId),
      env.DB.prepare("INSERT INTO hx_room_access (org_id, channel, version, deleted_at) VALUES (?1, 'b:deleted', 1, '2026-12-01')").bind(orgId),
      env.DB.prepare("UPDATE businesses SET private = 1 WHERE org_id = ?1 AND slug = 'made-private'").bind(orgId),
    ]);
  } });
  expect(events[1].data.stats.messages).toBe(8);
  expect(events[2].name).toBe('complete');
  expect(events[2].data.messages.map(message => message.channel)).toEqual(visible);
  expect(events[2].data.stats).toMatchObject({ messages: visible.length, rooms: visible.length });
});

test.each([
  ['workspace membership', "DELETE FROM memberships WHERE org_id = ?1 AND user_github_id = '801'"],
  ['login', "DELETE FROM users WHERE github_id = '801'"],
  ['session', "DELETE FROM sessions WHERE github_id = '801'"],
])('final search emits the access-changed error after losing %s', async (_, sql) => {
  await messages(['b:legacy']);
  const { events, roomReads } = await progress({ afterScan: () => env.DB.prepare(sql).bind(...(sql.includes('?1') ? [orgId] : [])).run() });
  expect(events[1].data.stats.messages).toBe(1);
  expect(events[2]).toEqual({ name: 'error', data: { message: 'Search access changed. Run the search again.' } });
  expect(roomReads).toBe(0);
});

test('final search fails closed if the Room authority read throws', async () => {
  await room('private', 1);
  await join('b:private');
  await messages(['b:private', 'b:legacy']);
  const { events, roomReads } = await progress({ beforeRoomRead() { throw new Error('Room authority read failed'); } });
  expect(roomReads).toBe(1);
  expect(events[1].data.stats.messages).toBe(2);
  expect(events[2]).toEqual({ name: 'error', data: { message: 'Could not finish the workspace search. Try again.' } });
  expect(events).toHaveLength(3);
});

test.each([
  ['one dropped read', attempt => attempt === 1],
  ['persistent dropped reads', () => true],
])('final search withholds all hits after %s at the D1 binding', async (_, dropped) => {
  await room('private', 1);
  await join('b:private');
  await messages(['b:private', 'b:legacy', 'dm:alice|bob']);
  const { events, roomReads } = await progress({ beforeRoomRead(attempt) {
    if (dropped(attempt)) throw new Error('D1_ERROR', { cause: new Error('Network connection lost') });
  } });

  expect(events.map(event => event.name)).toEqual(['progress', 'progress', 'error']);
  expect(roomReads).toBe(1);
});

test.each([
  ['the login', "DELETE FROM users WHERE github_id = '801'"],
  ['workspace membership', "DELETE FROM memberships WHERE org_id = ?1 AND user_github_id = '801'"],
  ['the session', "DELETE FROM sessions WHERE github_id = '801'"],
  ['the session by expiry', "UPDATE sessions SET expires_at = '2026-12-01T00:00:00.000Z' WHERE github_id = '801'"],
  ['the workspace session', "UPDATE session_workspaces SET ended_at = '2026-12-01' WHERE org_id = ?1"],
])('final search denies when %s is lost between the caller check and the Room read', async (_, sql) => {
  await messages(['b:legacy', 'dm:alice|bob']);
  const { events, roomReads } = await progress({ beforeRoomRead: () =>
    env.DB.prepare(sql).bind(...(sql.includes('?1') ? [orgId] : [])).run(),
  });

  expect(events[1].data.stats.messages).toBe(2);
  expect(events[2]).toEqual({ name: 'error', data: { message: 'Search access changed. Run the search again.' } });
  expect(roomReads).toBe(1);
});

test('a live viewer still receives the safe hits when every candidate Room is deleted', async () => {
  await messages(['b:legacy', 'dm:alice|bob']);
  const { events, roomReads } = await progress({ beforeRoomRead: () => env.DB.prepare(
    "INSERT INTO hx_room_access (org_id, channel, version, deleted_at) VALUES (?1, 'b:legacy', 1, '2026-12-01')",
  ).bind(orgId).run() });

  expect(events[2].name).toBe('complete');
  expect(events[2].data.messages.map(message => message.channel)).toEqual([`dm:${await memberRef(orgId, '802')}`]);
  expect(events[2].data.files.map(file => file.id)).toEqual(['progress-doc']);
  expect(roomReads).toBe(1);
});

test('cancellation during the second file body stops later file and authorization reads', async () => {
  await seedFile('second-doc');
  await seedFile('third-doc');
  const abort = new AbortController();
  let objectsRead = 0;
  let readsAfterCancel = 0;
  const request = new Request(`https://example.com/channels/search/progress?${query}`, {
    headers: { 'x-session-token': token }, signal: abort.signal,
  });
  const response = await worker.fetch(request, {
    ...env,
    DB: {
      batch: env.DB.batch.bind(env.DB),
      prepare(sql) {
        if (abort.signal.aborted) readsAfterCancel++;
        return env.DB.prepare(sql);
      },
    },
    MEDIA: { async get(key) {
      const object = await env.MEDIA.get(key);
      const attempt = ++objectsRead;
      return {
        size: object.size,
        async arrayBuffer() {
          const body = object.arrayBuffer();
          if (attempt === 2) abort.abort();
          return body;
        },
      };
    } },
  });
  const canceledStream = await response.text();
  expect(canceledStream).toContain('event: progress');
  expect(canceledStream).not.toContain('event: complete');
  expect(canceledStream).not.toContain('event: error');
  expect(objectsRead).toBe(2);
  expect(readsAfterCancel).toBe(0);

  const { events } = await progress();
  expect(events.at(-1).name).toBe('complete');
  expect(events.at(-1).data.files).toHaveLength(3);
});

test('cancellation of the response discards an unopened file body returned by the current lookup', async () => {
  await seedFile('second-doc');
  const lookupStarted = Promise.withResolvers();
  const releaseLookup = Promise.withResolvers();
  const bodyAction = Promise.withResolvers();
  let objectsRead = 0;
  const request = new Request(`https://example.com/channels/search/progress?${query}`, { headers: { 'x-session-token': token } });
  const response = await worker.fetch(request, {
    ...env,
    MEDIA: { async get(key) {
      const object = await env.MEDIA.get(key);
      if (++objectsRead === 1) return object;
      lookupStarted.resolve();
      await releaseLookup.promise;
      return {
        size: object.size,
        body: { async cancel() {
          await object.body.cancel();
          bodyAction.resolve('discarded');
        } },
        async arrayBuffer() {
          bodyAction.resolve('read');
          return object.arrayBuffer();
        },
      };
    } },
  });
  await lookupStarted.promise;

  await response.body.cancel();
  releaseLookup.resolve();

  expect(await bodyAction.promise).toBe('discarded');
  expect(objectsRead).toBe(2);
});

test('cancellation during a record read prevents the next app query', async () => {
  for (const name of ['First app', 'Second app']) {
    const created = await worker.fetch(new Request('https://example.com/apps', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-session-token': token },
      body: JSON.stringify({ orgId, name, columns: [{ name: 'Title', type: 'text' }] }),
    }), env);
    expect(created.ok).toBe(true);
  }
  const abort = new AbortController();
  const recordQuery = new URLSearchParams({ orgId, q: 'NeedleStar', skipFiles: '1' });
  let recordReads = 0;
  const response = await worker.fetch(new Request(`https://example.com/channels/search/progress?${recordQuery}`, {
    headers: { 'x-session-token': token }, signal: abort.signal,
  }), {
    ...env,
    DB: {
      batch: env.DB.batch.bind(env.DB),
      prepare(sql) {
        const statement = env.DB.prepare(sql);
        if (!sql.startsWith('SELECT id,data,updated_at FROM hx_rows')) return statement;
        return { bind: (...args) => ({
          async all() {
            const rows = await statement.bind(...args).all();
            if (++recordReads === 1) abort.abort();
            return rows;
          },
        }) };
      },
    },
  });
  const canceledStream = await response.text();
  expect(canceledStream).toContain('event: progress');
  expect(canceledStream).not.toContain('event: complete');
  expect(recordReads).toBe(1);
});
