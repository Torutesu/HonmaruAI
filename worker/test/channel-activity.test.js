import { env } from "cloudflare:test";
import { expect, test } from "vitest";
import { channelActivity } from "../src/channels.js";

const org = "sidebar-fixture";
const latest = "2026-01-01T00:00:00.000Z";
const tail = "2026-01-02T00:00:00.000Z";

test("sidebar seeks past history and ignores ineligible timestamp ties and newer rows", async () => {
  await env.DB.prepare(`WITH RECURSIVE history(n) AS (
    VALUES (1) UNION ALL SELECT n + 1 FROM history WHERE n < 2000
  )
  INSERT INTO channel_messages (id, org_id, channel, body, created_at)
  SELECT 'old-' || n, ?1, 'b:busy', 'old message', '2025-12-31' FROM history`).bind(org).run();

  await env.DB.prepare(`INSERT INTO channel_messages
    (id, org_id, channel, body, kind, created_at, parent_id, also_channel, deleted_at)
    VALUES
    ('other-room', ?1, 'b:quiet', 'quiet', 'message', ?2, NULL, 0, NULL),
    ('first', ?1, 'b:busy', 'first', 'message', ?2, NULL, 0, NULL),
    ('joined-at-tie', ?1, 'b:busy', 'joined', 'joined', ?2, NULL, 0, NULL),
    ('deleted-at-tie', ?1, 'b:busy', 'deleted', 'message', ?2, NULL, 0, ?2),
    ('thread-at-tie', ?1, 'b:busy', 'thread only', 'message', ?2, 'first', 0, NULL),
    ('deleted-tail', ?1, 'b:busy', 'deleted', 'message', ?3, NULL, 0, ?3),
    ('thread-tail', ?1, 'b:busy', 'thread only', 'message', ?3, 'first', 0, NULL),
    ('joined-tail', ?1, 'b:busy', 'joined', 'joined', ?3, NULL, 0, NULL),
    ('only-deleted', ?1, 'b:deleted', 'deleted', 'message', ?3, NULL, 0, ?3),
    ('only-thread', ?1, 'b:thread', 'thread only', 'message', ?3, 'gone', 0, NULL),
    ('foreign-at-tie', 'foreign', 'b:busy', 'foreign', 'message', ?2, NULL, 0, NULL),
    ('foreign-newer', 'foreign', 'b:busy', 'foreign', 'message', ?3, NULL, 0, NULL)
  `).bind(org, latest, tail).run();

  const activityReads = [];
  const db = {
    prepare(sql) {
      const statement = env.DB.prepare(sql);
      if (!sql.includes("AS file_name")) return statement;
      return {
        bind(...args) {
          return {
            async all() {
              const result = await statement.bind(...args).all();
              activityReads.push(result.meta.rows_read);
              return result;
            },
          };
        },
      };
    },
  };
  const items = await channelActivity(db, org, "alice", []);
  expect(items.map(({ _row, channel, preview }) => [_row.id, channel, preview]).sort()).toEqual([
    ["first", "b:busy", "first"],
    ["other-room", "b:quiet", "quiet"],
  ]);
  expect(activityReads).toHaveLength(1);
  expect(activityReads[0]).toBeLessThan(100);
});

test("sidebar keeps the existing winner when a room reply ties a top-level message", async () => {
  await env.DB.prepare(`INSERT INTO channel_messages
    (id, org_id, channel, body, created_at, parent_id, also_channel, author_login)
    VALUES
    ('reply-first', ?1, 'b:busy', 'a reply', ?2, 'root', 1, 'bob'),
    ('root-last', ?1, 'b:busy', 'a top-level message', ?2, NULL, 0, 'alice')
  `).bind(org, latest).run();
  const items = await channelActivity(env.DB, org, "alice", []);
  expect(items.map(({ _row, lastBy }) => [_row.id, lastBy])).toEqual([
    ["root-last", "me"],
    ["reply-first", null],
  ]);
});
