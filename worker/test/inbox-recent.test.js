import { env } from 'cloudflare:test';
import { expect, test } from 'vitest';
import { activityFeed, channelActivity, threadsFor } from '../src/channels.js';

const org = 'inbox-recent';
const members = [
  { login: 'alice', ref: 'alice-ref', name: 'Alice' },
  { login: 'bob', ref: 'bob-ref', name: 'Bob' },
];

test.each([false, true])('recent inbox index preserves the winning sidebar preview (statistics: %s)', async analyzed => {
  await env.DB.prepare(`INSERT INTO channel_messages
    (id,org_id,channel,body,created_at,parent_id,also_channel,author_login) VALUES
    ('reply-first',?1,'b:room','Reply','same time','root',1,'bob'),
    ('root-last',?1,'b:room','Root','same time',NULL,0,'alice')`).bind(org).run();
  if (analyzed) await env.DB.exec('ANALYZE channel_messages');

  const activity = await channelActivity(env.DB, org, 'alice', members);
  expect(activity.map(entry => entry._row.id)).toEqual(['root-last', 'reply-first']);
});

test('inbox reads seek to the workspace window or one thread', async () => {
  const recent = [];
  const db = {
    prepare(sql) {
      return {
        bind(...args) {
          if (/LIMIT (500|1000)$/.test(sql)) recent.push({ sql, args });
          return env.DB.prepare(sql).bind(...args);
        },
      };
    },
  };
  await activityFeed(db, org, 'alice', members);
  await threadsFor(db, org, 'alice', members);
  expect(recent).toHaveLength(2);
  for (const { sql, args } of recent) {
    const { results } = await env.DB.prepare('EXPLAIN QUERY PLAN ' + sql).bind(...args).all();
    const plan = results.map(row => row.detail).join('\n');
    expect(plan).toMatch(/idx_channel_messages_live_recent \(org_id=\? AND created_at>\?\)/);
    expect(plan).not.toContain('B-TREE FOR ORDER BY');
  }
  recent.length = 0;
  await activityFeed(db, org, 'alice', members, { parentId: 'root' });
  await threadsFor(db, org, 'alice', members, { parentId: 'root' });
  expect(recent).toHaveLength(2);
  const [activity, threads] = await Promise.all(recent.map(async ({ sql, args }) => {
    const { results } = await env.DB.prepare('EXPLAIN QUERY PLAN ' + sql).bind(...args).all();
    return results.map(row => row.detail).join('\n');
  }));
  expect(activity).toMatch(/SEARCH m USING INDEX sqlite_autoindex_channel_messages_1 \(id=\?\)/);
  expect(activity).toMatch(/idx_channel_thread_page \(org_id=\? AND parent_id=\? AND created_at>\?\)/);
  expect(threads).toMatch(/idx_channel_thread_page \(org_id=\? AND parent_id=\? AND created_at>\?\)/);
});

test('inbox caps retain visible older replies and order timestamp ties by insertion', async () => {
  const at = new Date(Date.now() - 60_000).toISOString();
  const newer = new Date(Date.now() - 30_000).toISOString();
  await env.DB.batch([
    env.DB.prepare("INSERT INTO businesses(org_id,slug,name,created_at,private) VALUES (?1,'closed','Closed',?2,1)").bind(org, at),
    env.DB.prepare(`INSERT INTO channel_messages(id,org_id,channel,author_login,body,created_at,parent_id,deleted_at) VALUES
      ('root',?1,'b:open','alice','Root',?2,NULL,NULL),
      ('z-first',?1,'b:open','bob','@Alice first',?2,'root',NULL),
      ('a-second',?1,'b:open','bob','@Alice second',?2,'root',NULL),
      ('deleted',?1,'b:open','bob','@Alice deleted',?3,'root',?3),
      ('foreign','foreign-org','b:open','bob','@Alice foreign',?3,'root',NULL),
      ('closed-root',?1,'b:closed','alice','Closed root',?3,NULL,NULL)`).bind(org, at, newer),
    env.DB.prepare(`WITH RECURSIVE n(i) AS (VALUES (1) UNION ALL SELECT i+1 FROM n WHERE i<1100)
      INSERT INTO channel_messages(id,org_id,channel,author_login,body,created_at,parent_id)
      SELECT 'hidden-'||i,?1,'b:closed','bob','@Alice hidden',?2,'closed-root' FROM n`).bind(org, newer),
  ]);

  const feed = await activityFeed(env.DB, org, 'alice', members);
  expect(feed.items.map(item => item.message.id)).toEqual(['z-first', 'a-second']);
  const threads = await threadsFor(env.DB, org, 'alice', members);
  expect(threads).toHaveLength(1);
  expect(threads[0].parent.id).toBe('root');
  expect(threads[0].replies.map(reply => reply.id)).toEqual(['a-second', 'z-first']);
  expect(threads[0].replyCount).toBe(2);
  expect(await activityFeed(env.DB, org, 'alice', members, { parentId: 'root' })).toEqual(feed);
  expect((await activityFeed(env.DB, org, 'alice', members, { parentId: 'closed-root' })).items).toEqual([]);
  expect(await threadsFor(env.DB, org, 'alice', members, { parentId: 'closed-root' })).toEqual([]);

  await env.DB.batch([
    env.DB.prepare("INSERT INTO users(github_id,login,name,created_at) VALUES ('guest-id','alice','Alice',?1)").bind(at),
    env.DB.prepare("INSERT INTO memberships(org_id,user_github_id,role,created_at) VALUES (?1,'guest-id','guest',?2)").bind(org, at),
  ]);
  expect((await activityFeed(env.DB, org, 'alice', members)).items).toEqual([]);
  expect(await threadsFor(env.DB, org, 'alice', members)).toEqual([]);
  await env.DB.prepare("INSERT INTO conversation_members(org_id,channel,login,added_at) VALUES (?1,'b:open','alice',?2)").bind(org, at).run();
  expect(await activityFeed(env.DB, org, 'alice', members)).toEqual(feed);
  expect(await threadsFor(env.DB, org, 'alice', members)).toEqual(threads);

  await env.DB.prepare("UPDATE channel_messages SET deleted_at=?2 WHERE org_id=?1 AND id='z-first'").bind(org, newer).run();
  expect((await activityFeed(env.DB, org, 'alice', members)).items.map(item => item.message.id)).toEqual(['a-second']);
  expect((await threadsFor(env.DB, org, 'alice', members))[0].replyCount).toBe(1);
});

test('timestamp ties at both inbox caps favor earlier rows within the first parent', async () => {
  const at = new Date(Date.now() - 30_000).toISOString();
  const older = new Date(Date.now() - 60_000).toISOString();
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO channel_messages(id,org_id,channel,author_login,body,created_at,parent_id) VALUES
      ('a-root',?1,'b:open','bob','Starter',?2,NULL),
      ('z-root',?1,'b:open','bob','Starter',?2,NULL),
      ('z-reply',?1,'b:open','bob','@Alice in another thread',?3,'z-root')`).bind(org, older, at),
    env.DB.prepare(`WITH RECURSIVE n(i) AS (VALUES (1) UNION ALL SELECT i+1 FROM n WHERE i<1002)
      INSERT INTO channel_messages(id,org_id,channel,author_login,body,created_at,parent_id)
      SELECT 'a-'||i,?1,'b:open','bob',CASE WHEN i IN (1,500,501,1000,1001) THEN '@Alice' ELSE 'Reply' END,?2,'a-root'
      FROM n ORDER BY i`).bind(org, at),
  ]);

  for (const options of [{}, { parentId: 'a-root' }]) {
    const feed = await activityFeed(env.DB, org, 'alice', members, options);
    expect(feed.items.map(item => item.message.id)).toEqual(['a-1', 'a-500']);
  }
  const threads = await threadsFor(env.DB, org, 'alice', members);
  expect(threads.map(thread => thread.parent.id)).toEqual(['a-root']);
  expect(threads[0].replies.map(reply => reply.id)).toEqual(['a-2', 'a-1']);
  const scoped = await threadsFor(env.DB, org, 'alice', members, { parentId: 'a-root' });
  expect(scoped[0].replies.map(reply => reply.id)).toEqual(['a-1001', 'a-1002']);
});

test('a sparse guest inbox finds invited replies without scanning rooms per hidden message', async () => {
  const at = new Date(Date.now() - 60_000).toISOString();
  const newer = new Date(Date.now() - 30_000).toISOString();
  await env.DB.batch([
    env.DB.prepare("INSERT INTO users(github_id,login,name,created_at) VALUES ('guest-id','alice','Alice',?1)").bind(at),
    env.DB.prepare("INSERT INTO memberships(org_id,user_github_id,role,created_at) VALUES (?1,'guest-id','guest',?2)").bind(org, at),
    env.DB.prepare("INSERT INTO conversation_members(org_id,channel,login,added_at) VALUES (?1,'b:invited','alice',?2)").bind(org, at),
    env.DB.prepare(`WITH RECURSIVE n(i) AS (VALUES (1) UNION ALL SELECT i+1 FROM n WHERE i<80)
      INSERT INTO businesses(org_id,slug,name,created_at,private)
      SELECT ?1,'other-'||i,'Room '||i,?2,1 FROM n
      UNION ALL SELECT ?1,'invited','Invited',?2,1
      UNION ALL SELECT ?1,'public','Public',?2,0`).bind(org, at),
    env.DB.prepare(`INSERT INTO channel_messages(id,org_id,channel,author_login,body,created_at,parent_id) VALUES
      ('invited-root',?1,'b:invited','bob','Starter',?2,NULL),
      ('invited-reply',?1,'b:invited','bob','@Alice invited',?2,'invited-root'),
      ('public-root',?1,'b:public','bob','Starter',?2,NULL)`).bind(org, at),
    env.DB.prepare(`WITH RECURSIVE n(i) AS (VALUES (1) UNION ALL SELECT i+1 FROM n WHERE i<1100)
      INSERT INTO channel_messages(id,org_id,channel,author_login,body,created_at,parent_id)
      SELECT 'public-'||i,?1,'b:public','bob','@Alice hidden',?2,'public-root' FROM n`).bind(org, newer),
  ]);
  const reads = [];
  const db = {
    prepare(sql) {
      const statement = env.DB.prepare(sql);
      if (!/LIMIT (500|1000)$/.test(sql)) return statement;
      return {
        bind(...args) {
          return {
            async all() {
              const result = await statement.bind(...args).all();
              reads.push(result.meta.rows_read);
              return result;
            },
          };
        },
      };
    },
  };
  const feed = await activityFeed(db, org, 'alice', members);
  expect(feed.items.map(item => item.message.id)).toEqual(['invited-reply']);
  const threads = await threadsFor(db, org, 'alice', members);
  expect(threads.map(thread => thread.parent.id)).toEqual(['invited-root']);
  expect(reads).toHaveLength(2);
  for (const rows of reads) expect(rows).toBeLessThan(5000);
});
