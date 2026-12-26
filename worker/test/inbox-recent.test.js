import { env } from 'cloudflare:test';
import { expect, test } from 'vitest';
import { activityFeed, threadsFor } from '../src/channels.js';

const org = 'inbox-recent';
const members = [
  { login: 'alice', ref: 'alice-ref', name: 'Alice' },
  { login: 'bob', ref: 'bob-ref', name: 'Bob' },
];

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
    expect(plan).not.toMatch(/B-TREE FOR .*ORDER BY/);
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
  expect(feed.items.map(item => item.message.id)).toEqual(['a-second', 'z-first']);
  const threads = await threadsFor(env.DB, org, 'alice', members);
  expect(threads).toHaveLength(1);
  expect(threads[0].parent.id).toBe('root');
  expect(threads[0].replies.map(reply => reply.id)).toEqual(['z-first', 'a-second']);
  expect(threads[0].replyCount).toBe(2);
  expect(await activityFeed(env.DB, org, 'alice', members, { parentId: 'root' })).toEqual(feed);
  expect((await activityFeed(env.DB, org, 'alice', members, { parentId: 'closed-root' })).items).toEqual([]);
  expect(await threadsFor(env.DB, org, 'alice', members, { parentId: 'closed-root' })).toEqual([]);
});
