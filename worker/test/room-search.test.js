import { env } from 'cloudflare:test';
import { expect, test } from 'vitest';
import { channelActivity } from '../src/channels.js';
import { searchRoom } from '../src/roomSearch.js';

const ORG = 'room-search';
const ROOM = 'b:room';

function search(before, query = 'match', db = env.DB) {
  return searchRoom(db, ORG, ROOM, 'reader', ROOM, [], query, before);
}

test('room search walks rowids in order and only returns visible literal matches', async () => {
  await env.DB.prepare(`WITH RECURSIVE sequence(n) AS (
      VALUES (1) UNION ALL SELECT n + 1 FROM sequence WHERE n < 35
    )
    INSERT INTO channel_messages (rowid, id, org_id, channel, body, created_at)
    SELECT n, 'hit-' || n, ?1, ?2, 'literal %_ test', 'same time' FROM sequence`).bind(ORG, ROOM).run();
  await env.DB.prepare(`INSERT INTO channel_messages
      (id, org_id, channel, body, created_at, parent_id, also_channel, deleted_at)
    VALUES ('shared', ?1, ?2, 'literal %_ test', 'earlier', 'hit-1', 1, NULL),
      ('thread-only', ?1, ?2, 'literal %_ test', 'same time', 'hit-1', 0, NULL),
      ('deleted', ?1, ?2, 'literal %_ test', 'same time', NULL, 0, 'deleted'),
      ('other-room', ?1, 'b:other', 'literal %_ test', 'same time', NULL, 0, NULL),
      ('other-org', 'outside', ?2, 'literal %_ test', 'same time', NULL, 0, NULL),
      ('wildcard', ?1, ?2, 'literal xyz test', 'same time', NULL, 0, NULL)`).bind(ORG, ROOM).run();

  const first = await search(null, '%_');
  expect(first.messages.map(row => row.id)).toEqual(['shared', ...Array.from({ length: 29 }, (_, i) => `hit-${35 - i}`)]);
  expect(first.nextCursor).toBe('7');

  await env.DB.prepare("DELETE FROM channel_messages WHERE org_id=?1 AND id='hit-7'").bind(ORG).run();
  const next = await search(first.nextCursor, '%_');
  expect(next.messages.map(row => row.id)).toEqual(['hit-6', 'hit-5', 'hit-4', 'hit-3', 'hit-2', 'hit-1']);
  expect(next.nextCursor).toBeNull();
  expect(await search('0', '%_')).toEqual({ messages: [], nextCursor: null });

  await env.DB.prepare(`INSERT INTO channel_messages (rowid, id, org_id, channel, body, created_at)
    VALUES (9223372036854775807, 'last-rowid', ?1, ?2, 'rowid edge', 'same time'),
      (-1, 'negative-rowid', ?1, ?2, 'rowid edge', 'same time'),
      (-9223372036854775808, 'first-rowid', ?1, ?2, 'rowid edge', 'same time')`).bind(ORG, ROOM).run();
  expect((await search(null, 'rowid edge')).messages.map(row => row.id)).toEqual(['last-rowid', 'negative-rowid', 'first-rowid']);
  expect((await search('0', 'rowid edge')).messages.map(row => row.id)).toEqual(['negative-rowid', 'first-rowid']);
});

test('room search seeks by rowid within its room and avoids sorting matches', async () => {
  await env.DB.prepare(`WITH RECURSIVE sequence(n) AS (
      VALUES (1) UNION ALL SELECT n + 1 FROM sequence WHERE n < 4000
    )
    INSERT INTO channel_messages (rowid, id, org_id, channel, body, created_at)
    SELECT n, 'row-' || n, CASE WHEN n % 2 = 0 THEN ?1 ELSE 'outside' END,
      ?2, 'match', 'same time' FROM sequence`).bind(ORG, ROOM).run();

  for (const before of [null, '500']) {
    let statementToExplain;
    const db = {
      prepare(sql) {
        const statement = env.DB.prepare(sql);
        if (!sql.includes('m.rowid AS position')) return statement;
        return {
          bind(...params) {
            statementToExplain = env.DB.prepare('EXPLAIN QUERY PLAN ' + sql).bind(...params);
            return statement.bind(...params);
          },
        };
      },
    };
    const result = await search(before, 'match', db);
    expect(result.messages[0].id).toBe(before ? 'row-498' : 'row-4000');
    expect(result.messages).toHaveLength(30);
    const { results: plan } = await statementToExplain.all();
    const detail = plan.map(row => row.detail).join(' ');
    expect(detail).not.toContain('TEMP B-TREE');
    expect(detail).toMatch(/SEARCH m USING INDEX \w+ \(org_id=\? AND channel=\?/);
    expect(detail).toContain('rowid<?');
  }
});

test('an empty room search avoids scanning a busy room after SQLite gathers statistics', async () => {
  await env.DB.prepare(`WITH RECURSIVE sequence(n) AS (
      VALUES (1) UNION ALL SELECT n + 1 FROM sequence WHERE n < 4000
    )
    INSERT INTO channel_messages (id, org_id, channel, body, created_at)
    SELECT 'busy-' || n, ?1, 'b:busy', 'match', printf('%08d', n) FROM sequence`).bind(ORG).run();
  await env.DB.exec('ANALYZE channel_messages');

  const reads = [];
  const db = {
    prepare(sql) {
      const statement = env.DB.prepare(sql);
      if (!sql.includes('m.rowid AS position')) return statement;
      return {
        bind(...params) {
          return {
            async all() {
              const result = await statement.bind(...params).all();
              reads.push(result.meta.rows_read);
              return result;
            },
          };
        },
      };
    },
  };
  expect(await search(null, 'match', db)).toEqual({ messages: [], nextCursor: null });
  expect(reads).toHaveLength(1);
  expect(reads[0]).toBeLessThan(20);
});

test('the room search index preserves the sidebar preview when messages tie', async () => {
  await env.DB.prepare(`INSERT INTO channel_messages
      (id, org_id, channel, body, created_at, parent_id, also_channel, author_login)
    VALUES ('reply-first', ?1, ?2, 'reply', 'same time', 'root', 1, 'writer'),
      ('root-last', ?1, ?2, 'root', 'same time', NULL, 0, 'reader')`).bind(ORG, ROOM).run();

  const activity = await channelActivity(env.DB, ORG, 'reader', []);
  expect(activity.map(({ _row }) => _row.id)).toEqual(['root-last', 'reply-first']);
});
