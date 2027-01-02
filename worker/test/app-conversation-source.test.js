import {env} from 'cloudflare:test';
import {beforeEach, expect, test} from 'vitest';
import {ROLE_RANK} from '../src/auth.js';
import {MAX_MESSAGE_CHARS} from '../src/channels.js';
import {conversationSource} from '../src/harness/appConversationFeatures.js';
import {mayUseConversation} from '../src/harness/conversationAccess.js';

const org = 'source-picker';
const app = 'app';
const reader = {github_id: 'viewer', login: 'viewer'};
const at = '2026-01-01';
const pick = (db = env.DB, user = reader) => conversationSource(db, org, user, app, {});
const statement = (sql, ...args) => env.DB.prepare(sql).bind(...args);
const room = (slug, privacy = 0, workspace = org) => statement(
  'INSERT INTO businesses(org_id,slug,name,private,created_at) VALUES(?,?,?,?,?)', workspace, slug, slug, privacy, at);
const link = (channel, workspace = org) => statement(
  'INSERT INTO hx_app_links(org_id,app_id,channel,created_by,created_at) VALUES(?,?,?,?,?)', workspace, app, channel, reader.github_id, at);
const message = (channel, id = channel, body = id, date = at, parent = null, deleted = null, workspace = org) => statement(
  'INSERT INTO channel_messages(org_id,channel,id,body,created_at,parent_id,deleted_at) VALUES(?,?,?,?,?,?,?)',
  workspace, channel, id, body, date, parent, deleted);
const join = channel => statement(
  'INSERT INTO conversation_members(org_id,channel,login,added_at) VALUES(?,?,?,?)', org, channel, reader.login, at);
const setWorkspaceRole = role => statement('UPDATE memberships SET role=? WHERE org_id=? AND user_github_id=?',
  role, org, reader.github_id).run();

function beforeFinalSourceCheck(action) {
  return {
    batch: stmts => env.DB.batch(stmts),
    prepare(sql) {
      const query = env.DB.prepare(sql);
      if (!sql.startsWith('SELECT rooms.value AS channel')) return query;
      return {bind(...args) {
        const read = query.bind(...args);
        return {async all() {
          await action();
          return read.all();
        }};
      }};
    },
  };
}

beforeEach(async () => {
  await env.DB.batch([
    statement("INSERT INTO users(github_id,login,created_at) VALUES ('viewer','viewer',?),('peer','peer',?),('guest','guest',?)", at, at, at),
    statement("INSERT INTO memberships(org_id,user_github_id,role,created_at) VALUES (?,'viewer','member',?),(?,'peer','member',?),(?,'guest','guest',?)", org, at, org, at, org, at),
    statement("INSERT INTO hx_apps(id,org_id,name,table_id,definition,created_by,created_at,updated_at) VALUES(?,?,?,?,'{}',?,?,?)", app, org, app, 'table', reader.github_id, at, at),
  ]);
});

test('preserves authorized canonical room order, per-room limits, and preview text', async () => {
  const group = 'g:0123456789abcdef';
  const malformedGroup = 'g:0123456789abcdeX';
  const visible = ['b:public', 'b:joined', 'dm:peer|viewer', 'dm:guest|viewer', 'dm:legacy|viewer',
    group, 'ag:assistant|viewer', 'ag:assigned|viewer'];
  const hidden = ['b:private', 'b:orphan', 'b:tombstone', 'b:UPPER', 'b:foreign',
    'dm:viewer|peer', 'dm:peer|viewer|extra', 'dm:peer|stranger', 'dm:stranger|viewer',
    malformedGroup, 'g:abcdef0123456789', 'ag:restricted|viewer', 'ag:stale|viewer'];
  const body = 'a'.repeat(119) + '🙂終';
  const links = [...visible, ...hidden].reverse();
  await env.DB.batch([
    statement("INSERT INTO memberships(org_id,user_github_id,created_at) VALUES (?,'legacy',?)", org, at),
    room('public'), room('joined', 1), join('b:joined'), room('private', 1), room('tombstone'),
    room('UPPER'), room('foreign', 0, 'other'), join(group), join(malformedGroup),
    statement("INSERT INTO hx_room_access(org_id,channel,version,deleted_at) VALUES(?,'b:tombstone',1,?)", org, at),
    statement("INSERT INTO custom_agents(org_id,id,handle,name,instructions,owner_login,created_at,updated_at) VALUES(?,'assistant','assistant','Assistant','','peer',?,?),(?,'restricted','restricted','Restricted','','peer',?,?)", org, at, at, org, at, at),
    statement("INSERT INTO hx_agent_profiles(org_id,agent_id,access,updated_at) VALUES(?,'restricted','private',?)", org, at),
    ...['assigned', 'stale'].flatMap(id => [
      statement("INSERT INTO custom_agents(org_id,id,handle,name,instructions,owner_login,created_at,updated_at,provider) VALUES(?,?,?,?,'','peer',?,?,'claude')", org, id, id, id, at, at),
      statement("INSERT INTO hx_agent_profiles(org_id,agent_id,access,updated_at) VALUES(?,?,'private',?)", org, id, at),
      statement("INSERT INTO hx_agent_members(org_id,agent_id,user_id,role,member_since,updated_by,updated_at) VALUES(?,?,'viewer','member',?,'peer',?)", org, id, id === 'assigned' ? at : '2025-01-01', at),
    ]),
    ...links.flatMap(channel => [link(channel), message(channel)]),
    link('b:foreign-link', 'other'), room('foreign-link'), message('b:foreign-link'),
    message('b:public', 'foreign-message', 'foreign', '2026-02-01', null, null, 'other'),
    message('b:public', 'reply', 'reply', '2026-02-01', 'b:public'),
    message('b:public', 'deleted', 'deleted', '2026-02-01', null, at),
    ...Array.from({length: 31}, (_, i) => message('b:public', 'root-' + i, body, `2026-01-${String(i + 1).padStart(2, '0')}T12:00:00Z`)),
  ]);
  const {results: storedLinks} = await statement('SELECT channel FROM hx_app_links WHERE org_id=? AND app_id=?', org, app).all();
  const expected = storedLinks.filter(({channel}) => visible.includes(channel)).flatMap(({channel}) =>
    channel === 'b:public' ? Array.from({length: 30}, (_, i) => 'root-' + (30 - i)) : [channel]);
  const {candidates} = await pick();
  expect(candidates.map(({id}) => id)).toEqual(expected);
  expect(candidates.find(({id}) => id === 'root-30').body).toBe(body.slice(0, 120));
  expect(await pick(env.DB, {github_id: 'peer'})).toEqual({candidates: []});
  expect(await pick(env.DB, {github_id: 'guest'})).toMatchObject({status: 404});
});

test('agent people grants require a matching login string', async () => {
  const channel = 'ag:restricted|1';
  await env.DB.batch([
    statement("UPDATE users SET login='1' WHERE github_id='viewer'"),
    statement("INSERT INTO custom_agents(org_id,id,handle,name,instructions,owner_login,created_at,updated_at) VALUES(?,'restricted','restricted','Restricted','','peer',?,?)", org, at, at),
    statement("INSERT INTO hx_agent_profiles(org_id,agent_id,access,people,updated_at) VALUES(?,'restricted','people','[1]',?)", org, at),
    link(channel), message(channel),
  ]);
  expect(await pick()).toEqual({candidates: []});
  await statement("UPDATE hx_agent_profiles SET people=? WHERE org_id=? AND agent_id='restricted'", '["1"]', org).run();
  expect((await pick()).candidates.map(row => row.channel)).toEqual([channel]);
});

test('business previews agree with shared permissions after room and role changes', async () => {
  const rooms = ['b:public', 'b:private'];
  await env.DB.batch([
    room('public'), room('private', 1), join('b:private'),
    ...rooms.flatMap(channel => [link(channel), message(channel)]),
  ]);
  async function expectAccess(expected, db = env.DB) {
    const {candidates = []} = await pick(db);
    const shared = [];
    for (const channel of rooms) {
      if (await mayUseConversation(env.DB, org, reader.github_id, channel)) shared.push(channel);
    }
    expect(shared).toEqual(expected);
    expect(candidates.map(row => row.channel).sort()).toEqual([...shared].sort());
  }
  for (const role of ROLE_RANK.keys()) {
    if (role === 'guest') continue;
    await setWorkspaceRole(` ${role.toUpperCase()} `);
    await expectAccess(rooms);
  }
  await statement("UPDATE businesses SET private=1 WHERE org_id=? AND slug='public'", org).run();
  await expectAccess(['b:private']);
  await expectAccess([], {
    prepare: sql => env.DB.prepare(sql),
    async batch(stmts) {
      await setWorkspaceRole(' Guest ');
      return env.DB.batch(stmts);
    },
  });
  await setWorkspaceRole('member');
  await statement("INSERT INTO hx_room_access(org_id,channel,version,deleted_at) VALUES(?,'b:private',1,?)", org, at).run();
  await expectAccess([]);
});

async function seedRooms(count) {
  await env.DB.batch(Array.from({length: count}, (_, i) => {
    const slug = 'room-' + String(i).padStart(2, '0');
    return [room(slug, 1), link('b:' + slug), join('b:' + slug), message('b:' + slug)];
  }).flat());
}

test.each([1, 40])('reads %i linked rooms in bounded database calls', async count => {
  await seedRooms(count);
  let reads = 0;
  const real = new WeakMap();
  const measure = async call => {
    reads++;
    // Model a slow binding without relying on a wall-clock assertion.
    await new Promise(resolve => setTimeout(resolve, 1));
    return call();
  };
  const wrap = stmt => {
    const wrapped = {
      bind: (...args) => wrap(stmt.bind(...args)),
      first: () => measure(() => stmt.first()),
      all: () => measure(() => stmt.all()),
    };
    real.set(wrapped, stmt);
    return wrapped;
  };
  const db = {
    prepare: sql => wrap(env.DB.prepare(sql)),
    batch: stmts => measure(() => env.DB.batch(stmts.map(stmt => real.get(stmt)))),
  };
  expect((await pick(db)).candidates).toHaveLength(count);
  expect(reads).toBeLessThanOrEqual(count === 1 ? 4 : 6);
});

test.each(['missing', 'failed'])('a %s batch result aborts the entire candidate read', async failure => {
  await seedRooms(40);
  let batches = 0;
  const db = {
    prepare: sql => env.DB.prepare(sql),
    async batch(stmts) {
      const results = await env.DB.batch(stmts);
      if (++batches !== 2) return results;
      if (failure === 'missing') return results.slice(1);
      return [{...results[0], success: false}, ...results.slice(1)];
    },
  };
  await expect(pick(db)).rejects.toThrow();
});

test('a revocation during a later batch also removes earlier candidates', async () => {
  await seedRooms(40);
  let batches = 0;
  const db = {
    prepare: sql => env.DB.prepare(sql),
    async batch(stmts) {
      if (++batches === 2) {
        await statement("DELETE FROM conversation_members WHERE org_id=? AND channel IN ('b:room-00','b:room-39')", org).run();
      }
      return env.DB.batch(stmts);
    },
  };
  const {candidates} = await pick(db);
  expect(candidates).toHaveLength(38);
  expect(candidates.map(({channel}) => channel)).not.toContain('b:room-00');
  expect(candidates.map(({channel}) => channel)).not.toContain('b:room-39');
});

test('mixed lists recheck DM, group and agent access at the final read', async () => {
  await seedRooms(1);
  const group = 'g:0123456789abcdef';
  const dm = 'dm:peer|viewer';
  const agent = 'ag:assigned|viewer';
  await env.DB.batch([
    join(group),
    statement("INSERT INTO custom_agents(org_id,id,handle,name,instructions,owner_login,created_at,updated_at) VALUES(?,'assigned','assigned','Assigned','','peer',?,?)", org, at, at),
    ...[group, dm, agent].flatMap(channel => [link(channel), message(channel)]),
  ]);
  const db = beforeFinalSourceCheck(() => env.DB.batch([
    statement('DELETE FROM conversation_members WHERE org_id=? AND channel=?', org, group),
    statement("DELETE FROM memberships WHERE org_id=? AND user_github_id='peer'", org),
    statement("INSERT INTO hx_agent_profiles(org_id,agent_id,access,updated_at) VALUES(?,'assigned','private',?)", org, at),
  ]));
  expect((await pick(db)).candidates.map(row => row.channel)).toEqual(['b:room-00']);
});

test('final business preview check rejects malformed and unknown workspace roles', async () => {
  await seedRooms(33);
  for (const role of ['\t GuEsT \u00a0', 'unknown']) {
    await setWorkspaceRole('member');
    const db = beforeFinalSourceCheck(() => setWorkspaceRole(role));
    expect((await pick(db)).candidates).toHaveLength(0);
  }
});

test('a full batch bounds max-length bodies, including embedded NULs', async () => {
  await seedRooms(32);
  const body = '日'.repeat(118) + '\0🙂' + '日'.repeat(MAX_MESSAGE_CHARS - 121);
  await statement(`WITH RECURSIVE messages(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM messages WHERE n<30)
    INSERT INTO channel_messages(org_id,channel,id,body,created_at)
    SELECT org_id,channel,channel||':'||n,?1,'2026-02-01' FROM hx_app_links CROSS JOIN messages
    WHERE org_id=?2 AND app_id=?3`, body, org, app).run();
  const db = {
    prepare: sql => env.DB.prepare(sql),
    async batch(stmts) {
      const results = await env.DB.batch(stmts);
      const bytes = new TextEncoder().encode(JSON.stringify(results)).length;
      expect(bytes).toBeLessThan(1_100_000);
      return results;
    },
  };
  const {candidates} = await pick(db);
  expect(candidates).toHaveLength(960);
  expect(new Set(candidates.map(row => row.body))).toEqual(new Set([body.slice(0, 120)]));
});
